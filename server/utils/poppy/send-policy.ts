import type { HttpMethod } from "./fetch";

export type SendOutcome =
  | { kind: "not_sent" }
  | { kind: "no_answer" }
  | { kind: "answered"; status: number; retryAfterMs: number | null };

export type SendDecision =
  | { next: "return" }
  | { next: "resend"; delayMs: number }
  | { next: "unknown_outcome" };

export const SAFE_METHODS: ReadonlySet<HttpMethod> = new Set(["GET", "HEAD", "OPTIONS"]);
export const MAX_ATTEMPTS = 3;
export const MAX_TOTAL_DELAY_MS = 10_000;
export const RATE_LIMIT_DEFAULT_MS = 1_000;
export const GATEWAY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);
export const BACKOFF_BASE_MS = 500;

function backoffMs(attempt: number): number {
  const base = BACKOFF_BASE_MS * 2 ** (attempt - 1);
  return base + Math.floor(Math.random() * base);
}

export function decideAfterSend(method: HttpMethod, outcome: SendOutcome, attempt: number, delaySoFarMs: number): SendDecision {
  const write = !SAFE_METHODS.has(method);
  const gateway = outcome.kind === "answered" && GATEWAY_STATUSES.has(outcome.status);
  if (write && (outcome.kind === "no_answer" || gateway)) return { next: "unknown_outcome" };
  const rateLimited = outcome.kind === "answered" && outcome.status === 429;
  const delayMs = rateLimited ? outcome.retryAfterMs ?? RATE_LIMIT_DEFAULT_MS : outcome.kind !== "answered" || gateway ? backoffMs(attempt) : null;
  if (delayMs === null || attempt >= MAX_ATTEMPTS || delaySoFarMs + delayMs > MAX_TOTAL_DELAY_MS) return { next: "return" };
  return { next: "resend", delayMs };
}
