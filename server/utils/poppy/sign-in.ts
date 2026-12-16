import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import { poppyAccounts, poppyAddedCompanies, poppyCompanies, poppyKeys, poppySignIns } from "../../db/schema/poppy";
import type { AccountRow, AddedCompanyRow, CompanyRow, SignInRow } from "../../db/schema/poppy";
import type {
  PoppyAccountSummary, PoppyCallScope, PoppyInternalAnswer, PoppyPark, PoppySignInErrorCode, PoppySignInPage, PoppySignInStartAnswer,
  PoppySignInState, PoppyWakePrompt,
} from "../../../shared/types/poppy";
import {
  accountContext, accountSummary, inBackground, readRetired, revokeRetired, scopeList, scopeText, sealRetired,
} from "./accounts";
import { displayName, freshAddedCompany } from "./added-companies";
import type { PoppyDeps } from "./deps";
import { createDpopKey, dpopThumbprint } from "./dpop";
import { newLocalId, requestIdFor } from "./ids";
import { openSecret, sealSecret } from "./kek";
import { authorizationFields, exchangeCode, pushAuthorizationRequest, revokeRefreshToken } from "./oauth";
import type { OAuthTarget, TokenResponse } from "./oauth";
import { signInError, signInOutcome } from "../../../shared/utils/poppy-sign-in";
import { actPageUrl, wake } from "./waits";

export type SignInFollowUp = { key: string; tool: "poppy_sign_in" | "poppy_api_call" | "poppy_message"; sentAt: string | null };

export type SignInMetadata = {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  parEndpoint: string | null;
  parRequired: boolean;
  dpop: boolean;
  scopesSupported: string[] | null;
};

export const DPOP_ALG = "ES256";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringList = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : null;

function endpoint(issuer: URL, value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  }
  catch {
    return null;
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") return null;
  const secure = url.protocol === "https:" || (url.protocol === issuer.protocol && url.origin === issuer.origin);
  return secure ? url.href : null;
}

export function readSignInMetadata(company: CompanyRow): SignInMetadata | { refused: PoppySignInErrorCode } {
  const unsupported = { refused: "sign_in_unsupported" } as const;
  const auth = company.document.auth;
  if (isObject(auth) && auth.disabled === true) return unsupported;
  const issuer = company.metadata?.issuer ?? null;
  const metadata = company.metadata?.issuerMetadata ?? null;
  if (issuer === null || metadata === null || metadata.issuer !== issuer) return unsupported;
  const issuerUrl = new URL(issuer);

  const grants = stringList(metadata.grant_types_supported) ?? [];
  if (!grants.includes("authorization_code") || !grants.includes("refresh_token")) return unsupported;
  const authorizationEndpoint = endpoint(issuerUrl, metadata.authorization_endpoint);
  const tokenEndpoint = endpoint(issuerUrl, metadata.token_endpoint);
  const revocationEndpoint = endpoint(issuerUrl, metadata.revocation_endpoint);
  if (!authorizationEndpoint || !tokenEndpoint || !revocationEndpoint) return unsupported;
  const parEndpoint = endpoint(issuerUrl, metadata.pushed_authorization_request_endpoint);
  const parRequired = metadata.require_pushed_authorization_requests === true;
  if (parRequired && parEndpoint === null) return unsupported;

  const issuerScopes = stringList(metadata.scopes_supported);
  const resourceScopes = stringList(company.metadata?.protectedResourceMetadata?.scopes_supported);
  const scopesSupported = issuerScopes === null && resourceScopes === null
    ? null
    : [...new Set([...(issuerScopes ?? []), ...(resourceScopes ?? [])])];

  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    revocationEndpoint,
    parEndpoint,
    parRequired,
    dpop: (stringList(metadata.dpop_signing_alg_values_supported) ?? []).includes(DPOP_ALG),
    scopesSupported,
  };
}

export function unknownScopes(meta: SignInMetadata, scopes: readonly string[]): string[] {
  if (meta.scopesSupported === null) return [];
  return scopes.filter((scope) => !meta.scopesSupported!.includes(scope));
}

export const SIGN_IN_WAIT_MS = 3_600_000;
export const CONTINUE_GRACE_MS = 600_000;
export const EXCHANGE_INTERRUPTED_MS = 120_000;
export const REFUSAL_MEMORY_MS = 3_600_000;
export const LABEL_LIMIT = 40;
export const REFUSAL_CODES = ["invalid_client", "unauthorized_client"] as const;

export type SignInTarget = { kind: "new"; label?: string } | { kind: "account"; accountId: string };

export class SignInUnavailable extends Error {
  constructor() {
    super("the Company did not accept the pushed authorization request");
  }
}

type Owned = { signIn: SignInRow; added: AddedCompanyRow; company: CompanyRow };

const pkceContext = (id: string) => `poppy_sign_ins.pkce_verifier_ciphertext:${id}`;
const randomSecret = () => randomBytes(32).toString("base64url");

export function hashState(state: string): string {
  return createHash("sha256").update(state).digest("base64url");
}

export function cleanLabel(label: string | null | undefined): string | null {
  const trimmed = (label ?? "").replace(/\s+/g, " ").trim().slice(0, LABEL_LIMIT);
  return trimmed === "" ? null : trimmed;
}

export function oauthTarget(meta: SignInMetadata, added: AddedCompanyRow): OAuthTarget {
  return { ...meta, company: added.requestedDomain, userId: added.userId };
}

export async function settleSignIn(
  deps: PoppyDeps,
  id: string,
  outcome: { status: "denied" | "expired"; errorCode: string | null },
  where: { codeSpent: boolean } = { codeSpent: false },
): Promise<boolean> {
  const settled = await deps.db
    .update(poppySignIns)
    .set({ status: outcome.status, errorCode: outcome.errorCode, settledAt: new Date(deps.now()) })
    .where(and(
      eq(poppySignIns.id, id),
      eq(poppySignIns.status, "pending"),
      where.codeSpent ? sql`true` : isNull(poppySignIns.exchangeStartedAt),
    ))
    .returning({ id: poppySignIns.id });
  return settled.length > 0;
}

export async function applyLazyRules(deps: PoppyDeps, row: SignInRow): Promise<SignInRow> {
  if (row.status !== "pending") return row;
  const now = deps.now();
  if (row.exchangeStartedAt === null && row.expiresAt.getTime() <= now) {
    const [expired] = await deps.db
      .update(poppySignIns)
      .set({ status: "expired", settledAt: new Date(now) })
      .where(and(eq(poppySignIns.id, row.id), eq(poppySignIns.status, "pending"), isNull(poppySignIns.exchangeStartedAt)))
      .returning();
    return expired ?? await reread(deps, row.id) ?? row;
  }
  if (row.exchangeStartedAt !== null && row.exchangeStartedAt.getTime() <= now - EXCHANGE_INTERRUPTED_MS) {
    const [interrupted] = await deps.db
      .update(poppySignIns)
      .set({ status: "denied", errorCode: "exchange_interrupted", settledAt: new Date(now) })
      .where(and(eq(poppySignIns.id, row.id), eq(poppySignIns.status, "pending"), lte(poppySignIns.exchangeStartedAt, new Date(now - EXCHANGE_INTERRUPTED_MS))))
      .returning();
    return interrupted ?? await reread(deps, row.id) ?? row;
  }
  return row;
}

async function reread(deps: PoppyDeps, id: string): Promise<SignInRow | undefined> {
  const [row] = await deps.db.select().from(poppySignIns).where(eq(poppySignIns.id, id)).limit(1);
  return row;
}

async function ownedSignIn(deps: PoppyDeps, userId: string, id: string): Promise<Owned | undefined> {
  const [row] = await deps.db
    .select({ signIn: poppySignIns, added: poppyAddedCompanies, company: poppyCompanies })
    .from(poppySignIns)
    .innerJoin(poppyAddedCompanies, eq(poppySignIns.addedCompanyId, poppyAddedCompanies.id))
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(and(eq(poppySignIns.id, id), eq(poppySignIns.userId, userId)))
    .limit(1);
  if (!row) return undefined;
  return { ...row, signIn: await applyLazyRules(deps, row.signIn) };
}

async function recentlyRefused(deps: PoppyDeps, companyId: string): Promise<boolean> {
  const [refused] = await deps.db
    .select({ id: poppySignIns.id })
    .from(poppySignIns)
    .innerJoin(poppyAddedCompanies, eq(poppySignIns.addedCompanyId, poppyAddedCompanies.id))
    .where(and(
      eq(poppyAddedCompanies.companyId, companyId),
      eq(poppySignIns.status, "denied"),
      inArray(poppySignIns.errorCode, [...REFUSAL_CODES]),
      gt(poppySignIns.settledAt, new Date(deps.now() - REFUSAL_MEMORY_MS)),
    ))
    .limit(1);
  return refused !== undefined;
}

const sameTarget = (target: SignInTarget) =>
  target.kind === "new" ? isNull(poppySignIns.accountId) : eq(poppySignIns.accountId, target.accountId);

export async function openSignIn(deps: PoppyDeps, input: {
  userId: string;
  addedCompanyId: string;
  scopes: string[];
  target: SignInTarget;
  source: "poppy_sign_in" | "challenge";
  followUp?: { key: string; tool: SignInFollowUp["tool"] };
}): Promise<{ signInId: string; url: string } | { error: PoppySignInErrorCode }> {
  const [pair] = await deps.db
    .select({ added: poppyAddedCompanies, company: poppyCompanies })
    .from(poppyAddedCompanies)
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(and(eq(poppyAddedCompanies.id, input.addedCompanyId), eq(poppyAddedCompanies.userId, input.userId), eq(poppyAddedCompanies.status, "added")))
    .limit(1);
  if (!pair) return { error: "sign_in_unsupported" };
  const meta = readSignInMetadata(pair.company);
  if ("refused" in meta) return { error: meta.refused };
  if (await recentlyRefused(deps, pair.company.id)) return { error: "sign_in_refused" };
  if (unknownScopes(meta, input.scopes).length > 0) return { error: "scope_unknown" };

  let needed = input.scopes;
  if (input.target.kind === "account") {
    const [account] = await deps.db.select().from(poppyAccounts).where(and(
      eq(poppyAccounts.id, input.target.accountId),
      eq(poppyAccounts.userId, input.userId),
      eq(poppyAccounts.addedCompanyId, input.addedCompanyId),
    )).limit(1);
    if (!account) return { error: "sign_in_unsupported" };
    needed = [...scopeList(account.scopes), ...input.scopes];
  }
  const scopes = scopeText(needed);
  const followUp = input.followUp && { key: input.followUp.key, tool: input.followUp.tool, sentAt: null };

  const candidates = await deps.db.select().from(poppySignIns).where(and(
    eq(poppySignIns.userId, input.userId),
    eq(poppySignIns.addedCompanyId, input.addedCompanyId),
    eq(poppySignIns.status, "pending"),
    isNull(poppySignIns.exchangeStartedAt),
    sameTarget(input.target),
  ));
  const now = deps.now();
  for (const candidate of candidates) {
    const live = await applyLazyRules(deps, candidate);
    const covers = scopeList(scopes).every((scope) => scopeList(live.scopes).includes(scope));
    if (live.status !== "pending" || live.expiresAt.getTime() <= now || !covers) continue;
    if (followUp && !live.followUps.some((entry) => entry.key === followUp.key)) {
      await deps.db
        .update(poppySignIns)
        .set({ followUps: sql`${poppySignIns.followUps} || ${JSON.stringify([followUp])}::jsonb` })
        .where(eq(poppySignIns.id, live.id));
    }
    return { signInId: live.id, url: actPageUrl(deps.config, "sign_in", live.id) };
  }

  const signInId = newLocalId("psi");
  const replaced = await deps.db.transaction(async (tx) => {
    const older = await tx
      .update(poppySignIns)
      .set({ status: "expired", settledAt: new Date(now) })
      .where(and(
        eq(poppySignIns.userId, input.userId),
        eq(poppySignIns.addedCompanyId, input.addedCompanyId),
        eq(poppySignIns.status, "pending"),
        isNull(poppySignIns.exchangeStartedAt),
        sameTarget(input.target),
      ))
      .returning({ id: poppySignIns.id });
    await tx.insert(poppySignIns).values({
      id: signInId,
      userId: input.userId,
      addedCompanyId: input.addedCompanyId,
      accountId: input.target.kind === "account" ? input.target.accountId : null,
      issuer: meta.issuer,
      scopes,
      label: input.target.kind === "new" ? cleanLabel(input.target.label) : null,
      followUps: followUp ? [followUp] : [],
      expiresAt: new Date(now + SIGN_IN_WAIT_MS),
    });
    return older;
  });
  await Promise.all(replaced.map((row) => wake(deps, "sign_in", row.id)));
  console.info(`poppy.sign_in.opened ${signInId} ${input.source} ${now}`);
  return { signInId, url: actPageUrl(deps.config, "sign_in", signInId) };
}

function pageStatus(row: SignInRow): PoppySignInPage["status"] {
  if (row.status === "pending" && row.exchangeStartedAt !== null) return "exchanging";
  return row.status;
}

export async function readSignInForPage(deps: PoppyDeps, userId: string, signInId: string): Promise<PoppySignInPage | null> {
  const owned = await ownedSignIn(deps, userId, signInId);
  if (!owned) return null;
  const { signIn, company } = owned;
  const [account] = signIn.accountId === null
    ? []
    : await deps.db.select({ label: poppyAccounts.label }).from(poppyAccounts).where(eq(poppyAccounts.id, signIn.accountId)).limit(1);
  return {
    id: signIn.id,
    domain: company.domain,
    companyName: displayName(company.name),
    scopes: scopeList(signIn.scopes),
    status: pageStatus(signIn),
    errorCode: signIn.errorCode,
    existingAccount: signIn.accountId !== null,
    accountLabel: account?.label ?? null,
    expiresAt: signIn.expiresAt.toISOString(),
  };
}

export async function readSignInState(deps: PoppyDeps, userId: string, signInId: string): Promise<PoppySignInState | null> {
  const owned = await ownedSignIn(deps, userId, signInId);
  if (!owned) return null;
  const { signIn, company } = owned;
  const [account] = signIn.status === "completed" && signIn.accountId !== null
    ? await deps.db.select().from(poppyAccounts).where(eq(poppyAccounts.id, signIn.accountId)).limit(1)
    : [];
  const meta = readSignInMetadata(company);
  return {
    status: signIn.status,
    errorCode: signIn.errorCode,
    account: account ? accountSummary(account) : null,
    flow: "refused" in meta ? null : { request: meta.parEndpoint === null ? "plain" : "par", proof: meta.dpop ? "DPoP" : "Bearer" },
    tokenType: account?.accessTokenType ?? null,
  };
}

export async function startSignIn(deps: PoppyDeps, input: {
  userId: string;
  loginSessionId: string;
  signInId: string;
  label: string | null;
}): Promise<PoppySignInStartAnswer> {
  const owned = await ownedSignIn(deps, input.userId, input.signInId);
  if (!owned) return { status: "expired" };
  const { signIn, added, company } = owned;
  if (signIn.status !== "pending") return { status: signIn.status };
  if (signIn.exchangeStartedAt !== null) return { status: "exchanging" };
  const meta = readSignInMetadata(company);
  if ("refused" in meta || meta.issuer !== signIn.issuer) {
    await settleSignIn(deps, signIn.id, { status: "denied", errorCode: "sign_in_unsupported" });
    await wake(deps, "sign_in", signIn.id);
    return { status: "denied" };
  }

  const state = randomSecret();
  const verifier = randomSecret();
  const dpopKeyId = signIn.dpopKeyId ?? (meta.dpop ? (await createDpopKey(deps, { userId: input.userId, addedCompanyId: added.id })).keyId : null);
  const now = deps.now();
  const stored = await deps.db
    .update(poppySignIns)
    .set({
      stateHash: hashState(state),
      pkceVerifierCiphertext: sealSecret(verifier, pkceContext(signIn.id)),
      loginSessionId: input.loginSessionId,
      openedAt: signIn.openedAt ?? new Date(now),
      label: signIn.accountId === null ? cleanLabel(input.label) ?? signIn.label : signIn.label,
      expiresAt: new Date(Math.max(signIn.expiresAt.getTime(), now + CONTINUE_GRACE_MS)),
      dpopKeyId,
    })
    .where(and(eq(poppySignIns.id, signIn.id), eq(poppySignIns.status, "pending"), isNull(poppySignIns.exchangeStartedAt)))
    .returning({ id: poppySignIns.id });
  if (stored.length === 0) {
    const latest = await ownedSignIn(deps, input.userId, input.signInId);
    return { status: latest?.signIn.status === "pending" ? "exchanging" : latest?.signIn.status ?? "expired" };
  }

  const params = { scope: signIn.scopes, state, codeChallenge: createHash("sha256").update(verifier).digest("base64url") };
  const authorization = new URL(meta.authorizationEndpoint);
  if (meta.parEndpoint !== null) {
    const pushed = await pushAuthorizationRequest(deps, oauthTarget(meta, added), params, dpopKeyId);
    if (!pushed.ok) {
      if ((REFUSAL_CODES as readonly string[]).includes(pushed.error)) {
        await settleSignIn(deps, signIn.id, { status: "denied", errorCode: pushed.error });
        await wake(deps, "sign_in", signIn.id);
        return { status: "denied" };
      }
      throw new SignInUnavailable();
    }
    authorization.searchParams.set("client_id", deps.config.clientId);
    authorization.searchParams.set("request_uri", pushed.value.requestUri);
    return { authorizationUrl: authorization.href };
  }
  for (const [name, value] of Object.entries(authorizationFields(deps, params))) authorization.searchParams.set(name, value);
  if (meta.dpop && dpopKeyId !== null) authorization.searchParams.set("dpop_jkt", await dpopThumbprint(deps, dpopKeyId));
  return { authorizationUrl: authorization.href };
}

export async function cancelSignIn(deps: PoppyDeps, userId: string, signInId: string): Promise<void> {
  const owned = await ownedSignIn(deps, userId, signInId);
  if (!owned) return;
  if (await settleSignIn(deps, signInId, { status: "denied", errorCode: "cancelled" })) await wake(deps, "sign_in", signInId);
}

export async function readSignInAct(deps: PoppyDeps, id: string): Promise<{ userId: string; open: boolean; prompt: PoppyWakePrompt } | undefined> {
  const [row] = await deps.db
    .select({ signIn: poppySignIns, name: poppyCompanies.name, domain: poppyCompanies.domain })
    .from(poppySignIns)
    .innerJoin(poppyAddedCompanies, eq(poppySignIns.addedCompanyId, poppyAddedCompanies.id))
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(eq(poppySignIns.id, id))
    .limit(1);
  if (!row) return undefined;
  const signIn = await applyLazyRules(deps, row.signIn);
  const name = displayName(row.name) ?? row.domain;
  return {
    userId: signIn.userId,
    open: signIn.status === "pending" && signIn.expiresAt.getTime() > deps.now(),
    prompt: {
      displayName: `Sign in to ${name}`,
      instructions: `Open this page while signed in to sign in on ${name}'s own page.`,
    },
  };
}

export async function pendingSignIns(deps: PoppyDeps, userId: string): Promise<Array<{ id: string; domain: string }>> {
  const rows = await deps.db
    .select({ signIn: poppySignIns, domain: poppyCompanies.domain })
    .from(poppySignIns)
    .innerJoin(poppyAddedCompanies, eq(poppySignIns.addedCompanyId, poppyAddedCompanies.id))
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(and(eq(poppySignIns.userId, userId), eq(poppySignIns.status, "pending")));
  const live: Array<{ id: string; domain: string }> = [];
  for (const row of rows) {
    const signIn = await applyLazyRules(deps, row.signIn);
    if (signIn.status === "pending" && signIn.expiresAt.getTime() > deps.now()) live.push({ id: signIn.id, domain: row.domain });
  }
  return live;
}

export async function requestSignIn(
  deps: PoppyDeps,
  scope: PoppyCallScope,
  input: { company: string; scopes: string[]; account?: string; userAskedAgain?: boolean },
): Promise<PoppyInternalAnswer<PoppyAccountSummary>> {
  const followUpKey = requestIdFor(deps.requestIdKey, scope, "follow_up");
  const followUp = await followUpStep(deps, scope.userId, followUpKey);
  if (followUp.kind === "park") return followUp.park;
  if (followUp.kind === "settled") return signInError(followUp.code, input.company);
  if (followUp.kind === "send") {
    const [account] = await deps.db.select().from(poppyAccounts).where(eq(poppyAccounts.id, followUp.accountId)).limit(1);
    if (account) return { status: "ok", company: input.company, data: accountSummary(account), companyText: [] };
  }
  const found = await freshAddedCompany(deps, scope.userId, input.company);
  if ("failure" in found && found.failure === "company_not_added") {
    return { status: "error", code: "company_not_added", message: `Ask the user to add ${input.company} first with poppy_propose_company.` };
  }
  if ("failure" in found && found.failure === "company_identity_changed") {
    return { status: "error", code: "company_identity_changed", message: `The identity of ${input.company} changed. Ask the user to add it again.` };
  }
  if ("failure" in found) return signInError("company_unavailable", input.company);
  const meta = readSignInMetadata(found.company);
  if ("refused" in meta) return signInError(meta.refused, input.company);
  const needed = scopeList(scopeText(input.scopes));
  const accounts = await deps.db.select().from(poppyAccounts)
    .where(and(eq(poppyAccounts.userId, scope.userId), eq(poppyAccounts.addedCompanyId, found.added.id)));
  const live = accounts.filter((account) => account.status === "signed_in" && account.issuer === meta.issuer);
  const covers = (account: AccountRow) => needed.every((entry) => scopeList(account.scopes).includes(entry));
  const ok = (account: AccountRow): PoppyInternalAnswer<PoppyAccountSummary> =>
    ({ status: "ok", company: input.company, data: accountSummary(account), companyText: [] });
  const heldBackByUserSignOut = (candidates: readonly AccountRow[]) =>
    input.userAskedAgain !== true && candidates.some((account) => account.status === "signed_out" && account.signedOutBy === "user");

  let target: SignInTarget;
  if (input.account === "new") {
    if (heldBackByUserSignOut(accounts)) return signInError("signed_out", input.company);
    target = { kind: "new" };
  }
  else if (input.account !== undefined) {
    const chosen = accounts.find((account) => account.id === input.account);
    if (!chosen) return signInError("account_choice_needed", input.company);
    if (live.includes(chosen) && covers(chosen)) return ok(chosen);
    if (heldBackByUserSignOut([chosen])) return signInError("signed_out", input.company);
    target = { kind: "account", accountId: chosen.id };
  }
  else {
    const covering = live.filter(covers);
    if (covering.length === 1) return ok(covering[0]!);
    if (covering.length > 1 || live.length > 1) return signInError("account_choice_needed", input.company);
    if (live.length === 0 && heldBackByUserSignOut(accounts)) return signInError("signed_out", input.company);
    target = live.length === 1 ? { kind: "account", accountId: live[0]!.id } : { kind: "new" };
  }

  const opened = await openSignIn(deps, {
    userId: scope.userId,
    addedCompanyId: found.added.id,
    scopes: needed,
    target,
    source: "poppy_sign_in",
    followUp: { key: followUpKey, tool: "poppy_sign_in" },
  });
  if ("error" in opened) return signInError(opened.error, input.company);
  return { status: "park", act: "sign_in", signInId: opened.signInId, url: opened.url };
}

export type FinishAnswer =
  | { kind: "page"; signInId: string }
  | { kind: "plain"; message: "sign_in_to_app" | "not_valid" | "other_browser" };

const STORED_ERROR = /^[a-z_]{1,64}$/;
const storedError = (code: string) => (STORED_ERROR.test(code) ? code : "unknown_error");

function exchangeError(error: string): string {
  if (error === "unreachable") return "exchange_failed";
  return storedError(error);
}

async function wakeAfterSettling(deps: PoppyDeps, id: string): Promise<void> {
  await wake(deps, "sign_in", id).catch(() => undefined);
}

async function settleAfterCode(deps: PoppyDeps, id: string, errorCode: string): Promise<void> {
  if (await settleSignIn(deps, id, { status: "denied", errorCode }, { codeSpent: true })) await wakeAfterSettling(deps, id);
}

export async function finishSignIn(deps: PoppyDeps, input: {
  userId: string | null;
  loginSessionId: string | null;
  query: Record<string, string>;
}): Promise<FinishAnswer> {
  if (input.userId === null || input.loginSessionId === null) return { kind: "plain", message: "sign_in_to_app" };
  const state = input.query.state;
  if (!state) return { kind: "plain", message: "not_valid" };
  const [found] = await deps.db.select({ id: poppySignIns.id }).from(poppySignIns).where(eq(poppySignIns.stateHash, hashState(state))).limit(1);
  if (!found) return { kind: "plain", message: "not_valid" };
  const [bound] = await deps.db.select().from(poppySignIns).where(eq(poppySignIns.id, found.id)).limit(1);
  if (!bound || bound.userId !== input.userId || bound.loginSessionId !== input.loginSessionId) {
    return { kind: "plain", message: "other_browser" };
  }
  const owned = await ownedSignIn(deps, input.userId, bound.id);
  if (!owned) return { kind: "plain", message: "not_valid" };
  const { signIn, added, company } = owned;
  const page = { kind: "page", signInId: signIn.id } as const;
  if (signIn.status !== "pending" || signIn.exchangeStartedAt !== null) return page;

  const settleBeforeCode = async (errorCode: string) => {
    if (await settleSignIn(deps, signIn.id, { status: "denied", errorCode })) await wakeAfterSettling(deps, signIn.id);
    return page;
  };
  if (input.query.iss !== signIn.issuer) return settleBeforeCode("iss_mismatch");
  if (input.query.error !== undefined) return settleBeforeCode(storedError(input.query.error));
  const code = input.query.code;
  if (!code) return settleBeforeCode("invalid_request");
  const meta = readSignInMetadata(company);
  if ("refused" in meta || meta.issuer !== signIn.issuer || signIn.pkceVerifierCiphertext === null) {
    return settleBeforeCode("sign_in_unsupported");
  }

  const spent = await deps.db
    .update(poppySignIns)
    .set({ exchangeStartedAt: new Date(deps.now()) })
    .where(and(eq(poppySignIns.id, signIn.id), eq(poppySignIns.status, "pending"), isNull(poppySignIns.exchangeStartedAt)))
    .returning({ id: poppySignIns.id });
  if (spent.length === 0) return page;

  const target = oauthTarget(meta, added);
  const exchanged = await exchangeCode(deps, target, {
    code,
    codeVerifier: openSecret(signIn.pkceVerifierCiphertext, pkceContext(signIn.id)),
    dpopKeyId: signIn.dpopKeyId,
  });
  if (!exchanged.ok) {
    await settleAfterCode(deps, signIn.id, exchangeError(exchanged.error));
    return page;
  }

  const tokens = exchanged.value;
  const requested = scopeList(signIn.scopes);
  const granted = tokens.scope === null ? requested : requested.filter((scope) => tokens.scope!.includes(scope));
  if (granted.length === 0) {
    if (tokens.refreshToken !== null) await revokeRefreshToken(deps, target, tokens.refreshToken);
    await settleAfterCode(deps, signIn.id, "no_scope_granted");
    return page;
  }

  const stored = await storeSignedIn(deps, signIn, tokens, granted);
  if (!stored) {
    if (tokens.refreshToken !== null) await revokeRefreshToken(deps, target, tokens.refreshToken);
    return page;
  }
  inBackground(revokeRetired(deps, stored.accountId));
  if (stored.oldDpopKeyId !== null && stored.oldDpopKeyId !== signIn.dpopKeyId) {
    await deps.db.delete(poppyKeys).where(eq(poppyKeys.id, stored.oldDpopKeyId));
  }
  console.info(`poppy.sign_in.completed ${signIn.id} ${stored.accountId}`);
  await wakeAfterSettling(deps, signIn.id);
  return page;
}

async function storeSignedIn(
  deps: PoppyDeps,
  signIn: SignInRow,
  tokens: TokenResponse,
  granted: string[],
): Promise<{ accountId: string; oldDpopKeyId: string | null } | null> {
  const now = new Date(deps.now());
  const accountId = signIn.accountId ?? newLocalId("pau");
  const sealed = {
    refreshTokenCiphertext: tokens.refreshToken === null ? null : sealSecret(tokens.refreshToken, accountContext("refresh_token_ciphertext", accountId)),
    accessTokenCiphertext: sealSecret(tokens.accessToken, accountContext("access_token_ciphertext", accountId)),
    accessTokenType: tokens.tokenType,
    accessTokenObtainedAt: now,
    accessTokenExpiresAt: tokens.expiresIn === null ? null : new Date(now.getTime() + tokens.expiresIn * 1000),
    dpopKeyId: signIn.dpopKeyId,
    scopes: scopeText(granted),
    status: "signed_in" as const,
    signedOutBy: null,
    signedInAt: now,
    updatedAt: now,
  };
  return deps.db.transaction(async (tx) => {
    let oldDpopKeyId: string | null = null;
    if (signIn.accountId === null) {
      await tx.insert(poppyAccounts).values({
        id: accountId,
        userId: signIn.userId,
        addedCompanyId: signIn.addedCompanyId,
        issuer: signIn.issuer,
        label: signIn.label,
        ...sealed,
      });
    }
    else {
      const [locked] = await tx.select().from(poppyAccounts).where(eq(poppyAccounts.id, accountId)).for("update");
      if (!locked) {
        tx.rollback();
        return null;
      }
      oldDpopKeyId = locked.dpopKeyId;
      const old = locked.refreshTokenCiphertext === null
        ? []
        : [openSecret(locked.refreshTokenCiphertext, accountContext("refresh_token_ciphertext", accountId))];
      await tx.update(poppyAccounts)
        .set({
          ...sealed,
          retiredRefreshTokensCiphertext: sealRetired(accountId, [...readRetired(locked), ...old]),
          refreshGeneration: locked.refreshGeneration + 1,
        })
        .where(eq(poppyAccounts.id, accountId));
    }
    const completed = await tx.update(poppySignIns)
      .set({ status: "completed", accountId, errorCode: null, settledAt: now })
      .where(and(eq(poppySignIns.id, signIn.id), eq(poppySignIns.status, "pending")))
      .returning({ id: poppySignIns.id });
    if (completed.length === 0) {
      tx.rollback();
      return null;
    }
    return { accountId, oldDpopKeyId };
  }).catch((error: unknown) => {
    if (error instanceof Error && error.name === "TransactionRollbackError") return null;
    throw error;
  });
}

export type FollowUpStep =
  | { kind: "fresh" }
  | { kind: "park"; park: PoppyPark }
  | { kind: "send"; accountId: string }
  | { kind: "settled"; code: PoppySignInErrorCode };

export function parkOn(deps: PoppyDeps, signInId: string): PoppyPark {
  return { status: "park", act: "sign_in", signInId, url: actPageUrl(deps.config, "sign_in", signInId) };
}

async function claimFollowUp(deps: PoppyDeps, signInId: string, key: string): Promise<boolean> {
  return deps.db.transaction(async (tx) => {
    const [row] = await tx.select().from(poppySignIns).where(eq(poppySignIns.id, signInId)).for("update");
    const entry = row?.followUps.find((followUp) => followUp.key === key);
    if (!row || !entry || entry.sentAt !== null) return false;
    const sentAt = new Date(deps.now()).toISOString();
    await tx.update(poppySignIns)
      .set({ followUps: row.followUps.map((followUp) => (followUp.key === key ? { ...followUp, sentAt } : followUp)) })
      .where(eq(poppySignIns.id, signInId));
    return true;
  });
}

export async function followUpStep(deps: PoppyDeps, userId: string, key: string): Promise<FollowUpStep> {
  const [row] = await deps.db
    .select()
    .from(poppySignIns)
    .where(and(eq(poppySignIns.userId, userId), sql`${poppySignIns.followUps} @> ${JSON.stringify([{ key }])}::jsonb`))
    .orderBy(desc(poppySignIns.createdAt))
    .limit(1);
  if (!row) return { kind: "fresh" };
  const signIn = await applyLazyRules(deps, row);
  const entry = signIn.followUps.find((followUp) => followUp.key === key);
  if (!entry || entry.sentAt !== null) return { kind: "fresh" };
  if (signIn.status === "pending") return { kind: "park", park: parkOn(deps, signIn.id) };
  if (!await claimFollowUp(deps, signIn.id, key)) return { kind: "fresh" };
  if (signIn.status === "completed" && signIn.accountId !== null) return { kind: "send", accountId: signIn.accountId };
  return { kind: "settled", code: signInOutcome(signIn) ?? "sign_in_failed" };
}

export async function signInForChallenge(deps: PoppyDeps, input: {
  userId: string;
  addedCompanyId: string;
  domain: string;
  needed: string[];
  target: SignInTarget;
  followUp: { key: string; tool: SignInFollowUp["tool"] };
}): Promise<PoppyPark | ReturnType<typeof signInError>> {
  const opened = await openSignIn(deps, {
    userId: input.userId,
    addedCompanyId: input.addedCompanyId,
    scopes: input.needed,
    target: input.target,
    source: "challenge",
    followUp: input.followUp,
  });
  if ("error" in opened) return signInError(opened.error, input.domain);
  return parkOn(deps, opened.signInId);
}
