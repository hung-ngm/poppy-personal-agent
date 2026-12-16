import { and, eq } from "drizzle-orm";
import { poppyOperations } from "../../db/schema/poppy";
import type { PoppyDeps } from "./deps";
import { companyRequest } from "./engine";
import type { JsonObject } from "./operation-challenge";
import { parseApprovalDeclined } from "./operation-challenge";
import { ATTEMPT_TIMEOUT_MS, operationSession, responseOf, sendStoredAttempt } from "./operation-send";
import type { AttemptResponse } from "./operation-send";
import { OperationConflictError } from "./operation-states";
import type { OperationEvent } from "./operation-states";
import { applyOperationEvent, isLapsed, openStoredRequest, openTerms, readOperationRow } from "./operations";
import type { OperationRow, OperationRowId } from "./operations";

export type StatusLookupAnswer = "performed" | "not_performed" | "no_answer";
export type LookupGet = (url: string) => Promise<AttemptResponse>;
export type StatusLookup = (input: { row: OperationRow; terms: JsonObject; get: LookupGet }) => Promise<StatusLookupAnswer>;

export const NOT_PERFORMED_GRACE_MS = 60_000;

const MOCK_COMPANY_DOMAIN = "mock.test";
const LOOPBACK_DOMAIN = /^(?:localhost|127\.0\.0\.1):\d{1,5}$/;

const mockExchangeLookup: StatusLookup = async ({ row, terms, get }) => {
  if (typeof terms.order_id !== "string") return "no_answer";
  const stored = openStoredRequest(row);
  const server = stored.apiOperation.serverUrl.replace(/\/+$/, "");
  const response = await get(`${server}/orders/${encodeURIComponent(terms.order_id)}/exchanges/${encodeURIComponent(row.operationId)}`);
  if (response.kind !== "response" || response.status !== 200) return "no_answer";
  try {
    const body = JSON.parse(Buffer.from(response.body).toString("utf8")) as { operation_id?: unknown; status?: unknown };
    if (body.operation_id !== row.operationId) return "no_answer";
    return body.status === "performed" || body.status === "not_performed" ? body.status : "no_answer";
  }
  catch {
    return "no_answer";
  }
};

export function statusLookupFor(companyDomain: string): StatusLookup | null {
  return companyDomain === MOCK_COMPANY_DOMAIN || LOOPBACK_DOMAIN.test(companyDomain) ? mockExchangeLookup : null;
}

async function settle(deps: PoppyDeps, id: OperationRowId, event: OperationEvent): Promise<void> {
  try {
    await applyOperationEvent(deps, id, event);
  }
  catch (error) {
    if (!(error instanceof OperationConflictError)) throw error;
  }
}

async function claimResend(deps: PoppyDeps, row: OperationRow): Promise<OperationRow | null> {
  const [claimed] = await deps.db
    .update(poppyOperations)
    .set({ attempts: row.attempts + 1, lastAttemptAt: new Date(deps.now()) })
    .where(and(eq(poppyOperations.id, row.id), eq(poppyOperations.state, "unknown"), eq(poppyOperations.attempts, row.attempts)))
    .returning();
  return (claimed as OperationRow | undefined) ?? null;
}

async function resend(deps: PoppyDeps, row: OperationRow): Promise<"settled" | "unknown" | "busy"> {
  const claimed = await claimResend(deps, row);
  if (!claimed) return "busy";
  const response = await sendStoredAttempt(deps, claimed);
  if (response.kind !== "response") return "unknown";
  const outcome = { status: response.status, body: response.body };
  if (response.status >= 200 && response.status < 300 && response.status !== 202) {
    await settle(deps, row.id, { kind: "resend_performed", outcome });
    return "settled";
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(response.body).toString("utf8"));
  }
  catch {
    return "unknown";
  }
  const declined = parseApprovalDeclined(response.status, body);
  if (declined && declined.operationId === row.operationId && declined.revision === row.revision) {
    await settle(deps, row.id, { kind: "resend_declined", outcome });
    return "settled";
  }
  return "unknown";
}

function lookupGet(deps: PoppyDeps, row: OperationRow): LookupGet {
  return async (url) => {
    const sending = await operationSession(deps, row);
    if (!sending) return { kind: "not_sent" };
    const target = new URL(url);
    const server = new URL(openStoredRequest(row).apiOperation.serverUrl);
    const basePath = server.pathname.replace(/\/+$/, "");
    if (target.origin !== server.origin || !target.pathname.startsWith(`${basePath}/`) || target.search !== "") return { kind: "not_sent" };
    const answer = await companyRequest(deps, {
      step: "operation_lookup",
      method: "GET",
      url: { base: url },
      headers: { accept: "application/json" },
      resend: "safe",
      timeoutMs: ATTEMPT_TIMEOUT_MS,
      ...(row.accountId === null ? {} : { auth: { kind: "account" as const, accountId: row.accountId } }),
      target: {
        scope: sending.scope,
        company: sending.company,
        companyUserId: sending.companyUserId,
        apiOperation: { serverUrl: server.href, pathTemplate: target.pathname.slice(basePath.length) },
      },
      company: sending.company.domain,
      userId: row.userId,
    });
    return responseOf(deps, answer);
  };
}

export async function resolveUnknown(
  deps: PoppyDeps,
  id: OperationRowId,
  lookupFor: (companyDomain: string) => StatusLookup | null = statusLookupFor,
): Promise<OperationRow> {
  const row = await readOperationRow(deps, id);
  if (!row) throw new Error("the Operation to resolve is missing");
  if (row.state !== "unknown") return row;
  if (!isLapsed(row, deps.now())) {
    const resent = await resend(deps, row);
    if (resent !== "unknown") return (await readOperationRow(deps, id))!;
  }
  const sending = await operationSession(deps, row);
  const lookup = sending ? lookupFor(sending.company.domain) : null;
  if (lookup) {
    const current = (await readOperationRow(deps, id))!;
    const answer = await lookup({ row: current, terms: openTerms(current), get: lookupGet(deps, current) });
    if (answer === "performed") await settle(deps, id, { kind: "lookup_performed" });
    if (answer === "not_performed" && deps.now() >= current.expiresAt.getTime() + NOT_PERFORMED_GRACE_MS) {
      await settle(deps, id, { kind: "lookup_not_performed" });
    }
  }
  return (await readOperationRow(deps, id))!;
}
