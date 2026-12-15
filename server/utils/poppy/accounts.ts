import { eq } from "drizzle-orm";
import { poppyAccounts, poppyAddedCompanies, poppyCompanies } from "../../db/schema/poppy";
import type { AccountRow } from "../../db/schema/poppy";
import type { PoppyAccountSummary } from "../../../shared/types/poppy";
import type { PoppyDeps } from "./deps";
import { openSecret, sealSecret } from "./kek";
import { revokeRefreshToken } from "./oauth";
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
