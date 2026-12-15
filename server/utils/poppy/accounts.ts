import { and, asc, eq } from "drizzle-orm";
import { poppyAccounts, poppyAddedCompanies, poppyCompanies, poppyKeys } from "../../db/schema/poppy";
import type { AccountRow } from "../../db/schema/poppy";
import type { PoppyAccountRow, PoppyAccountSummary } from "../../../shared/types/poppy";
import type { PoppyDeps } from "./deps";
import { openSecret, sealSecret } from "./kek";
import { refreshGrant, revokeRefreshToken } from "./oauth";
import type { OAuthTarget } from "./oauth";
import { oauthTarget, readSignInMetadata } from "./sign-in";

export function scopeList(scopes: string): string[] {
  return scopes.split(" ").filter((scope) => scope !== "");
}

export function scopeText(scopes: Iterable<string>): string {
  return [...new Set(scopes)].filter((scope) => scope !== "").sort().join(" ");
}

export function accountSummary(row: AccountRow): PoppyAccountSummary {
  return {
    id: row.id,
    label: row.label,
    status: row.status,
    signedOutBy: row.signedOutBy,
    scopes: scopeList(row.scopes),
  };
}

const background = new Set<Promise<unknown>>();

export function inBackground(work: Promise<unknown>): void {
  const tracked = work.catch((error: unknown) => {
    console.error(`[poppy] background work failed: ${error instanceof Error ? error.name : "unknown error"}`);
  }).finally(() => background.delete(tracked));
  background.add(tracked);
}

export async function settleBackground(): Promise<void> {
  while (background.size > 0) await Promise.all([...background]);
}

export const accountContext = (column: "refresh_token_ciphertext" | "retired_refresh_tokens_ciphertext" | "access_token_ciphertext", id: string) =>
  `poppy_accounts.${column}:${id}`;

export function readRetired(row: Pick<AccountRow, "id" | "retiredRefreshTokensCiphertext">): string[] {
  if (row.retiredRefreshTokensCiphertext === null) return [];
  const parsed: unknown = JSON.parse(openSecret(row.retiredRefreshTokensCiphertext, accountContext("retired_refresh_tokens_ciphertext", row.id)));
  return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
}

export function sealRetired(id: string, tokens: readonly string[]): string | null {
  return tokens.length === 0 ? null : sealSecret(JSON.stringify([...new Set(tokens)]), accountContext("retired_refresh_tokens_ciphertext", id));
}

export async function accountTarget(deps: PoppyDeps, account: Pick<AccountRow, "addedCompanyId" | "issuer">): Promise<OAuthTarget | null> {
  const [pair] = await deps.db
    .select({ added: poppyAddedCompanies, company: poppyCompanies })
    .from(poppyAddedCompanies)
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(eq(poppyAddedCompanies.id, account.addedCompanyId))
    .limit(1);
  if (!pair) return null;
  const meta = readSignInMetadata(pair.company);
  if ("refused" in meta || meta.issuer !== account.issuer) return null;
  return oauthTarget(meta, pair.added);
}

export async function revokeRetired(deps: PoppyDeps, accountId: string): Promise<{ remaining: number }> {
  const [account] = await deps.db.select().from(poppyAccounts).where(eq(poppyAccounts.id, accountId)).limit(1);
  if (!account) return { remaining: 0 };
  const retired = readRetired(account);
  if (retired.length === 0) return { remaining: 0 };
  const target = await accountTarget(deps, account);
  if (!target) return { remaining: retired.length };
  const confirmed = new Set<string>();
  for (const token of retired) {
    if (await revokeRefreshToken(deps, target, token) === "revoked") confirmed.add(token);
  }
  if (confirmed.size === 0) return { remaining: retired.length };
  return deps.db.transaction(async (tx) => {
    const [locked] = await tx.select().from(poppyAccounts).where(eq(poppyAccounts.id, accountId)).for("update");
    if (!locked) return { remaining: 0 };
    const left = readRetired(locked).filter((token) => !confirmed.has(token));
    await tx.update(poppyAccounts)
      .set({ retiredRefreshTokensCiphertext: sealRetired(accountId, left), updatedAt: new Date(deps.now()) })
      .where(eq(poppyAccounts.id, accountId));
    return { remaining: left.length };
  });
}

export const REFRESH_AT_SHARE_OF_LIFETIME = 0.8;

export function refreshDue(token: { obtainedAt: Date; expiresAt: Date | null }, now: Date): boolean {
  if (token.expiresAt === null) return false;
  const obtained = token.obtainedAt.getTime();
  const lifetime = token.expiresAt.getTime() - obtained;
  if (lifetime <= 0) return true;
  return now.getTime() >= obtained + lifetime * REFRESH_AT_SHARE_OF_LIFETIME;
}

export type AccountAccess = {
  accountId: string;
  generation: number;
  accessToken: string;
  tokenType: "Bearer" | "DPoP";
  dpopKeyId: string | null;
};

export type SignedOut = { signedOut: "user" | "company" };
export type RefreshUnavailable = { error: "company_unavailable" };

function storedAccess(row: AccountRow): AccountAccess | null {
  if (row.accessTokenCiphertext === null || row.accessTokenType === null) return null;
  return {
    accountId: row.id,
    generation: row.refreshGeneration,
    accessToken: openSecret(row.accessTokenCiphertext, accountContext("access_token_ciphertext", row.id)),
    tokenType: row.accessTokenType,
    dpopKeyId: row.dpopKeyId,
  };
}

const signedOutOf = (row: AccountRow): SignedOut => ({ signedOut: row.signedOutBy ?? "company" });

async function markSignedOutByCompany(db: PoppyDeps["db"], row: AccountRow, now: number): Promise<SignedOut> {
  await db.update(poppyAccounts)
    .set({
      status: "signed_out",
      signedOutBy: "company",
      refreshTokenCiphertext: null,
      accessTokenCiphertext: null,
      accessTokenType: null,
      accessTokenObtainedAt: null,
      accessTokenExpiresAt: null,
      dpopKeyId: null,
      refreshGeneration: row.refreshGeneration + 1,
      updatedAt: new Date(now),
    })
    .where(eq(poppyAccounts.id, row.id));
  if (row.dpopKeyId !== null) await db.delete(poppyKeys).where(eq(poppyKeys.id, row.dpopKeyId));
  console.info(`poppy.account.signed_out ${row.id} company`);
  return { signedOut: "company" };
}

export type AccountOwner = { userId: string; addedCompanyId: string };

export async function isAccountOf(deps: PoppyDeps, accountId: string, owner: AccountOwner): Promise<boolean> {
  const [row] = await deps.db.select({ id: poppyAccounts.id }).from(poppyAccounts)
    .where(and(eq(poppyAccounts.id, accountId), eq(poppyAccounts.userId, owner.userId), eq(poppyAccounts.addedCompanyId, owner.addedCompanyId)))
    .limit(1);
  return row !== undefined;
}

export async function accessFor(deps: PoppyDeps, accountId: string): Promise<AccountAccess | SignedOut | RefreshUnavailable> {
  const [row] = await deps.db.select().from(poppyAccounts).where(eq(poppyAccounts.id, accountId)).limit(1);
  if (!row) return { signedOut: "user" };
  if (row.status === "signed_out") return signedOutOf(row);
  if (!await accountTarget(deps, row)) {
    return deps.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(poppyAccounts).where(eq(poppyAccounts.id, accountId)).for("update");
      if (!locked) return { signedOut: "user" } as const;
      if (locked.status === "signed_out") return signedOutOf(locked);
      return markSignedOutByCompany(tx, locked, deps.now());
    });
  }
  const access = storedAccess(row);
  const due = access === null || row.accessTokenObtainedAt === null
    || refreshDue({ obtainedAt: row.accessTokenObtainedAt, expiresAt: row.accessTokenExpiresAt }, new Date(deps.now()));
  if (access !== null && !due) return access;
  return refreshAccount(deps, accountId, row.refreshGeneration);
}

export async function refreshAccount(
  deps: PoppyDeps,
  accountId: string,
  seenGeneration: number,
): Promise<AccountAccess | SignedOut | RefreshUnavailable> {
  return deps.db.transaction(async (tx) => {
    const locked = { ...deps, db: tx };
    const [row] = await tx.select().from(poppyAccounts).where(eq(poppyAccounts.id, accountId)).for("update");
    if (!row) return { signedOut: "user" } as const;
    if (row.status === "signed_out") return signedOutOf(row);
    if (row.refreshGeneration !== seenGeneration) return storedAccess(row) ?? { error: "company_unavailable" } as const;
    const target = await accountTarget(locked, row);
    if (row.refreshTokenCiphertext === null || !target) return markSignedOutByCompany(tx, row, deps.now());

    const refreshed = await refreshGrant(locked, target, {
      refreshToken: openSecret(row.refreshTokenCiphertext, accountContext("refresh_token_ciphertext", row.id)),
      dpopKeyId: row.dpopKeyId,
    });
    if (!refreshed.ok) {
      if (refreshed.error === "invalid_grant") return markSignedOutByCompany(tx, row, deps.now());
      return { error: "company_unavailable" } as const;
    }
    const tokens = refreshed.value;
    const now = deps.now();
    const generation = row.refreshGeneration + 1;
    await tx.update(poppyAccounts)
      .set({
        accessTokenCiphertext: sealSecret(tokens.accessToken, accountContext("access_token_ciphertext", row.id)),
        accessTokenType: tokens.tokenType,
        accessTokenObtainedAt: new Date(now),
        accessTokenExpiresAt: tokens.expiresIn === null ? null : new Date(now + tokens.expiresIn * 1000),
        ...(tokens.refreshToken === null
          ? {}
          : { refreshTokenCiphertext: sealSecret(tokens.refreshToken, accountContext("refresh_token_ciphertext", row.id)) }),
        refreshGeneration: generation,
        updatedAt: new Date(now),
      })
      .where(eq(poppyAccounts.id, row.id));
    return { accountId: row.id, generation, accessToken: tokens.accessToken, tokenType: tokens.tokenType, dpopKeyId: row.dpopKeyId };
  });
}

export async function accountsFor(deps: PoppyDeps, userId: string, addedCompanyId: string, issuer: string | null): Promise<PoppyAccountSummary[]> {
  const rows = await deps.db.select().from(poppyAccounts)
    .where(and(eq(poppyAccounts.userId, userId), eq(poppyAccounts.addedCompanyId, addedCompanyId)))
    .orderBy(asc(poppyAccounts.signedInAt));
  return rows.filter((row) => issuer === null || row.issuer === issuer).map(accountSummary);
}

export async function signOutAccount(deps: PoppyDeps, userId: string, accountId: string): Promise<{ confirmed: boolean } | null> {
  const found = await deps.db.transaction(async (tx) => {
    const [row] = await tx.select().from(poppyAccounts)
      .where(and(eq(poppyAccounts.id, accountId), eq(poppyAccounts.userId, userId)))
      .for("update");
    if (!row) return false;
    if (row.status === "signed_out" && row.refreshTokenCiphertext === null && row.dpopKeyId === null) return true;
    const current = row.refreshTokenCiphertext === null
      ? []
      : [openSecret(row.refreshTokenCiphertext, accountContext("refresh_token_ciphertext", row.id))];
    await tx.update(poppyAccounts)
      .set({
        status: "signed_out",
        signedOutBy: row.status === "signed_out" ? row.signedOutBy : "user",
        refreshTokenCiphertext: null,
        retiredRefreshTokensCiphertext: sealRetired(row.id, [...readRetired(row), ...current]),
        accessTokenCiphertext: null,
        accessTokenType: null,
        accessTokenObtainedAt: null,
        accessTokenExpiresAt: null,
        dpopKeyId: null,
        refreshGeneration: row.refreshGeneration + 1,
        updatedAt: new Date(deps.now()),
      })
      .where(eq(poppyAccounts.id, row.id));
    if (row.dpopKeyId !== null) await tx.delete(poppyKeys).where(eq(poppyKeys.id, row.dpopKeyId));
    if (row.status === "signed_in") console.info(`poppy.account.signed_out ${row.id} user`);
    return true;
  });
  if (!found) return null;
  const { remaining } = await revokeRetired(deps, accountId);
  return { confirmed: remaining === 0 };
}

export async function accountsOfUser(deps: PoppyDeps, userId: string): Promise<Map<string, AccountRow[]>> {
  const rows = await deps.db.select().from(poppyAccounts)
    .where(eq(poppyAccounts.userId, userId))
    .orderBy(asc(poppyAccounts.signedInAt), asc(poppyAccounts.id));
  const byCompany = new Map<string, AccountRow[]>();
  for (const row of rows) byCompany.set(row.addedCompanyId, [...(byCompany.get(row.addedCompanyId) ?? []), row]);
  return byCompany;
}

export function accountRows(rows: readonly AccountRow[]): PoppyAccountRow[] {
  return rows.map((row, index) => ({
    ...accountSummary(row),
    name: row.label ?? `Account ${index + 1}`,
    signOutUnconfirmed: row.status === "signed_out" && row.retiredRefreshTokensCiphertext !== null,
  }));
}
