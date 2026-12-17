import { and, eq, inArray, ne } from "drizzle-orm";
import { poppyAccounts, poppyAddedCompanies, poppyCompanies, poppyOperations } from "../../db/schema/poppy";
import type { AccountRow, CompanyRow } from "../../db/schema/poppy";
import type {
  ApprovalBlock, ApprovalPageView, CompanyText, MoneyRow, OperationListItem, OperationModelView, OperationOutcome, OperationState,
  PoppyApiCallData, PoppyToolResult, TermsChange, TermsRow,
} from "../../../shared/types/poppy";
import { storedOutcomeResult } from "./api-call";
import { budgetCompanyText, COMPANY_TEXT_LIMIT, toCompanyText } from "./company-text";
import { displayName } from "./added-companies";
import type { PoppyDeps } from "./deps";
import type { JsonObject, JsonValue } from "./operation-challenge";
import { parseApprovalDeclined } from "./operation-challenge";
import { statusLookupFor } from "./operation-lookups";
import { headOf, isLapsed, listOperations, offersOperations, openOutcomeBody, openSummary, openTerms, readOperationForUser, sweepOperations } from "./operations";
import type { OperationRow } from "./operations";
import { declaredExtensionsFor, serializeExtensionsHeader } from "./versions";
import { actPageUrl } from "./waits";

export const MONEY_DEPTH = 3;
export const ALTERNATIVE_TEXT_LIMIT = 2_000;
export const REASON_TEXT_LIMIT = 1_000;

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

export function labelForTermsKey(key: string): string {
  const words = key.split(/[_.]+/).filter((word) => word !== "");
  if (words.length > 1 && words.at(-1)!.toLowerCase() === "id") words.pop();
  if (words.length === 0) return key;
  const text = words.join(" ").toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function leafText(value: JsonValue): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function leaves(value: JsonValue, path: string, out: Array<{ path: string; key: string; value: JsonValue }>, key: string): void {
  if (isObject(value) && Object.keys(value).length > 0) {
    for (const [child, inner] of Object.entries(value)) leaves(inner, path === "" ? child : `${path}.${child}`, out, child);
    return;
  }
  if (Array.isArray(value) && value.length > 0) {
    value.forEach((inner, index) => leaves(inner, `${path}.${index}`, out, key));
    return;
  }
  out.push({ path, key, value });
}

export function flattenTerms(terms: JsonObject): TermsRow[] {
  const out: Array<{ path: string; key: string; value: JsonValue }> = [];
  for (const [key, value] of Object.entries(terms)) leaves(value, key, out, key);
  return out.map(({ path, value }) => ({ path, label: labelForTermsKey(labelPath(path)), value: leafText(value) }));
}

function labelPath(path: string): string {
  return path.split(".").filter((part) => !/^\d+$/.test(part)).join("_");
}

export function moneyRows(terms: JsonObject): MoneyRow[] {
  const rows: MoneyRow[] = [];
  const visit = (value: JsonValue, path: string, depth: number) => {
    if (depth > MONEY_DEPTH) return;
    if (isObject(value)) {
      if (path !== "" && typeof value.amount === "string" && typeof value.currency === "string") {
        rows.push({ path, label: labelForTermsKey(labelPath(path)), amount: value.amount, currency: value.currency });
      }
      for (const [key, inner] of Object.entries(value)) visit(inner, path === "" ? key : `${path}.${key}`, depth + 1);
    }
    else if (Array.isArray(value)) {
      value.forEach((inner, index) => visit(inner, `${path}.${index}`, depth + 1));
    }
  };
  visit(terms, "", 0);
  return rows;
}

export function diffTerms(before: JsonObject, after: JsonObject): TermsChange[] {
  const was = new Map(flattenTerms(before).map((row) => [row.path, row]));
  const now = new Map(flattenTerms(after).map((row) => [row.path, row]));
  const changes: TermsChange[] = [];
  for (const [path, row] of now) {
    const old = was.get(path);
    if (old?.value !== row.value) changes.push({ path, label: row.label, before: old?.value ?? null, after: row.value });
  }
  for (const [path, row] of was) if (!now.has(path)) changes.push({ path, label: row.label, before: row.value, after: null });
  return changes;
}

export function undoLine(company: CompanyRow, account: AccountRow | null): ApprovalPageView["undo"] {
  if (account === null) return "not_stated";
  const scopes = account.scopes.split(/\s+/).filter((scope) => scope !== "");
  const auth = isObject(company.document.auth as JsonValue) ? company.document.auth as JsonObject : {};
  const hints = isObject(auth.scope_hints) ? auth.scope_hints : {};
  const reversible = scopes.length > 0 && scopes.every((scope) => {
    const hint = hints[scope];
    return isObject(hint) && (hint.changes === "none" || hint.changes === "reversible");
  });
  return reversible ? "company_says_reversible" : "not_stated";
}

export function companyOffersOperations(company: CompanyRow): boolean {
  return offersOperations(serializeExtensionsHeader(declaredExtensionsFor(company.document.extensions)));
}

export function firstLine(text: string | null): string | null {
  if (text === null) return null;
  const line = text.split(/\r?\n/)[0]!.trim();
  return line === "" ? null : line.slice(0, 200);
}

export function outcomeKind(row: Pick<OperationRow, "state" | "lastEvent">): OperationOutcome | null {
  switch (row.state as OperationState) {
    case "performed":
      return "performed";
    case "declined":
      return row.lastEvent === "user_declined" ? "declined_by_user" : "declined_by_company";
    case "expired":
      return row.lastEvent === "superseded" || row.lastEvent === "company_replaced" ? "replaced" : "expired";
    case "unknown":
      return "unknown";
    default:
      return null;
  }
}

function plainText(value: unknown, limit: number): string | null {
  if (value === null || value === undefined) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.slice(0, limit);
}

function declineOf(row: OperationRow): { reason: string | null; alternative: string | null } {
  const body = openOutcomeBody(row);
  if (body === null || row.outcomeStatus === null) return { reason: null, alternative: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body).toString("utf8"));
  }
  catch {
    return { reason: null, alternative: null };
  }
  const decline = parseApprovalDeclined(row.outcomeStatus, parsed);
  if (!decline) return { reason: null, alternative: null };
  return { reason: plainText(decline.reason, REASON_TEXT_LIMIT), alternative: plainText(decline.alternative, ALTERNATIVE_TEXT_LIMIT) };
}

export type OperationContext = { company: CompanyRow; account: AccountRow | null };

export async function operationContext(deps: PoppyDeps, row: OperationRow): Promise<OperationContext> {
  const [found] = await deps.db
    .select({ company: poppyCompanies })
    .from(poppyAddedCompanies)
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(eq(poppyAddedCompanies.id, row.addedCompanyId))
    .limit(1);
  if (!found) throw new Error("an Operation needs its Added Company");
  const [account] = row.accountId === null
    ? []
    : await deps.db.select().from(poppyAccounts).where(eq(poppyAccounts.id, row.accountId)).limit(1);
  return { company: found.company, account: account ?? null };
}

export function companyLabel(company: CompanyRow): { name: string; domain: string } {
  return { name: displayName(company.name) ?? company.domain, domain: company.domain };
}

export function accountLabel(account: AccountRow | null): { label: string } | null {
  return account === null ? null : { label: account.label ?? "Your account" };
}

export function blockFor(row: OperationRow, context: OperationContext, now: number): ApprovalBlock | null {
  if (isLapsed(row, now)) return "expired";
  if (row.accountId !== null && (context.account === null || context.account.status === "signed_out")) return "sign_in_required";
  if (!companyOffersOperations(context.company)) return "operations_not_offered";
  return null;
}

export function isCheckAvailable(row: Pick<OperationRow, "state" | "expiresAt">, companyDomain: string, now: number): boolean {
  return row.state === "unknown" && (!isLapsed(row, now) || statusLookupFor(companyDomain) !== null);
}

export async function buildApprovalPageView(deps: PoppyDeps, row: OperationRow): Promise<ApprovalPageView> {
  const context = await operationContext(deps, row);
  const terms = openTerms(row);
  const now = deps.now();
  const [newer] = await deps.db.select({ id: poppyOperations.id }).from(poppyOperations).where(eq(poppyOperations.supersedesId, row.id)).limit(1);
  const [older] = row.supersedesId === null
    ? []
    : await deps.db.select().from(poppyOperations).where(eq(poppyOperations.id, row.supersedesId)).limit(1);
  const unknown = await deps.db.select().from(poppyOperations).where(and(
    eq(poppyOperations.userId, row.userId),
    eq(poppyOperations.addedCompanyId, row.addedCompanyId),
    eq(poppyOperations.state, "unknown"),
    ne(poppyOperations.id, row.id),
  ));
  const kind = outcomeKind(row);
  const blockedBecause = row.state === "awaiting_approval" ? blockFor(row, context, now) : null;
  return {
    id: row.id,
    state: row.state,
    company: companyLabel(context.company),
    account: accountLabel(context.account),
    summary: openSummary(row),
    termsRows: flattenTerms(terms),
    money: moneyRows(terms),
    termsJson: JSON.stringify(terms, null, 2),
    revision: row.revision,
    expiresAt: row.expiresAt.toISOString(),
    undo: undoLine(context.company, context.account),
    changes: older ? diffTerms(openTerms(older as OperationRow), terms) : [],
    replacedBy: newer?.id ?? null,
    unknownAtCompany: unknown.map((other) => ({ id: other.id, summaryFirstLine: firstLine(openSummary(other as OperationRow)) })),
    approval: row.approvedAt === null || row.reference === null ? null : { approvedAt: row.approvedAt.toISOString(), reference: row.reference },
    outcome: kind === null ? null : { kind, ...(kind === "declined_by_company" ? declineOf(row) : { reason: null, alternative: null }) },
    canApprove: row.state === "awaiting_approval" && blockedBecause === null,
    blockedBecause,
    checkAvailable: isCheckAvailable(row, context.company.domain, now),
  };
}

export async function listOperationItems(deps: PoppyDeps, userId: string): Promise<OperationListItem[]> {
  await sweepOperations(deps, userId);
  const rows = await listOperations(deps, userId);
  if (rows.length === 0) return [];
  const addedIds = [...new Set(rows.map((row) => row.addedCompanyId))];
  const accountIds = [...new Set(rows.flatMap((row) => (row.accountId === null ? [] : [row.accountId])))];
  const companies = await deps.db
    .select({ addedId: poppyAddedCompanies.id, company: poppyCompanies })
    .from(poppyAddedCompanies)
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(inArray(poppyAddedCompanies.id, addedIds));
  const accounts = accountIds.length === 0 ? [] : await deps.db.select().from(poppyAccounts).where(inArray(poppyAccounts.id, accountIds));
  const companyOf = new Map(companies.map(({ addedId, company }) => [addedId, company]));
  const accountOf = new Map(accounts.map((account) => [account.id, account]));
  const now = deps.now();
  const items = rows.flatMap((row): OperationListItem[] => {
    const company = companyOf.get(row.addedCompanyId);
    if (!company) return [];
    return [{
      id: row.id,
      company: companyLabel(company),
      summaryFirstLine: firstLine(openSummary(row)),
      state: row.state,
      updatedAt: row.updatedAt.toISOString(),
      account: accountLabel(row.accountId === null ? null : accountOf.get(row.accountId) ?? null),
      checkAvailable: isCheckAvailable(row, company.domain, now),
    }];
  });
  return [...items.filter((item) => item.state === "unknown"), ...items.filter((item) => item.state !== "unknown")];
}

export const MODEL_LIST_DEFAULT = 20;

export type ModelListQuery = { userId: string; company?: string; state?: OperationState; limit: number };

function modelText(domain: string, row: OperationRow): CompanyText {
  const summary = openSummary(row);
  const lines = [`Operation ${row.id}`];
  if (summary !== null) lines.push(`Summary: ${summary}`);
  lines.push(`Terms: ${JSON.stringify(openTerms(row))}`);
  return toCompanyText(domain, lines.join("\n"));
}

export async function listOperationsForModel(
  deps: PoppyDeps,
  query: ModelListQuery,
  addedCompanyId: string | null,
): Promise<{ operations: OperationModelView[]; companyText: CompanyText[] }> {
  await sweepOperations(deps, query.userId);
  const rows = await listOperations(deps, query.userId, {
    limit: query.limit,
    ...(addedCompanyId === null ? {} : { addedCompanyId }),
    ...(query.state === undefined ? {} : { states: [query.state] }),
  });
  if (rows.length === 0) return { operations: [], companyText: [] };
  const companies = await deps.db
    .select({ addedId: poppyAddedCompanies.id, domain: poppyCompanies.domain })
    .from(poppyAddedCompanies)
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(inArray(poppyAddedCompanies.id, [...new Set(rows.map((row) => row.addedCompanyId))]));
  const domainOf = new Map(companies.map(({ addedId, domain }) => [addedId, domain]));
  const replaced = await deps.db
    .select({ id: poppyOperations.id, supersedesId: poppyOperations.supersedesId })
    .from(poppyOperations)
    .where(inArray(poppyOperations.supersedesId, rows.map((row) => row.id)));
  const newerOf = new Map(replaced.map(({ id, supersedesId }) => [supersedesId, id]));
  const now = deps.now();
  const shown = rows.filter((row) => domainOf.has(row.addedCompanyId));
  const operations = shown.map((row): OperationModelView => ({
    id: row.id,
    company: domainOf.get(row.addedCompanyId)!,
    state: row.state,
    expiresAt: row.expiresAt.toISOString(),
    approvedAt: row.approvedAt?.toISOString() ?? null,
    approvalUrl: row.state === "awaiting_approval" && !isLapsed(row, now) ? actPageUrl(deps.config, "approval", row.id) : null,
    replacedBy: newerOf.get(row.id) ?? null,
    outcome: outcomeKind(row),
  }));
  const texts = budgetCompanyText(shown.map((row) => modelText(domainOf.get(row.addedCompanyId)!, row)), COMPANY_TEXT_LIMIT);
  return { operations, companyText: texts.filter((item): item is CompanyText => item !== null) };
}

export async function operationResult(deps: PoppyDeps, userId: string, id: string): Promise<PoppyToolResult<PoppyApiCallData> | null> {
  await sweepOperations(deps, userId);
  const row = await readOperationForUser(deps, userId, id);
  if (!row) return null;
  const head = await headOf(deps, row);
  const context = await operationContext(deps, head);
  switch (head.state as OperationState) {
    case "performed": {
      const body = openOutcomeBody(head) ?? new Uint8Array();
      return storedOutcomeResult(context.company.domain, head.outcomeStatus ?? 200, body);
    }
    case "declined":
      return head.lastEvent === "user_declined"
        ? { status: "error", code: "operation_declined_by_user", message: "The User declined. Nothing was performed." }
        : { status: "error", code: "operation_declined", message: "The Company declined. Nothing was performed. The reason is on the Companies page." };
    case "expired":
      return { status: "error", code: "operation_expired", message: "The request expired before it was approved. Nothing was performed." };
    case "unknown":
      return { status: "unknown_outcome", reference: head.id };
    default:
      return { status: "needs_user", act: "approval", url: actPageUrl(deps.config, "approval", head.id) };
  }
}
