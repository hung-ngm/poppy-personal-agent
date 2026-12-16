import { createHmac, randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, lte } from "drizzle-orm";
import { poppyAddedCompanies, poppyCompanies, poppyOperations, poppyWaits } from "../../db/schema/poppy";
import type { OperationRowRecord } from "../../db/schema/poppy";
import { FINAL_OPERATION_STATES } from "../../../shared/types/poppy";
import type { ApprovalPageView, ApprovalResult, OperationState, PoppyWakePrompt } from "../../../shared/types/poppy";
import { accessFor } from "./accounts";
import { newApprovalReference } from "./approval-header";
import type { ApprovalHeader, CompanyIdString } from "./approval-header";
import type { LoginSessionUserId } from "./login-session-brand";
import { ATTEMPT_TIMEOUT_MS, LEASE_MARGIN_MS, operationSession, sendApprovedOperation } from "./operation-send";
import { buildApprovalPageView } from "./operation-view";
import { wake } from "./waits";
import { displayName } from "./added-companies";
import type { PoppyDb, PoppyDeps } from "./deps";
import type { ApiOperationTarget, CompanyUrl } from "./engine";
import { newLocalId } from "./ids";
import { deriveSubkey, openSecret, sealSecret } from "./kek";
import type { JsonObject, JsonValue, OperationChallenge } from "./operation-challenge";
import { OPERATION_EVENTS, OperationConflictError } from "./operation-states";
import type { OperationEvent, SettledOutcome } from "./operation-states";
import { OPERATIONS_EXTENSION, serializeExtensionsHeader } from "./versions";

export type OperationRowId = string & { readonly __brand: "OperationRowId" };
export type OperationRow = Omit<OperationRowRecord, "id"> & { id: OperationRowId };

export type StoredRequest = {
  method: string;
  url: string;
  headers: readonly [string, string][];
  body: Uint8Array | null;
  companyUrl: CompanyUrl;
  apiOperation: ApiOperationTarget;
};

export const EXPIRY_MARGIN_MS = 10_000;
export const DIGEST_SUBKEY_INFO = "poppy/operations/request-digest";

export const RESEND_HEADERS = ["content-type", "accept", "accept-language", "content-language"] as const;
const RESERVED_HEADERS = new Set(["authorization", "dpop", "idempotency-key", "cookie", "host", "content-length", "connection", "transfer-encoding"]);
const OPERATIONS_MEMBER = serializeExtensionsHeader([OPERATIONS_EXTENSION]);
const LIVE_STATES = ["awaiting_approval", "approved", "unknown"] as const satisfies readonly OperationState[];
const HOLD_ORDER: Record<string, number> = { unknown: 0, approved: 1, awaiting_approval: 2 };
const FINAL = new Set<OperationState>(FINAL_OPERATION_STATES);

export function offersOperations(sessionValue: string): boolean {
  return sessionValue.split(",").some((member) => member.trim() === OPERATIONS_MEMBER);
}

export function isReservedHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith("poppy-") || RESERVED_HEADERS.has(lower);
}

export function resendHeaders(headers: Record<string, string>, modelHeaders: readonly string[]): [string, string][] {
  const kept = new Set<string>([...RESEND_HEADERS, ...modelHeaders.map((name) => name.toLowerCase())]);
  return Object.entries(headers)
    .map(([name, value]): [string, string] => [name.toLowerCase(), value])
    .filter(([name]) => kept.has(name) && !isReservedHeader(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const contextOf = (rowId: string, column: string) => `poppy_operations.${column}:${rowId}`;

function sealColumn(rowId: OperationRowId, column: string, plain: Uint8Array): string {
  return sealSecret(Buffer.from(plain).toString("base64url"), contextOf(rowId, column));
}

function openColumn(rowId: OperationRowId, column: string, sealed: string): Uint8Array {
  return new Uint8Array(Buffer.from(openSecret(sealed, contextOf(rowId, column)), "base64url"));
}

const utf8 = (text: string) => new Uint8Array(Buffer.from(text, "utf8"));
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8");

function lengthPrefixed(part: Uint8Array): Buffer {
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(part.length));
  return Buffer.concat([length, part]);
}

export function requestDigest(request: Pick<StoredRequest, "method" | "url" | "body">): string {
  const body = request.body ?? new Uint8Array(0);
  return createHmac("sha256", deriveSubkey(DIGEST_SUBKEY_INFO))
    .update(Buffer.concat([lengthPrefixed(utf8(request.method)), lengthPrefixed(utf8(request.url)), lengthPrefixed(body)]))
    .digest("base64url");
}

type StoredTarget = { url: string; companyUrl: CompanyUrl; apiOperation: ApiOperationTarget };

function sealedRequestColumns(id: OperationRowId, request: StoredRequest) {
  const target: StoredTarget = { url: request.url, companyUrl: request.companyUrl, apiOperation: request.apiOperation };
  return {
    requestMethod: request.method,
    requestUrlSealed: sealColumn(id, "request_url_sealed", utf8(JSON.stringify(target))),
    requestHeadersSealed: sealColumn(id, "request_headers_sealed", utf8(JSON.stringify(request.headers))),
    requestBodySealed: request.body === null ? null : sealColumn(id, "request_body_sealed", request.body),
    requestDigest: requestDigest(request),
  };
}

export function openStoredRequest(row: OperationRow): StoredRequest {
  const target = JSON.parse(text(openColumn(row.id, "request_url_sealed", row.requestUrlSealed))) as StoredTarget;
  const headers = JSON.parse(text(openColumn(row.id, "request_headers_sealed", row.requestHeadersSealed))) as [string, string][];
  return {
    method: row.requestMethod,
    url: target.url,
    headers,
    body: row.requestBodySealed === null ? null : openColumn(row.id, "request_body_sealed", row.requestBodySealed),
    companyUrl: target.companyUrl,
    apiOperation: target.apiOperation,
  };
}

export function openTerms(row: OperationRow): JsonObject {
  return JSON.parse(text(openColumn(row.id, "terms_sealed", row.termsSealed))) as JsonObject;
}

export function openSummary(row: OperationRow): string | null {
  return row.summarySealed === null ? null : text(openColumn(row.id, "summary_sealed", row.summarySealed));
}

export function openOutcomeBody(row: OperationRow): Uint8Array | null {
  return row.outcomeBodySealed === null ? null : openColumn(row.id, "outcome_body_sealed", row.outcomeBodySealed);
}

type Executor = Pick<PoppyDb, "select" | "update" | "insert">;

const asRow = (record: OperationRowRecord) => record as OperationRow;

function eventColumns(id: OperationRowId, event: OperationEvent, now: Date) {
  const columns: Partial<OperationRowRecord> = {};
  switch (event.kind) {
    case "user_approved":
      columns.approver = event.approval.approver;
      columns.approvedAt = new Date(event.approval.approvedAt * 1_000);
      columns.inputType = event.approval.inputType;
      columns.reference = event.approval.reference;
      columns.idempotencyKey = event.idempotencyKey;
      columns.leaseUntil = new Date(now.getTime() + ATTEMPT_TIMEOUT_MS + LEASE_MARGIN_MS);
      break;
    case "outcome_lost":
      columns.unknownReason = event.reason;
      break;
    case "company_performed":
    case "company_declined":
    case "company_replaced":
    case "resend_performed":
    case "resend_declined":
      columns.outcomeStatus = event.outcome.status;
      columns.outcomeBodySealed = sealColumn(id, "outcome_body_sealed", event.outcome.body);
      break;
    default:
      break;
  }
  if (FINAL.has(OPERATION_EVENTS[event.kind].to)) columns.settledAt = now;
  return columns;
}

async function readRow(db: Executor, id: string): Promise<OperationRow | null> {
  const [row] = await db.select().from(poppyOperations).where(eq(poppyOperations.id, id)).limit(1);
  return row ? asRow(row) : null;
}

async function applyEventWith(db: Executor, now: Date, id: OperationRowId, event: OperationEvent): Promise<OperationRow> {
  const { from, to } = OPERATION_EVENTS[event.kind];
  const owner = event.kind === "user_approved" || event.kind === "user_declined" ? eq(poppyOperations.userId, event.userId) : undefined;
  const [moved] = await db
    .update(poppyOperations)
    .set({ state: to, lastEvent: event.kind, ...eventColumns(id, event, now), updatedAt: now })
    .where(and(eq(poppyOperations.id, id), eq(poppyOperations.state, from), owner))
    .returning();
  if (moved) return asRow(moved);
  const current = await readRow(db, id);
  throw new OperationConflictError(current?.state ?? from);
}

export async function readOperationRow(deps: PoppyDeps, id: string): Promise<OperationRow | null> {
  return readRow(deps.db, id);
}

export async function applyOperationEvent(deps: PoppyDeps, id: OperationRowId, event: OperationEvent): Promise<OperationRow> {
  return applyEventWith(deps.db, new Date(deps.now()), id, event);
}

export type RecordChallengeInput = {
  userId: string;
  addedCompanyId: string;
  accountId: string | null;
  sessionId: string;
  request: StoredRequest;
  challenge: OperationChallenge;
  callKey?: string | null;
};

export type RecordChallengeResult =
  | { kind: "awaiting"; row: OperationRow }
  | { kind: "in_flight"; row: OperationRow }
  | { kind: "held"; unknownRow: OperationRow }
  | { kind: "invalid"; code: "company_protocol_error" };

function termsJson(terms: JsonObject | JsonValue): string {
  return canonicalJson(terms);
}

async function insertChallengeRow(db: Executor, input: RecordChallengeInput, supersedesId: string | null): Promise<OperationRow> {
  const id = newLocalId("opr") as OperationRowId;
  const [row] = await db.insert(poppyOperations).values({
    id,
    userId: input.userId,
    addedCompanyId: input.addedCompanyId,
    accountId: input.accountId,
    sessionId: input.sessionId,
    supersedesId,
    operationId: input.challenge.operationId,
    revision: input.challenge.revision,
    expiresAt: input.challenge.expiresAt,
    callKey: input.callKey ?? null,
    termsSealed: sealColumn(id, "terms_sealed", utf8(termsJson(input.challenge.terms))),
    summarySealed: input.challenge.summary === null ? null : sealColumn(id, "summary_sealed", utf8(input.challenge.summary)),
    ...sealedRequestColumns(id, input.request),
  }).returning();
  return asRow(row!);
}

async function recordOnce(deps: PoppyDeps, input: RecordChallengeInput): Promise<RecordChallengeResult> {
  const now = new Date(deps.now());
  return deps.db.transaction(async (tx) => {
    const [found] = await tx.select().from(poppyOperations).where(and(
      eq(poppyOperations.userId, input.userId),
      eq(poppyOperations.addedCompanyId, input.addedCompanyId),
      eq(poppyOperations.operationId, input.challenge.operationId),
      inArray(poppyOperations.state, LIVE_STATES),
    )).limit(1).for("update");
    if (!found) return { kind: "awaiting", row: await insertChallengeRow(tx, input, null) };
    const live = asRow(found);
    if (live.state === "unknown") return { kind: "held", unknownRow: live };
    if (live.state === "approved") return { kind: "in_flight", row: live };
    if (live.revision === input.challenge.revision) {
      return termsJson(openTerms(live)) === termsJson(input.challenge.terms)
        ? { kind: "awaiting", row: live }
        : { kind: "invalid", code: "company_protocol_error" };
    }
    await applyEventWith(tx, now, live.id, { kind: "superseded" });
    const row = await insertChallengeRow(tx, input, live.id);
    await moveApprovalWaits(tx, live.id, row.id);
    return { kind: "awaiting", row };
  });
}

function isUniqueViolation(error: unknown): boolean {
  for (let cause: unknown = error; cause; cause = (cause as { cause?: unknown }).cause) {
    if ((cause as { code?: unknown }).code === "23505") return true;
  }
  return false;
}

export async function recordOperationChallenge(deps: PoppyDeps, input: RecordChallengeInput): Promise<RecordChallengeResult> {
  try {
    return await recordOnce(deps, input);
  }
  catch (error) {
    if (!isUniqueViolation(error)) throw error;
    return recordOnce(deps, input);
  }
}

export async function findCallOperation(deps: PoppyDeps, userId: string, callKey: string): Promise<OperationRow | null> {
  const [row] = await deps.db.select().from(poppyOperations)
    .where(and(eq(poppyOperations.userId, userId), eq(poppyOperations.callKey, callKey)))
    .orderBy(desc(poppyOperations.createdAt))
    .limit(1);
  return row ? headOf(deps, asRow(row)) : null;
}

export async function findHold(deps: PoppyDeps, input: {
  userId: string; addedCompanyId: string; accountId: string | null; digest: string;
}): Promise<OperationRow | null> {
  const rows = await deps.db.select().from(poppyOperations).where(and(
    eq(poppyOperations.userId, input.userId),
    eq(poppyOperations.addedCompanyId, input.addedCompanyId),
    input.accountId === null ? isNull(poppyOperations.accountId) : eq(poppyOperations.accountId, input.accountId),
    eq(poppyOperations.requestDigest, input.digest),
    inArray(poppyOperations.state, LIVE_STATES),
  ));
  rows.sort((a, b) => HOLD_ORDER[a.state]! - HOLD_ORDER[b.state]! || b.createdAt.getTime() - a.createdAt.getTime());
  return rows[0] ? asRow(rows[0]) : null;
}

async function applyQuietly(deps: PoppyDeps, id: OperationRowId, event: OperationEvent): Promise<void> {
  try {
    await applyOperationEvent(deps, id, event);
  }
  catch (error) {
    if (!(error instanceof OperationConflictError)) throw error;
  }
}

export async function sweepOperations(deps: PoppyDeps, userId: string): Promise<void> {
  const now = deps.now();
  const lapsing = await deps.db.select({ id: poppyOperations.id }).from(poppyOperations).where(and(
    eq(poppyOperations.userId, userId),
    eq(poppyOperations.state, "awaiting_approval"),
    lte(poppyOperations.expiresAt, new Date(now + EXPIRY_MARGIN_MS)),
  ));
  const stale = await deps.db.select({ id: poppyOperations.id }).from(poppyOperations).where(and(
    eq(poppyOperations.userId, userId),
    eq(poppyOperations.state, "approved"),
    lte(poppyOperations.leaseUntil, new Date(now)),
  ));
  for (const { id } of lapsing) await applyQuietly(deps, id as OperationRowId, { kind: "lapsed" });
  for (const { id } of stale) await applyQuietly(deps, id as OperationRowId, { kind: "outcome_lost", reason: "stale_lease" });
}

export async function readOperationForUser(deps: PoppyDeps, userId: string, id: string): Promise<OperationRow | null> {
  const row = await readRow(deps.db, id);
  return row && row.userId === userId ? row : null;
}

export type OperationListFilter = { limit?: number; addedCompanyId?: string; states?: readonly OperationState[] };

export const OPERATION_LIST_LIMIT = 50;

export async function listOperations(deps: PoppyDeps, userId: string, filter: OperationListFilter = {}): Promise<OperationRow[]> {
  const rows = await deps.db.select().from(poppyOperations).where(and(
    eq(poppyOperations.userId, userId),
    filter.addedCompanyId === undefined ? undefined : eq(poppyOperations.addedCompanyId, filter.addedCompanyId),
    filter.states === undefined ? undefined : inArray(poppyOperations.state, [...filter.states]),
  )).orderBy(desc(poppyOperations.updatedAt), desc(poppyOperations.id)).limit(filter.limit ?? OPERATION_LIST_LIMIT);
  return rows.map(asRow);
}

export async function headOf(deps: PoppyDeps, row: OperationRow): Promise<OperationRow> {
  let head = row;
  for (;;) {
    const [next] = await deps.db.select().from(poppyOperations).where(eq(poppyOperations.supersedesId, head.id)).limit(1);
    if (!next) return head;
    head = asRow(next);
  }
}

export function isLapsed(row: Pick<OperationRow, "expiresAt">, now: number): boolean {
  return row.expiresAt.getTime() - EXPIRY_MARGIN_MS <= now;
}

export async function readApprovalAct(deps: PoppyDeps, id: string): Promise<{ userId: string; open: boolean; prompt: PoppyWakePrompt } | undefined> {
  const [found] = await deps.db
    .select({ operation: poppyOperations, name: poppyCompanies.name, domain: poppyCompanies.domain })
    .from(poppyOperations)
    .innerJoin(poppyAddedCompanies, eq(poppyOperations.addedCompanyId, poppyAddedCompanies.id))
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(eq(poppyOperations.id, id))
    .limit(1);
  if (!found) return undefined;
  const head = await headOf(deps, asRow(found.operation));
  const waiting = head.state === "awaiting_approval" && !isLapsed(head, deps.now());
  return {
    userId: head.userId,
    open: waiting || head.state === "approved",
    prompt: {
      displayName: `Approve at ${displayName(found.name) ?? found.domain}`,
      instructions: "Open this page while signed in to approve or decline.",
    },
  };
}

export async function pendingApprovals(deps: PoppyDeps, userId: string): Promise<Array<{ id: OperationRowId; domain: string }>> {
  await sweepOperations(deps, userId);
  const rows = await deps.db
    .select({ id: poppyOperations.id, domain: poppyCompanies.domain })
    .from(poppyOperations)
    .innerJoin(poppyAddedCompanies, eq(poppyOperations.addedCompanyId, poppyAddedCompanies.id))
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(and(eq(poppyOperations.userId, userId), eq(poppyOperations.state, "awaiting_approval")))
    .orderBy(desc(poppyOperations.createdAt));
  return rows.map((row) => ({ id: row.id as OperationRowId, domain: row.domain }));
}

async function moveApprovalWaits(db: Executor, from: string, to: string): Promise<void> {
  await db.update(poppyWaits).set({ rowId: to }).where(and(eq(poppyWaits.act, "approval"), eq(poppyWaits.rowId, from)));
}

export async function replaceApprovedOperation(
  deps: PoppyDeps,
  row: OperationRow,
  outcome: SettledOutcome,
  challenge: OperationChallenge,
): Promise<OperationRow> {
  const now = new Date(deps.now());
  return deps.db.transaction(async (tx) => {
    const replaced = await applyEventWith(tx, now, row.id, { kind: "company_replaced", outcome });
    const next = await insertChallengeRow(tx, {
      userId: row.userId,
      addedCompanyId: row.addedCompanyId,
      accountId: row.accountId,
      sessionId: row.sessionId ?? "",
      request: openStoredRequest(row),
      challenge,
      callKey: row.callKey,
    }, row.id);
    await moveApprovalWaits(tx, row.id, next.id);
    return replaced;
  });
}

export type OperationActCode =
  | "not_found" | "operation_not_waiting" | "operation_expired" | "sign_in_required" | "company_unavailable"
  | "operations_not_offered" | "operation_corrupt";

export class OperationActError extends Error {
  constructor(readonly statusCode: 404 | 409 | 500, readonly code: OperationActCode, readonly view: ApprovalPageView | null) {
    super(code);
  }
}

async function conflict(deps: PoppyDeps, id: string, code: OperationActCode): Promise<OperationActError> {
  const row = await readRow(deps.db, id);
  return new OperationActError(409, code, row ? await buildApprovalPageView(deps, row) : null);
}

async function waitingRow(deps: PoppyDeps, userId: LoginSessionUserId, id: string): Promise<OperationRow> {
  await sweepOperations(deps, userId);
  const row = await readOperationForUser(deps, userId, id);
  if (!row) throw new OperationActError(404, "not_found", null);
  if (row.state === "awaiting_approval") return row;
  throw await conflict(deps, id, row.state === "expired" && row.lastEvent === "lapsed" ? "operation_expired" : "operation_not_waiting");
}

async function settledResult(deps: PoppyDeps, row: OperationRow): Promise<ApprovalResult> {
  const head = await headOf(deps, row);
  return { view: await buildApprovalPageView(deps, row), settled: head.id === row.id || head.state !== "awaiting_approval" };
}

async function applyOrConflict(deps: PoppyDeps, id: OperationRowId, event: OperationEvent): Promise<OperationRow> {
  try {
    return await applyOperationEvent(deps, id, event);
  }
  catch (error) {
    if (error instanceof OperationConflictError) throw await conflict(deps, id, "operation_not_waiting");
    throw error;
  }
}

export async function approveOperation(deps: PoppyDeps, userId: LoginSessionUserId, id: string): Promise<ApprovalResult> {
  const row = await waitingRow(deps, userId, id);
  if (isLapsed(row, deps.now())) {
    await applyQuietly(deps, row.id, { kind: "lapsed" });
    throw await conflict(deps, row.id, "operation_expired");
  }
  if (row.accountId !== null) {
    const access = await accessFor(deps, row.accountId);
    if ("signedOut" in access) throw await conflict(deps, row.id, "sign_in_required");
    if ("error" in access) throw await conflict(deps, row.id, "company_unavailable");
  }
  const sending = await operationSession(deps, row);
  if (!sending || !offersOperations(sending.session.poppyExtensions)) throw await conflict(deps, row.id, "operations_not_offered");
  if (requestDigest(openStoredRequest(row)) !== row.requestDigest) throw new OperationActError(500, "operation_corrupt", null);
  const approval: ApprovalHeader = {
    operationId: row.operationId as CompanyIdString,
    revision: row.revision as CompanyIdString,
    approver: "user",
    approvedAt: Math.floor(deps.now() / 1_000),
    inputType: "tap",
    reference: newApprovalReference(),
  };
  await applyOrConflict(deps, row.id, { kind: "user_approved", userId, approval, idempotencyKey: randomUUID() });
  const sent = await sendApprovedOperation(deps, row.id);
  await wake(deps, "approval", row.id);
  return settledResult(deps, sent);
}

export async function declineOperation(deps: PoppyDeps, userId: LoginSessionUserId, id: string): Promise<ApprovalResult> {
  const row = await waitingRow(deps, userId, id);
  const declined = await applyOrConflict(deps, row.id, { kind: "user_declined", userId });
  await wake(deps, "approval", row.id);
  return { view: await buildApprovalPageView(deps, declined), settled: true };
}
