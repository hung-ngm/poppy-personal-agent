import type { ToolContext } from "eve/tools";
import { CONNECT_USER_ISSUER } from "../../shared/connect.js";
import type {
  CompanyText,
  PoppyCallScope,
  PoppyCommitRequest,
  PoppyMessageData,
  PoppyMessageRequest,
  PoppyMessageStep,
  PoppyReadRequest,
  PoppyToolResult,
} from "../../shared/types/poppy.js";
import { appOrigin, internalHeaders } from "./internal-api.js";

export const INTERNAL_TIMEOUT_MS = 45_000;
export const WAIT_LIMIT_MS = 10 * 60 * 1000;
export const MAX_READS = 40;
export const RESULT_TEXT_LIMIT = 8_000;

const POPPY_NOT_CONFIGURED = "poppy_not_configured";

export function poppyCallScope(ctx: Pick<ToolContext, "session" | "callId">): PoppyCallScope | undefined {
  const auth = ctx.session.auth.current;
  if (auth?.principalType !== "user" || auth.authenticator !== CONNECT_USER_ISSUER) return undefined;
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

  for (;;) {
    if (step.result.status === "ok") {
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
  return { ...result, data: { ...result.data, stoppedBecause, closed }, companyText };
}
