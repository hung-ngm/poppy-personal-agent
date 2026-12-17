import type { CompanyRow } from "../../db/schema/poppy";
import { isAllowedDomain, isBlockedDomain } from "./config";
import type { PoppyDeps } from "./deps";
import type { HttpMethod, SafeAnswer } from "./fetch";
import type { SessionScope } from "./sessions";
import { writeWireRow } from "./wire-log";

export type WireStep =
  | "poppy_json" | "supported_version" | "protected_resource" | "authorization_server"
  | "conversation_start" | "conversation_message" | "conversation_events" | "conversation_close";

export type CompanyUrl = {
  base: string;
  path?: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
};

export type SessionTarget = {
  scope: SessionScope;
  company: CompanyRow;
  companyUserId: string;
};

export type CompanyRequest = {
  step: WireStep;
  method: HttpMethod;
  url: CompanyUrl;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  holdSeconds?: number;
  resend: "safe" | "never";
  timeoutMs?: number;
  maxBytes?: number;
  company: string;
  userId: string | null;
  target?: SessionTarget;
  approval?: string;
  extensions?: string;
};

export type StoppedCode = "invalid_session" | "session_ended" | "version_unsupported" | "rate_limited" | "too_large" | "extensions_changed";

export type CompanyAnswer =
  | { type: "answered"; status: number; headers: Headers; body: string }
  | { type: "redirect"; status: number; location: string }
  | { type: "refused"; reason: string }
  | { type: "never_sent" }
  | { type: "maybe_sent" }
  | { type: "stopped"; code: StoppedCode };

export const DISCOVERY_STEPS: ReadonlySet<WireStep> = new Set(["poppy_json", "supported_version", "protected_resource", "authorization_server"]);
export const DISCOVERY_CAPS = { timeoutMs: 5_000, maxBytes: 100_000 } as const;
export const PROTOCOL_CAPS = { timeoutMs: 10_000, maxBytes: 1_000_000 } as const;
export const MAX_RESENDS = 2;
export const LONGEST_RETRY_AFTER_WAIT_MS = 5_000;
export const RETRY_AFTER_DEFAULT_MS = 1_000;

const BACKOFF_BASE_MS = [500, 1_000] as const;
const PATH_PARAM_VALUE = /^[A-Za-z0-9_-]{1,256}$/;
const PATH_PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;
const HEADERS_THE_ENGINE_OWNS = /^(?:authorization|dpop|cookie|poppy-.*)$/i;

export const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_token", "insufficient_scope", "invalid_session", "session_ended", "version_unsupported", "extension_required",
  "conversation_not_found", "conversation_closed", "direct_conversation_open", "request_id_conflict", "invalid_cursor",
  "cursor_expired", "invalid_request", "version_mismatch",
]);

type RenderedUrl = { url: URL; pathTemplate: string };

function renderUrl(url: CompanyUrl): RenderedUrl | undefined {
  let base: URL;
  try {
    base = new URL(url.base);
  }
  catch {
    return undefined;
  }
  const basePath = url.path === undefined ? base.pathname : base.pathname.replace(/\/+$/, "");
  const template = url.path ?? "";
  let unfilled = false;
  const filled = template.replace(PATH_PLACEHOLDER, (_placeholder, name: string) => {
    const value = url.params?.[name];
    if (value === undefined || !PATH_PARAM_VALUE.test(value)) unfilled = true;
    return value ?? "";
  });
  if (unfilled || /[{}?#]/.test(filled)) return undefined;
  const rendered = new URL(base);
  rendered.pathname = basePath + filled;
  for (const [name, value] of Object.entries(url.query ?? {})) rendered.searchParams.set(name, value);
  return { url: rendered, pathTemplate: basePath + template };
}

function capsFor(request: CompanyRequest) {
  const caps = DISCOVERY_STEPS.has(request.step) ? DISCOVERY_CAPS : PROTOCOL_CAPS;
  const holdMs = DISCOVERY_STEPS.has(request.step) ? 0 : Math.max(0, request.holdSeconds ?? 0) * 1_000;
  return {
    timeoutMs: request.timeoutMs ?? caps.timeoutMs + holdMs,
    maxBytes: request.maxBytes ?? caps.maxBytes,
  };
}

export function retryAfterMs(value: string | null, nowMs: number): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - nowMs);
}

export function companyErrorCode(body: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  }
  catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || !("error" in parsed) || typeof parsed.error !== "string") return null;
  return KNOWN_ERROR_CODES.has(parsed.error) ? parsed.error : "unrecognized";
}

function backoffMs(resends: number): number {
  const base = BACKOFF_BASE_MS[Math.min(resends, BACKOFF_BASE_MS.length - 1)]!;
  return base + Math.floor(Math.random() * base);
}

function wireOutcome(answer: SafeAnswer) {
  switch (answer.type) {
    case "answered":
      return { outcome: "answered" as const, status: answer.status, errorCode: answer.status >= 400 ? companyErrorCode(answer.body) : null };
    case "too_large":
      return { outcome: "answered" as const, status: answer.status, errorCode: "too_large" };
    case "refused":
      return { outcome: "refused" as const, status: null, errorCode: answer.reason };
    case "never_sent":
      return { outcome: "never_sent" as const, status: null, errorCode: answer.reason };
    case "maybe_sent":
      return { outcome: "maybe_sent" as const, status: null, errorCode: answer.reason };
  }
}

function hostGate(deps: PoppyDeps, company: string, url: URL): "blocked" | "not_allowed" | null {
  if (isBlockedDomain(url.hostname) || isBlockedDomain(company)) return "blocked";
  if (!isAllowedDomain(deps.config, company) || !isAllowedDomain(deps.config, url.host)) return "not_allowed";
  return null;
}

export async function companyRequest(deps: PoppyDeps, request: CompanyRequest): Promise<CompanyAnswer> {
  if (request.target) return { type: "refused", reason: "session_destination_unsupported" };
  if (request.approval !== undefined || request.extensions !== undefined) {
    throw new TypeError("a request without a Session carries no Poppy-* header");
  }
  const owned = Object.keys(request.headers ?? {}).find((name) => HEADERS_THE_ENGINE_OWNS.test(name));
  if (owned) throw new TypeError(`the engine sets the ${owned} header itself`);

  const rendered = renderUrl(request.url);
  if (!rendered) return { type: "refused", reason: "invalid_url" };
  const caps = capsFor(request);
  const row = {
    userId: request.userId,
    company: request.company,
    sessionId: null,
    step: request.step,
    method: request.method,
    origin: rendered.url.origin,
    path: rendered.pathTemplate,
  };

  let resends = 0;
  for (let attempt = 1; ; attempt++) {
    const gate = hostGate(deps, request.company, rendered.url);
    if (gate) {
      await writeWireRow(deps, { ...row, outcome: "refused", status: null, errorCode: gate, attempt, durationMs: 0 });
      return { type: "refused", reason: gate };
    }

    const started = deps.now();
    const answer = await deps.fetch({
      method: request.method,
      url: new URL(rendered.url),
      headers: { ...request.headers },
      body: request.body,
      timeoutMs: caps.timeoutMs,
      maxBytes: caps.maxBytes,
    });
    const durationMs = Math.max(0, Math.round(deps.now() - started));
    await writeWireRow(deps, { ...row, ...wireOutcome(answer), attempt, durationMs });

    const mayResend = request.resend === "safe" && resends < MAX_RESENDS;
    const resendAfter = async (ms: number) => {
      await deps.sleep(ms);
      resends++;
    };

    if (answer.type === "refused") return { type: "refused", reason: answer.reason };
    if (answer.type === "too_large") return { type: "stopped", code: "too_large" };
    if (answer.type === "never_sent" || answer.type === "maybe_sent") {
      if (!mayResend) return { type: answer.type };
      await resendAfter(backoffMs(resends));
      continue;
    }

    const { status, headers } = answer;
    const location = headers.get("location");
    if (status >= 300 && status < 400 && location !== null) return { type: "redirect", status, location };

    const retryAfter = retryAfterMs(headers.get("retry-after"), deps.now());
    if (status === 429 || (status === 503 && retryAfter !== undefined)) {
      if (request.resend === "never") return answer;
      const waitMs = retryAfter ?? RETRY_AFTER_DEFAULT_MS;
      if (!mayResend || waitMs > LONGEST_RETRY_AFTER_WAIT_MS) return { type: "stopped", code: "rate_limited" };
      await resendAfter(waitMs);
      continue;
    }
    if (status >= 500 && mayResend) {
      await resendAfter(backoffMs(resends));
      continue;
    }
    return answer;
  }
}
