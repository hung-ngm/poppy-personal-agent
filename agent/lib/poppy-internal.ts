import type { ToolContext } from "eve/tools";
import { CONNECT_USER_ISSUER } from "../../shared/connect.js";
import type {
  CompanyText,
  PoppyAccountSummary,
  PoppyAct,
  OperationModelView,
  OperationState,
  PoppyApiCallData,
  PoppyApprovalPark,
  PoppyApiCallInput,
  PoppyApiSearchData,
  PoppyApiSearchInput,
  PoppyCallScope,
  PoppyCommitRequest,
  PoppyCompaniesData,
  PoppyMessageData,
  PoppyMessageRequest,
  PoppyMessageStep,
  PoppyProposeResponse,
  PoppyInternalAnswer,
  PoppyPark,
  PoppyReadRequest,
  PoppySignInState,
  PoppyToolResult,
  PoppyWaitState,
  PoppyWakePrompt,
} from "../../shared/types/poppy.js";
import { appOrigin, internalHeaders } from "./internal-api.js";

export const INTERNAL_TIMEOUT_MS = 45_000;
export const COMPANIES_TIMEOUT_MS = 20_000;
export const API_SEARCH_TIMEOUT_MS = 20_000;
export const API_CALL_TIMEOUT_MS = 120_000;
export const WAIT_LIMIT_MS = 10 * 60 * 1000;
export const MAX_READS = 40;
export const RESULT_TEXT_LIMIT = 8_000;

const POPPY_NOT_CONFIGURED = "poppy_not_configured";

export function poppyCallScope(ctx: Pick<ToolContext, "session" | "callId">): PoppyCallScope | undefined {
  const auth = ctx.session.auth.current;
  if (auth?.principalType !== "user" || auth.authenticator !== CONNECT_USER_ISSUER || auth.principalId.startsWith("eve:")) {
    return undefined;
  }
  return { userId: auth.principalId, eveSessionId: ctx.session.id, callId: ctx.callId };
}

export function errorStep(code: string, message: string): PoppyMessageStep {
  return { result: { status: "error", code, message }, next: "stop", pauseMs: 0 };
}

async function errorCodeOf(response: Response): Promise<string | undefined> {
  try {
    const body = await response.json() as { data?: { code?: unknown } };
    return typeof body.data?.code === "string" ? body.data.code : undefined;
  }
  catch {
    return undefined;
  }
}

async function postInternal(route: "message" | "read" | "commit", body: PoppyMessageRequest | PoppyReadRequest | PoppyCommitRequest): Promise<PoppyMessageStep> {
  const response = await fetch(`${appOrigin()}/api/internal/poppy/${route}`, {
    method: "POST",
    headers: internalHeaders(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(INTERNAL_TIMEOUT_MS),
  });
  if (response.ok) return await response.json() as PoppyMessageStep;
  const code = await errorCodeOf(response);
  if (response.status === 503 && code === POPPY_NOT_CONFIGURED) {
    return errorStep(POPPY_NOT_CONFIGURED, "Poppy is not configured on this deployment.");
  }
  if (response.status >= 400 && response.status < 500) {
    return errorStep("internal_request_rejected", "The Poppy request was not accepted.");
  }
  throw new Error(`The Poppy internal API answered ${response.status}`);
}

export type PoppyError = Extract<PoppyToolResult<never>, { status: "error" }>;

export function notLinkedResult(): PoppyError {
  return { status: "error", code: "not_linked", message: "Link your account in Settings to use Poppy." };
}

async function companiesRoute(path: string, init: RequestInit = {}, timeoutMs = COMPANIES_TIMEOUT_MS): Promise<Response> {
  return fetch(`${appOrigin()}/api/internal/poppy/${path}`, {
    ...init,
    headers: internalHeaders(),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

const UNREACHABLE_MESSAGE = "The Poppy service could not be reached.";
const CALL_UNREACHABLE_MESSAGE = "The request may or may not have reached the Company. Do not repeat it.";

async function resultOf<T>(request: () => Promise<Response>, unreachable = UNREACHABLE_MESSAGE, failed?: string): Promise<T | PoppyError> {
  let response: Response;
  try {
    response = await request();
  }
  catch {
    return { status: "error", code: "internal_unavailable", message: unreachable };
  }
  if (response.ok) return await response.json() as T;
  if (response.status === 503 && await errorCodeOf(response) === POPPY_NOT_CONFIGURED) {
    return { status: "error", code: POPPY_NOT_CONFIGURED, message: "Poppy is not configured on this deployment." };
  }
  return { status: "error", code: "internal_unavailable", message: failed ?? `The Poppy service answered ${response.status}.` };
}

const isError = (value: object): value is PoppyError => "status" in value && value.status === "error";

export async function fetchPoppyCompanies(scope: PoppyCallScope): Promise<PoppyToolResult<PoppyCompaniesData>> {
  const query = new URLSearchParams(scope).toString();
  return resultOf<PoppyToolResult<PoppyCompaniesData>>(() => companiesRoute(`companies?${query}`));
}

export async function proposePoppyCompany(scope: PoppyCallScope, domain: string): Promise<PoppyProposeResponse> {
  const response = await resultOf<PoppyProposeResponse>(() => companiesRoute("companies/propose", {
    method: "POST",
    body: JSON.stringify({ ...scope, domain }),
  }));
  return isError(response) ? { kind: "result", result: response } : response;
}

export async function searchPoppyApi(scope: PoppyCallScope, input: PoppyApiSearchInput): Promise<PoppyToolResult<PoppyApiSearchData>> {
  return resultOf<PoppyToolResult<PoppyApiSearchData>>(() => companiesRoute("api/search", {
    method: "POST",
    body: JSON.stringify({ ...scope, ...input }),
  }, API_SEARCH_TIMEOUT_MS));
}

export async function callPoppyApi(scope: PoppyCallScope, input: PoppyApiCallInput): Promise<PoppyInternalAnswer<PoppyApiCallData, PoppyPark | PoppyApprovalPark>> {
  return resultOf<PoppyInternalAnswer<PoppyApiCallData, PoppyPark | PoppyApprovalPark>>(() => companiesRoute("api/call", {
    method: "POST",
    body: JSON.stringify({ ...scope, ...input }),
  }, API_CALL_TIMEOUT_MS), CALL_UNREACHABLE_MESSAGE, CALL_UNREACHABLE_MESSAGE);
}

export async function fetchPoppyOperations(input: PoppyCallScope & {
  company?: string; state?: OperationState; limit: number;
}): Promise<PoppyToolResult<{ operations: OperationModelView[] }>> {
  const { company, state, limit, ...scope } = input;
  const query = new URLSearchParams({
    ...scope,
    limit: String(limit),
    ...(company === undefined ? {} : { company }),
    ...(state === undefined ? {} : { state }),
  }).toString();
  return resultOf<PoppyToolResult<{ operations: OperationModelView[] }>>(() => companiesRoute(`operations?${query}`));
}

export async function fetchOperationResult(input: PoppyCallScope & {
  operationRowId: string;
}): Promise<PoppyToolResult<unknown>> {
  const { operationRowId, ...scope } = input;
  const query = new URLSearchParams(scope).toString();
  return resultOf<PoppyToolResult<unknown>>(
    () => companiesRoute(`operations/${encodeURIComponent(operationRowId)}/result?${query}`),
    CALL_UNREACHABLE_MESSAGE,
    CALL_UNREACHABLE_MESSAGE,
  );
}

export type PoppySignInInput = { company: string; scopes: string[]; account?: string; userAskedAgain?: boolean };

export async function requestPoppySignIn(scope: PoppyCallScope, input: PoppySignInInput): Promise<PoppyInternalAnswer<PoppyAccountSummary>> {
  return resultOf<PoppyInternalAnswer<PoppyAccountSummary>>(() => companiesRoute("sign-ins", {
    method: "POST",
    body: JSON.stringify({ ...scope, ...input }),
  }));
}

export async function readPoppySignIn(userId: string, signInId: string): Promise<PoppySignInState | PoppyError> {
  const query = new URLSearchParams({ userId }).toString();
  return resultOf<PoppySignInState>(() => companiesRoute(`sign-ins/${encodeURIComponent(signInId)}?${query}`));
}

export async function readPoppyWait(userId: string, act: PoppyAct, id: string): Promise<PoppyWaitState | undefined> {
  const query = new URLSearchParams({ userId }).toString();
  const response = await companiesRoute(`waits/${act}/${encodeURIComponent(id)}?${query}`);
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`The Poppy wait route answered ${response.status}`);
  return await response.json() as PoppyWaitState;
}

export async function putPoppyCallbackUrl(
  input: PoppyCallScope & { act: PoppyAct; id: string; callbackUrl: string },
): Promise<PoppyWakePrompt> {
  const { act, id, ...body } = input;
  const response = await companiesRoute(`waits/${act}/${encodeURIComponent(id)}/callback-url`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`The Poppy callback route answered ${response.status}`);
  return await response.json() as PoppyWakePrompt;
}

export function postPoppyMessage(body: PoppyMessageRequest): Promise<PoppyMessageStep> {
  return postInternal("message", body);
}

export function postPoppyRead(body: PoppyReadRequest): Promise<PoppyMessageStep> {
  return postInternal("read", body);
}

export function postPoppyCommit(body: PoppyCommitRequest): Promise<PoppyMessageStep> {
  return postInternal("commit", body);
}

export type WaitIo = {
  now(): Promise<number>;
  send(readIndex: number, textBudget: number, deadline: number): Promise<PoppyMessageStep>;
  read(commitIndex: number | null, readIndex: number, textBudget: number, deadline: number): Promise<PoppyMessageStep>;
  commit(commitIndex: number | null, close: boolean): Promise<PoppyMessageStep>;
  pause(ms: number): Promise<"elapsed" | "stopped">;
  aborted(): boolean;
};

const textLength = (items: readonly CompanyText[]) => items.reduce((sum, item) => sum + item.text.length, 0);

export async function waitForReply(io: WaitIo, input: { hasText: boolean; close: boolean }): Promise<PoppyToolResult<PoppyMessageData>> {
  const deadline = (await io.now()) + WAIT_LIMIT_MS;
  const companyText: CompanyText[] = [];
  let budget = RESULT_TEXT_LIMIT;
  let readIndex = 0;
  let reads = input.hasText ? 0 : 1;
  let step = input.hasText ? await io.send(readIndex, budget, deadline) : await io.read(null, readIndex, budget, deadline);
  let interrupted = false;
  let operationNote: string | undefined;

  for (;;) {
    if (step.result.status === "ok") {
      operationNote ??= step.result.data.operationNote;
      companyText.push(...step.result.companyText);
      budget = Math.max(0, budget - textLength(step.result.companyText));
    }
    if (step.result.status !== "ok" || step.next !== "read" || reads >= MAX_READS) break;
    if (io.aborted() || (step.pauseMs > 0 && await io.pause(step.pauseMs) === "stopped")) {
      interrupted = true;
      break;
    }
    readIndex++;
    reads++;
    step = await io.read(readIndex - 1, readIndex, budget, deadline);
  }

  const committed = await io.commit(readIndex, input.close);
  const { result } = step;
  if (result.status !== "ok") return result;

  const stoppedBecause = step.next !== "read" ? result.data.stoppedBecause : interrupted ? "interrupted" : "time_limit";
  const closed = committed.result.status === "ok" ? committed.result.data.closed : result.data.closed;
  const data = { ...result.data, stoppedBecause, closed, ...(operationNote === undefined ? {} : { operationNote }) };
  return { ...result, data, companyText };
}
