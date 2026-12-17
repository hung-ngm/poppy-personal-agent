import { and, eq } from "drizzle-orm";
import { poppyAddedCompanies, poppyCompanies, poppyOperations, poppySessions } from "../../db/schema/poppy";
import type { PoppyDeps } from "./deps";
import { serializeApprovalHeader } from "./approval-header";
import type { ApprovalHeader, ApprovalReference, CompanyIdString } from "./approval-header";
import { companyRequest, retryAfterMs } from "./engine";
import type { CompanyAnswer } from "./engine";
import { parseApprovalDeclined, parseApprovalRequired } from "./operation-challenge";
import type { OperationChallenge } from "./operation-challenge";
import { OperationConflictError } from "./operation-states";
import type { OperationEvent, SettledOutcome, UnknownReason } from "./operation-states";
import {
  applyOperationEvent, EXPIRY_MARGIN_MS, offersOperations, openStoredRequest, readOperationRow, replaceApprovedOperation,
} from "./operations";
import type { OperationRow, OperationRowId } from "./operations";
import { ensureSession } from "./sessions";
import type { SessionScope } from "./sessions";
import { implementedFor } from "./versions";

export const ATTEMPT_TIMEOUT_MS = 30_000;
export const MAX_ATTEMPTS = 3;
export const SEND_WINDOW_MS = 120_000;
export const LEASE_MARGIN_MS = 5_000;
export const FIRST_RETRY_MS = 1_000;

export type AttemptResponse =
  | { kind: "response"; status: number; retryAfterMs: number | null; body: Uint8Array }
  | { kind: "not_sent" }
  | { kind: "no_response" };

export type UnclearAttempt =
  | { kind: "not_sent" }
  | { kind: "no_response" }
  | { kind: "status"; status: number; retryAfterMs: number | null; error: string | null };

export type AttemptBudget = { attemptsMade: number; maxAttempts: number; msLeft: number };

export type Classified =
  | { kind: "performed"; outcome: SettledOutcome }
  | { kind: "declined"; outcome: SettledOutcome }
  | { kind: "replaced"; outcome: SettledOutcome; challenge: OperationChallenge }
  | { kind: "unknown_now"; reason: UnknownReason }
  | { kind: "unclear"; attempt: UnclearAttempt };

const STATUSES_WORTH_A_RETRY = new Set([408, 425, 429, 500, 502, 503, 504]);

export function decideAfterUnclearAttempt(attempt: UnclearAttempt, budget: AttemptBudget): { retryInMs: number } | "unknown" {
  if (budget.attemptsMade >= budget.maxAttempts) return "unknown";
  if (attempt.kind === "status" && !STATUSES_WORTH_A_RETRY.has(attempt.status)) return "unknown";
  const backoffMs = attempt.kind === "no_response" ? 0 : FIRST_RETRY_MS * 2 ** (budget.attemptsMade - 1);
  const retryInMs = Math.max(backoffMs, attempt.kind === "status" ? attempt.retryAfterMs ?? 0 : 0);
  return retryInMs <= budget.msLeft ? { retryInMs } : "unknown";
}

function rowApproval(row: OperationRow): ApprovalHeader {
  if (row.approver !== "user" || row.approvedAt === null || row.reference === null) throw new Error("an approved Operation needs its Approval");
  return {
    operationId: row.operationId as CompanyIdString,
    revision: row.revision as CompanyIdString,
    approver: "user",
    approvedAt: Math.floor(row.approvedAt.getTime() / 1_000),
    inputType: "tap",
    reference: row.reference as ApprovalReference,
  };
}

export function responseOf(deps: PoppyDeps, answer: CompanyAnswer): AttemptResponse {
  switch (answer.type) {
    case "answered":
      return {
        kind: "response",
        status: answer.status,
        retryAfterMs: retryAfterMs(answer.headers.get("retry-after"), deps.now()) ?? null,
        body: new Uint8Array(Buffer.from(answer.body, "utf8")),
      };
    case "redirect":
      return { kind: "response", status: answer.status, retryAfterMs: null, body: new Uint8Array(0) };
    case "maybe_sent":
      return { kind: "no_response" };
    case "stopped":
      return answer.code === "too_large" ? { kind: "no_response" } : { kind: "not_sent" };
    default:
      return { kind: "not_sent" };
  }
}

async function sendingContext(deps: PoppyDeps, row: OperationRow) {
  const [found] = await deps.db
    .select({ added: poppyAddedCompanies, company: poppyCompanies, eveSessionId: poppySessions.eveSessionId })
    .from(poppyAddedCompanies)
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .innerJoin(poppySessions, eq(poppySessions.id, row.sessionId ?? ""))
    .where(and(eq(poppyAddedCompanies.id, row.addedCompanyId), eq(poppyAddedCompanies.userId, row.userId)))
    .limit(1);
  return found ?? null;
}

export async function operationSession(deps: PoppyDeps, row: OperationRow) {
  const context = await sendingContext(deps, row);
  if (!context || context.added.status !== "added" || context.added.companyUserId === null) return null;
  const version = implementedFor(context.company.metadata?.documentVersion ?? "");
  if (version === undefined) return null;
  const scope: SessionScope = { userId: row.userId, addedCompanyId: row.addedCompanyId, eveSessionId: context.eveSessionId, accountId: row.accountId };
  const session = await ensureSession(deps, scope, version);
  return { ...context, companyUserId: context.added.companyUserId, scope, session };
}

export async function sendStoredAttempt(deps: PoppyDeps, row: OperationRow): Promise<AttemptResponse> {
  const sending = await operationSession(deps, row);
  if (!sending || !offersOperations(sending.session.poppyExtensions) || row.idempotencyKey === null) return { kind: "not_sent" };
  const stored = openStoredRequest(row);
  const answer = await companyRequest(deps, {
    step: "operation_send",
    method: stored.method as Parameters<typeof companyRequest>[1]["method"],
    url: stored.companyUrl,
    headers: { ...Object.fromEntries(stored.headers), "idempotency-key": row.idempotencyKey },
    ...(stored.body === null ? {} : { body: stored.body }),
    resend: "never",
    timeoutMs: ATTEMPT_TIMEOUT_MS,
    approval: serializeApprovalHeader(rowApproval(row)),
    extensions: sending.session.poppyExtensions,
    ...(row.accountId === null ? {} : { auth: { kind: "account" as const, accountId: row.accountId } }),
    target: { scope: sending.scope, company: sending.company, companyUserId: sending.companyUserId, apiOperation: stored.apiOperation },
    company: sending.company.domain,
    userId: row.userId,
  });
  return responseOf(deps, answer);
}

function parsedBody(body: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(body).toString("utf8"));
  }
  catch {
    return null;
  }
}

function errorCode(body: unknown): string | null {
  return typeof body === "object" && body !== null && typeof (body as { error?: unknown }).error === "string"
    ? (body as { error: string }).error
    : null;
}

export function classifyApprovedResponse(response: AttemptResponse, row: OperationRow, attemptNo: number): Classified {
  if (response.kind !== "response") return { kind: "unclear", attempt: { kind: response.kind } };
  const outcome: SettledOutcome = { status: response.status, body: response.body };
  if (response.status >= 200 && response.status < 300 && response.status !== 202) return { kind: "performed", outcome };
  const body = parsedBody(response.body);
  if (response.status === 403) {
    const declined = parseApprovalDeclined(response.status, body);
    if (declined) {
      return declined.operationId === row.operationId && declined.revision === row.revision
        ? { kind: "declined", outcome }
        : { kind: "unknown_now", reason: "unclear_status" };
    }
    const challenge = parseApprovalRequired(response.status, body);
    if (typeof challenge === "object") {
      if (challenge.operationId === row.operationId && challenge.revision === row.revision) return { kind: "unknown_now", reason: "named_revision_returned" };
      if (attemptNo > 1) return { kind: "unknown_now", reason: "retry_got_new_revision" };
      if (challenge.operationId === row.operationId) return { kind: "replaced", outcome, challenge };
      return { kind: "unknown_now", reason: "unclear_status" };
    }
  }
  return { kind: "unclear", attempt: { kind: "status", status: response.status, retryAfterMs: response.retryAfterMs, error: errorCode(body) } };
}

function windowEndsAt(row: OperationRow): number {
  const approvedAt = row.approvedAt?.getTime() ?? 0;
  return Math.min(approvedAt + SEND_WINDOW_MS, row.expiresAt.getTime() - EXPIRY_MARGIN_MS);
}

function unknownReason(attempt: UnclearAttempt, budget: AttemptBudget): UnknownReason {
  if (budget.attemptsMade >= budget.maxAttempts) return "attempts_spent";
  if (budget.msLeft <= 0) return "window_ended";
  return attempt.kind === "no_response" ? "no_response" : "unclear_status";
}

async function claimAttempt(deps: PoppyDeps, row: OperationRow): Promise<OperationRow | null> {
  const now = deps.now();
  const [claimed] = await deps.db
    .update(poppyOperations)
    .set({ attempts: row.attempts + 1, lastAttemptAt: new Date(now), leaseUntil: new Date(now + ATTEMPT_TIMEOUT_MS + LEASE_MARGIN_MS) })
    .where(and(eq(poppyOperations.id, row.id), eq(poppyOperations.state, "approved"), eq(poppyOperations.attempts, row.attempts)))
    .returning();
  return (claimed as OperationRow | undefined) ?? null;
}

async function extendLease(deps: PoppyDeps, row: OperationRow, sleepMs: number): Promise<void> {
  await deps.db
    .update(poppyOperations)
    .set({ leaseUntil: new Date(deps.now() + sleepMs + ATTEMPT_TIMEOUT_MS + LEASE_MARGIN_MS) })
    .where(and(eq(poppyOperations.id, row.id), eq(poppyOperations.state, "approved"), eq(poppyOperations.attempts, row.attempts)));
}

async function settle(deps: PoppyDeps, id: OperationRowId, event: OperationEvent): Promise<OperationRow> {
  try {
    return await applyOperationEvent(deps, id, event);
  }
  catch (error) {
    if (!(error instanceof OperationConflictError)) throw error;
    return (await readOperationRow(deps, id))!;
  }
}

export async function sendApprovedOperation(deps: PoppyDeps, id: OperationRowId): Promise<OperationRow> {
  for (;;) {
    const row = await readOperationRow(deps, id);
    if (!row) throw new Error("the Operation to send is missing");
    if (row.state !== "approved") return row;
    const claimed = await claimAttempt(deps, row);
    if (!claimed) return (await readOperationRow(deps, id))!;
    const classified = classifyApprovedResponse(await sendStoredAttempt(deps, claimed), claimed, claimed.attempts);
    switch (classified.kind) {
      case "performed":
        return settle(deps, id, { kind: "company_performed", outcome: classified.outcome });
      case "declined":
        return settle(deps, id, { kind: "company_declined", outcome: classified.outcome });
      case "replaced":
        return replaceApprovedOperation(deps, claimed, classified.outcome, classified.challenge);
      case "unknown_now":
        return settle(deps, id, { kind: "outcome_lost", reason: classified.reason });
      case "unclear": {
        const budget: AttemptBudget = { attemptsMade: claimed.attempts, maxAttempts: MAX_ATTEMPTS, msLeft: windowEndsAt(claimed) - deps.now() };
        const decision = decideAfterUnclearAttempt(classified.attempt, budget);
        if (decision === "unknown") return settle(deps, id, { kind: "outcome_lost", reason: unknownReason(classified.attempt, budget) });
        await extendLease(deps, claimed, decision.retryInMs);
        await deps.sleep(decision.retryInMs);
      }
    }
  }
}
