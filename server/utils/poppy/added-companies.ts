import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  poppyAccounts, poppyAddedCompanies, poppyCompanies, poppyConversations, poppyKeys, poppySessions, poppySignIns, poppyWaits,
  poppyWireLog,
} from "../../db/schema/poppy";
import type { AddedCompanyRow, CompanyRow } from "../../db/schema/poppy";
import type {
  CompanyText,
  PoppyAddData,
  PoppyAddView,
  PoppyCallScope,
  PoppyCompaniesData,
  PoppyCompanyRow,
  PoppyOffers,
  PoppyProposeResponse,
  PoppyToolResult,
} from "../../../shared/types/poppy";
import { normalizeProposedDomain } from "./allowlist";
import { budgetCompanyText, COMPANY_TEXT_LIMIT, toCompanyText } from "./company-text";
import { isAllowedDomain } from "./config";
import { accountRows, accountsOfUser, accountSummary, signOutAccount } from "./accounts";
import { poppyDeps } from "./deps";
import type { PoppyDeps } from "./deps";
import { discoverCompany } from "./discovery";
import type { DiscoveryFailure } from "./discovery";
import { newCompanyUserId, newLocalId } from "./ids";
import type { LoginSessionUserId } from "./login-session-brand";
import { pendingApprovals } from "./operations";
import { endSession } from "./sessions";
import { pendingSignIns } from "./sign-in";
import { actPageUrl, wake } from "./waits";

export const COMPANY_NAME_LIMIT = 100;

const REORDERING_OR_INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;
const KNOWN_API_TYPES = ["openapi", "mcp"] as const;

type JsonObject = Record<string, unknown>;
type Pair = { added: AddedCompanyRow; company: CompanyRow | null };
type ProposeResult = PoppyToolResult<PoppyAddData>;
type ConfirmOutcome = "added" | "not_found" | "not_allowed";
type DeclineOutcome = "declined" | "not_found" | "already_added";
export type ForgetOutcome = "not_found" | { signOutConfirmed: boolean };

const errorResult = (code: string, message: string): PoppyProposeResponse => ({ kind: "result", result: { status: "error", code, message } });

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function entries(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

const holdsDomain = (domain: string) =>
  or(eq(poppyCompanies.domain, domain), sql`${domain} = any(${poppyCompanies.requestedDomains})`);

export async function findAddedCompany(
  deps: PoppyDeps,
  userId: string,
  requestedDomain: string,
): Promise<{ added: AddedCompanyRow; company: CompanyRow } | null> {
  const domain = requestedDomain.toLowerCase();
  const [row] = await deps.db
    .select({ added: poppyAddedCompanies, company: poppyCompanies })
    .from(poppyAddedCompanies)
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(and(eq(poppyAddedCompanies.userId, userId), eq(poppyAddedCompanies.status, "added"), holdsDomain(domain)))
    .limit(1);
  return row ?? null;
}

export type StaleCompanyFailure = "company_not_added" | "company_identity_changed" | DiscoveryFailure;

async function endLiveSessions(deps: PoppyDeps, userId: string, addedCompanyId: string): Promise<void> {
  const live = await deps.db
    .select({ id: poppySessions.id })
    .from(poppySessions)
    .where(and(eq(poppySessions.userId, userId), eq(poppySessions.addedCompanyId, addedCompanyId)));
  for (const session of live) await endSession(deps, session.id, "identity_changed");
}

export async function freshAddedCompany(
  deps: PoppyDeps,
  userId: string,
  requestedDomain: string,
): Promise<{ added: AddedCompanyRow; company: CompanyRow } | { failure: StaleCompanyFailure }> {
  const found = await findAddedCompany(deps, userId, requestedDomain);
  if (!found) return { failure: "company_not_added" };
  if (found.company.expiresAt.getTime() > deps.now()) return found;
  const discovered = await discoverCompany(deps, requestedDomain.toLowerCase(), { fresh: true, userId });
  if (!discovered.ok) return { failure: discovered.code };
  if (discovered.company.identifier !== found.company.identifier) {
    await endLiveSessions(deps, userId, found.added.id);
    return { failure: "company_identity_changed" };
  }
  return { added: found.added, company: discovered.company };
}

export function displayName(name: string | null | undefined): string | null {
  if (name === null || name === undefined) return null;
  const shown = name.replace(REORDERING_OR_INVISIBLE, "").trim().slice(0, COMPANY_NAME_LIMIT);
  return shown === "" ? null : shown;
}

function shownDomain(pair: Pair): string {
  return pair.company?.domain ?? pair.added.requestedDomain;
}

function logPropose(deps: PoppyDeps, id: string): void {
  console.info(`poppy.propose ${id} ${deps.now()}`);
}

async function rowForDomain(deps: PoppyDeps, userId: string, domain: string): Promise<Pair | undefined> {
  const [pair] = await deps.db
    .select({ added: poppyAddedCompanies, company: poppyCompanies })
    .from(poppyAddedCompanies)
    .leftJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(and(
      eq(poppyAddedCompanies.userId, userId),
      or(eq(poppyAddedCompanies.requestedDomain, domain), holdsDomain(domain)),
    ))
    .orderBy(sql`${poppyAddedCompanies.companyId} is null`, asc(poppyAddedCompanies.createdAt))
    .limit(1);
  return pair;
}

function settledResponse(deps: PoppyDeps, pair: Pair, domain: string): PoppyProposeResponse | undefined {
  const { added, company } = pair;
  if (added.status === "added" && company) {
    const result: ProposeResult = {
      status: "ok",
      company: domain,
      data: { domain, added: true },
      companyText: [toCompanyText(company.domain, `Name: ${company.name}`)],
    };
    return { kind: "result", result };
  }
  if (added.status === "proposed" && added.companyId !== null) {
    return { kind: "wait", wait: { act: "add", id: added.id, url: actPageUrl(deps.config, "add", added.id) } };
  }
  if (added.status === "declined") {
    const url = actPageUrl(deps.config, "add", added.id);
    return errorResult("company_declined", `The user declined to add ${domain}. They can still add it at ${url}.`);
  }
  return undefined;
}

export async function proposeCompany(deps: PoppyDeps, scope: PoppyCallScope, domain: string): Promise<PoppyProposeResponse> {
  const normalized = normalizeProposedDomain(domain);
  if (normalized === null) return errorResult("invalid_domain", "That is not a bare Company domain such as shop.example.com.");
  if (!isAllowedDomain(deps.config, normalized)) {
    return errorResult("company_not_allowed", `This deployment does not allow ${normalized}.`);
  }

  const existing = await rowForDomain(deps, scope.userId, normalized);
  if (existing) logPropose(deps, existing.added.id);
  const settled = existing && settledResponse(deps, existing, normalized);
  if (settled) return settled;

  await deps.db
    .insert(poppyAddedCompanies)
    .values({ id: newLocalId("pac"), userId: scope.userId, requestedDomain: normalized, status: "proposed" })
    .onConflictDoNothing({ target: [poppyAddedCompanies.userId, poppyAddedCompanies.requestedDomain] });
  const [proposed] = await deps.db
    .select()
    .from(poppyAddedCompanies)
    .where(and(eq(poppyAddedCompanies.userId, scope.userId), eq(poppyAddedCompanies.requestedDomain, normalized)))
    .limit(1);
  if (!proposed) return errorResult("discovery_failed", `Discovery of ${normalized} could not start.`);
  if (!existing) logPropose(deps, proposed.id);

  const discarded = () => deps.db
    .delete(poppyAddedCompanies)
    .where(and(eq(poppyAddedCompanies.id, proposed.id), isNull(poppyAddedCompanies.companyId)));

  const discovered = await discoverCompany(deps, normalized, { fresh: false, userId: scope.userId });
  if (!discovered.ok) {
    await discarded();
    if (discovered.code === "not_allowed") return errorResult("company_not_allowed", `This deployment does not allow ${normalized}.`);
    return errorResult("discovery_failed", `Discovery of ${normalized} failed with ${discovered.code}.`);
  }

  const [sameCompany] = await deps.db
    .select({ added: poppyAddedCompanies, company: poppyCompanies })
    .from(poppyAddedCompanies)
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(and(eq(poppyAddedCompanies.userId, scope.userId), eq(poppyAddedCompanies.companyId, discovered.company.id)))
    .limit(1);
  if (sameCompany && sameCompany.added.id !== proposed.id) {
    await discarded();
    return settledResponse(deps, sameCompany, normalized)
      ?? errorResult("discovery_failed", `Discovery of ${normalized} found a Company already in progress.`);
  }

  await deps.db
    .update(poppyAddedCompanies)
    .set({ companyId: discovered.company.id })
    .where(and(eq(poppyAddedCompanies.id, proposed.id), isNull(poppyAddedCompanies.companyId)));
  return { kind: "wait", wait: { act: "add", id: proposed.id, url: actPageUrl(deps.config, "add", proposed.id) } };
}

function offersOf(document: JsonObject): PoppyOffers {
  const apis = entries(document.apis)
    .map((api) => api.type)
    .filter((type): type is PoppyOffers["apis"][number] => (KNOWN_API_TYPES as readonly unknown[]).includes(type));
  return { agent: isObject(document.agent), apis: [...new Set(apis)], web: isObject(document.web) };
}

function describedBy(company: CompanyRow): string {
  const agent = isObject(company.document.agent) ? company.document.agent : {};
  const lines = [`Name: ${company.name}`];
  for (const protocol of entries(agent.protocols)) {
    if (typeof protocol.description === "string") lines.push(`Agent (${String(protocol.type)}): ${protocol.description}`);
  }
  for (const api of entries(company.document.apis)) {
    if (typeof api.description === "string") lines.push(`API (${String(api.type)}): ${api.description}`);
  }
  return lines.join("\n");
}

async function pairsOf(deps: PoppyDeps, userId: string): Promise<{ added: AddedCompanyRow; company: CompanyRow }[]> {
  return await deps.db
    .select({ added: poppyAddedCompanies, company: poppyCompanies })
    .from(poppyAddedCompanies)
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(eq(poppyAddedCompanies.userId, userId))
    .orderBy(asc(poppyCompanies.domain));
}

export async function listCompaniesForTool(deps: PoppyDeps, userId: string): Promise<PoppyToolResult<PoppyCompaniesData>> {
  const pairs = await pairsOf(deps, userId);
  const signIns = await pendingSignIns(deps, userId);
  const approvals = await pendingApprovals(deps, userId);
  const accounts = await accountsOfUser(deps, userId);
  const added = pairs.filter((pair) => pair.added.status === "added");
  const holds = (entry: string) => added.some(({ company }) => company.domain === entry || company.requestedDomains.includes(entry));
  const companyText = budgetCompanyText(
    added.map(({ company }) => toCompanyText(company.domain, describedBy(company))),
    COMPANY_TEXT_LIMIT,
  ).filter((item): item is CompanyText => item !== null);
  return {
    status: "ok",
    company: null,
    data: {
      added: added.map(({ added: row, company }) => ({
        domain: company.domain,
        addedAt: (row.decidedAt ?? row.updatedAt).toISOString(),
        offers: offersOf(company.document),
        accounts: (accounts.get(row.id) ?? []).map(accountSummary),
      })),
      waiting: pairs
        .filter((pair) => pair.added.status === "proposed")
        .map((pair): PoppyCompaniesData["waiting"][number] => ({ act: "add", domain: pair.company.domain, url: actPageUrl(deps.config, "add", pair.added.id) }))
        .concat(signIns.map((signIn) => ({ act: "sign_in", domain: signIn.domain, url: actPageUrl(deps.config, "sign_in", signIn.id) })))
        .concat(approvals.map((approval) => ({ act: "approval", domain: approval.domain, url: actPageUrl(deps.config, "approval", approval.id) }))),
      allowed: deps.config.companyAllowlist.filter((entry) => !holds(entry)),
    },
    companyText,
  };
}

async function ownedPair(deps: PoppyDeps, userId: string, id: string): Promise<Pair | undefined> {
  const [pair] = await deps.db
    .select({ added: poppyAddedCompanies, company: poppyCompanies })
    .from(poppyAddedCompanies)
    .leftJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(and(eq(poppyAddedCompanies.id, id), eq(poppyAddedCompanies.userId, userId)))
    .limit(1);
  return pair;
}

export async function getAddView(deps: PoppyDeps, userId: LoginSessionUserId, id: string): Promise<PoppyAddView | undefined> {
  const pair = await ownedPair(deps, userId, id);
  if (!pair?.company) return undefined;
  const domain = pair.company.domain;
  return {
    id,
    status: pair.added.status,
    domain,
    requestedDomain: pair.added.requestedDomain,
    name: displayName(pair.company.name),
    nonAscii: domain.split(".").some((label) => label.startsWith("xn--")),
  };
}

export async function listCompaniesForPage(
  deps: PoppyDeps,
  userId: LoginSessionUserId,
): Promise<{ added: PoppyCompanyRow[]; waiting: PoppyCompanyRow[] }> {
  const accounts = await accountsOfUser(deps, userId);
  const rows = (await pairsOf(deps, userId)).flatMap(({ added, company }): PoppyCompanyRow[] => {
    if (added.status === "declined") return [];
    return [{
      id: added.id,
      domain: shownDomain({ added, company }),
      name: displayName(company.name),
      status: added.status,
      addedAt: added.decidedAt?.toISOString() ?? null,
      url: actPageUrl(deps.config, "add", added.id),
      accounts: accountRows(accounts.get(added.id) ?? []),
    }];
  });
  return { added: rows.filter((row) => row.status === "added"), waiting: rows.filter((row) => row.status === "proposed") };
}

export async function confirmAdd(deps: PoppyDeps, userId: LoginSessionUserId, id: string): Promise<ConfirmOutcome> {
  const outcome = await deps.db.transaction(async (tx): Promise<ConfirmOutcome> => {
    const [row] = await tx.select().from(poppyAddedCompanies).where(eq(poppyAddedCompanies.id, id)).for("update");
    if (!row || row.userId !== userId) return "not_found";
    if (!isAllowedDomain(deps.config, row.requestedDomain)) return "not_allowed";
    if (row.status === "added") return "added";
    if (row.companyId === null) return "not_found";
    await tx
      .update(poppyAddedCompanies)
      .set({ status: "added", companyUserId: newCompanyUserId(), decidedAt: new Date(deps.now()) })
      .where(eq(poppyAddedCompanies.id, id));
    return "added";
  });
  if (outcome === "added") await wake(deps, "add", id);
  return outcome;
}

export async function declineAdd(deps: PoppyDeps, userId: LoginSessionUserId, id: string): Promise<DeclineOutcome> {
  const outcome = await deps.db.transaction(async (tx): Promise<DeclineOutcome> => {
    const [row] = await tx.select().from(poppyAddedCompanies).where(eq(poppyAddedCompanies.id, id)).for("update");
    if (!row || row.userId !== userId || row.companyId === null) return "not_found";
    if (row.status === "added") return "already_added";
    if (row.status === "proposed") {
      await tx
        .update(poppyAddedCompanies)
        .set({ status: "declined", decidedAt: new Date(deps.now()) })
        .where(eq(poppyAddedCompanies.id, id));
    }
    return "declined";
  });
  if (outcome === "declined") await wake(deps, "add", id);
  return outcome;
}

export const FORGET_SIGN_OUT_CAP_MS = 15_000;

async function signOutEvery(deps: PoppyDeps, userId: string, addedCompanyId: string): Promise<boolean> {
  const accounts = await deps.db.select({ id: poppyAccounts.id }).from(poppyAccounts)
    .where(and(eq(poppyAccounts.userId, userId), eq(poppyAccounts.addedCompanyId, addedCompanyId)));
  if (accounts.length === 0) return true;
  const all = Promise.all(accounts.map(async (account) => (await signOutAccount(deps, userId, account.id))?.confirmed ?? true));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const capped = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), FORGET_SIGN_OUT_CAP_MS);
  });
  try {
    const confirmed = await Promise.race([all, capped]);
    if (confirmed === null) {
      all.catch(() => undefined);
      return false;
    }
    return confirmed.every(Boolean);
  }
  finally {
    clearTimeout(timer);
  }
}

async function forgetFor(deps: PoppyDeps, userId: string, id: string): Promise<ForgetOutcome> {
  const [owned] = await deps.db.select({ id: poppyAddedCompanies.id }).from(poppyAddedCompanies)
    .where(and(eq(poppyAddedCompanies.id, id), eq(poppyAddedCompanies.userId, userId)))
    .limit(1);
  if (!owned) return "not_found";
  const signOutConfirmed = await signOutEvery(deps, userId, id);
  const outcome = await deps.db.transaction(async (tx): Promise<"forgotten" | "not_found"> => {
    const [row] = await tx.select().from(poppyAddedCompanies).where(eq(poppyAddedCompanies.id, id)).for("update");
    if (!row || row.userId !== userId) return "not_found";
    const [company] = row.companyId === null
      ? []
      : await tx.select().from(poppyCompanies).where(eq(poppyCompanies.id, row.companyId));
    const domains = [...new Set([row.requestedDomain, ...(company ? [company.domain, ...company.requestedDomains] : [])])];

    await tx.delete(poppyConversations).where(eq(poppyConversations.addedCompanyId, id));
    await tx.delete(poppySessions).where(eq(poppySessions.addedCompanyId, id));
    if (row.companyUserId !== null) await tx.delete(poppyKeys).where(eq(poppyKeys.companyUserId, row.companyUserId));
    await tx.delete(poppyWireLog).where(and(eq(poppyWireLog.userId, userId), inArray(poppyWireLog.company, domains)));
    await tx.delete(poppyWaits).where(and(eq(poppyWaits.act, "add"), eq(poppyWaits.rowId, id)));
    const signIns = await tx.select({ id: poppySignIns.id, dpopKeyId: poppySignIns.dpopKeyId }).from(poppySignIns)
      .where(eq(poppySignIns.addedCompanyId, id));
    const accounts = await tx.select({ dpopKeyId: poppyAccounts.dpopKeyId }).from(poppyAccounts)
      .where(eq(poppyAccounts.addedCompanyId, id));
    if (signIns.length > 0) {
      await tx.delete(poppyWaits).where(and(eq(poppyWaits.act, "sign_in"), inArray(poppyWaits.rowId, signIns.map((signIn) => signIn.id))));
    }
    await tx.delete(poppySignIns).where(eq(poppySignIns.addedCompanyId, id));
    await tx.delete(poppyAccounts).where(eq(poppyAccounts.addedCompanyId, id));
    const keyIds = [...signIns, ...accounts].flatMap((owner) => (owner.dpopKeyId === null ? [] : [owner.dpopKeyId]));
    if (keyIds.length > 0) await tx.delete(poppyKeys).where(inArray(poppyKeys.id, keyIds));
    await tx.delete(poppyAddedCompanies).where(eq(poppyAddedCompanies.id, id));
    return "forgotten";
  });
  return outcome === "not_found" ? "not_found" : { signOutConfirmed };
}

export async function forgetCompany(deps: PoppyDeps, userId: LoginSessionUserId, id: string): Promise<ForgetOutcome> {
  return forgetFor(deps, userId, id);
}

export async function forgetAllCompanies(userId: string): Promise<void> {
  const deps = await poppyDeps();
  if (!deps) return;
  const rows = await deps.db.select({ id: poppyAddedCompanies.id }).from(poppyAddedCompanies)
    .where(eq(poppyAddedCompanies.userId, userId));
  await Promise.all(rows.map((row) => forgetFor(deps, userId, row.id)));
}
