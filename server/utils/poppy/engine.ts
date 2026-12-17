import { eq } from "drizzle-orm";
import { poppyCompanies } from "../../db/schema/poppy";
import type { CompanyRow, SessionRow } from "../../db/schema/poppy";
import { isAllowedDomain, isBlockedDomain } from "./config";
import type { PoppyDeps } from "./deps";
import type { HttpMethod, SafeAnswer } from "./fetch";
import { accessFor, isAccountOf, refreshAccount } from "./accounts";
import type { AccountAccess } from "./accounts";
import { challengeError, challengeScope, parseChallenges } from "./challenges";
import { randomToken } from "./ids";
import { accessTokenHash, dpopProof, rememberDpopNonce } from "./dpop";
import { delegatedKeyFor } from "./keys";
import { htuFor, signSessionJwt } from "./session-jwt";
import { endSession, ensureSession } from "./sessions";
import type { SessionScope } from "./sessions";
import { implementedFor } from "./versions";
import type { ImplementedVersion } from "./versions";
import { writeWireRow } from "./wire-log";
import type { WireRow } from "./wire-log";

export type WireStep =
  | "poppy_json" | "supported_version" | "protected_resource" | "authorization_server"
  | "conversation_start" | "conversation_message" | "conversation_events" | "conversation_close"
  | "api_document" | "api_call" | "operation_send" | "operation_lookup"
  | "oauth_par" | "oauth_token" | "oauth_revoke";

export type CompanyUrl = {
  base: string;
  path?: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
};

export type ApiOperationTarget = { serverUrl: string; pathTemplate: string };

export type SessionTarget = {
  scope: SessionScope;
  company: CompanyRow;
  companyUserId: string;
  apiOperation?: ApiOperationTarget;
};

export type AccountAuth = { kind: "account"; accountId: string };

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
  dpopKeyId?: string;
  auth?: AccountAuth;
};

export type StoppedCode = "invalid_session" | "session_ended" | "version_unsupported" | "rate_limited" | "too_large" | "extensions_changed";

export type CompanyAnswer =
  | { type: "answered"; status: number; headers: Headers; body: string }
  | { type: "redirect"; status: number; location: string }
  | { type: "refused"; reason: string }
  | { type: "never_sent" }
  | { type: "maybe_sent" }
  | { type: "stopped"; code: StoppedCode }
  | { type: "challenge"; scopes: string[] | null; accountId: string | null }
  | { type: "signed_out"; by: "user" | "company" };

export const DISCOVERY_STEPS: ReadonlySet<WireStep> = new Set(["poppy_json", "supported_version", "protected_resource", "authorization_server"]);
export const DISCOVERY_CAPS = { timeoutMs: 5_000, maxBytes: 100_000 } as const;
export const PROTOCOL_CAPS = { timeoutMs: 10_000, maxBytes: 1_000_000 } as const;
export const ACCOUNT_NOT_THE_CALLERS = "account_not_the_callers";
export const MAX_RESENDS = 2;
export const LONGEST_RETRY_AFTER_WAIT_MS = 5_000;
export const RETRY_AFTER_DEFAULT_MS = 1_000;

const BACKOFF_BASE_MS = [500, 1_000] as const;
const SEGMENT_VALUE = "(?:[A-Za-z0-9_.!~*'()-]|%(?!2[EF5]|5C)[0-9A-F]{2})+";
const PATH_PARAM_VALUE = new RegExp(`^(?=.{1,256}$)(?!\\.{1,2}$)${SEGMENT_VALUE}$`);
const PATH_PLACEHOLDER = /\{([A-Za-z0-9_.-]+)\}/g;
const ENCODED_PLACEHOLDER = /%7B[A-Za-z0-9_.-]+%7D/;
const REGEXP_SPECIAL = /[.*+?^${}()|[\]\\]/g;
const HEADERS_THE_ENGINE_OWNS = /^(?:authorization|dpop|cookie|poppy-.*)$/i;

export const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_token", "insufficient_scope", "invalid_session", "session_ended", "version_unsupported", "extension_required",
  "conversation_not_found", "conversation_closed", "direct_conversation_open", "request_id_conflict", "invalid_cursor",
  "cursor_expired", "invalid_request", "version_mismatch", "use_dpop_nonce",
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

type Rendered = NonNullable<ReturnType<typeof renderUrl>>;
type WireFields = Pick<WireRow, "outcome" | "status" | "errorCode" | "attempt" | "durationMs">;
type LiveSession = { target: SessionTarget; version: ImplementedVersion; row: SessionRow };

function hostGate(deps: PoppyDeps, company: string, url: URL): "blocked" | "not_allowed" | null {
  if (isBlockedDomain(url.hostname) || isBlockedDomain(company)) return "blocked";
  if (!isAllowedDomain(deps.config, company) || !isAllowedDomain(deps.config, url.host)) return "not_allowed";
  return null;
}

function isSessionDestination(destinations: readonly string[], url: URL): boolean {
  const requested = `${url.origin}${url.pathname}`;
  return destinations.some((destination) => {
    const listed = destination.replace(/\/+$/, "");
    return requested === listed || requested.startsWith(`${listed}/`);
  });
}

export function endpointKey(url: URL): string {
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function isUnder(url: string, endpoint: string): boolean {
  return url === endpoint || url.startsWith(`${endpoint}/`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

export function protocolEndpoints(company: CompanyRow): string[] {
  const { document } = company;
  const listed: unknown[] = [];
  for (const protocol of objects(isObject(document.agent) ? document.agent.protocols : undefined)) listed.push(protocol.endpoint);
  if (isObject(document.tasks)) listed.push(document.tasks.endpoint);
  if (isObject(document.web)) listed.push(document.web.browser_session_endpoint);
  if (isObject(document.extensions)) {
    for (const versions of Object.values(document.extensions)) for (const version of objects(versions)) listed.push(version.endpoint);
  }
  for (const [name, value] of Object.entries(company.metadata?.issuerMetadata ?? {})) if (name.endsWith("_endpoint")) listed.push(value);
  const endpoints: string[] = [];
  for (const entry of listed) {
    if (typeof entry !== "string") continue;
    try {
      endpoints.push(endpointKey(new URL(entry)));
    }
    catch {
      continue;
    }
  }
  return endpoints;
}

function describedUrl(operation: ApiOperationTarget): { origin: string; path: RegExp } | undefined {
  let described: URL;
  try {
    described = new URL(operation.serverUrl);
  }
  catch {
    return undefined;
  }
  described.pathname = described.pathname.replace(/\/+$/, "") + operation.pathTemplate;
  const literals = described.pathname.split(ENCODED_PLACEHOLDER).map((literal) => literal.replace(REGEXP_SPECIAL, "\\$&"));
  return { origin: described.origin, path: new RegExp(`^${literals.join(SEGMENT_VALUE)}$`) };
}

function isApiDestination(operation: ApiOperationTarget, company: CompanyRow, url: URL): boolean {
  const described = describedUrl(operation);
  if (described === undefined || url.origin !== described.origin || !described.path.test(url.pathname)) return false;
  return !protocolEndpoints(company).some((endpoint) => isUnder(endpointKey(url), endpoint));
}

function usesAllowedScheme(deps: PoppyDeps, url: URL): boolean {
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && deps.config.loopbackEntry !== null && url.host === deps.config.loopbackEntry;
}

async function retryAfterUntil(deps: PoppyDeps, companyId: string): Promise<number | null> {
  const [row] = await deps.db
    .select({ until: poppyCompanies.retryAfterUntil })
    .from(poppyCompanies)
    .where(eq(poppyCompanies.id, companyId))
    .limit(1);
  return row?.until?.getTime() ?? null;
}

async function holdCompanyBack(deps: PoppyDeps, companyId: string, waitMs: number): Promise<void> {
  await deps.db
    .update(poppyCompanies)
    .set({ retryAfterUntil: new Date(deps.now() + waitMs) })
    .where(eq(poppyCompanies.id, companyId));
}

async function sessionHeaders(
  deps: PoppyDeps,
  request: CompanyRequest,
  session: LiveSession,
  url: URL,
  access: AccountAccess | undefined,
): Promise<Record<string, string>> {
  const { target, row } = session;
  const key = await delegatedKeyFor(deps, { id: target.scope.addedCompanyId, userId: target.scope.userId, companyUserId: target.companyUserId });
  const jwt = signSessionJwt(key, {
    iss: deps.config.clientId,
    aud: target.company.identifier,
    sid: row.sid,
    sub: target.companyUserId,
    htm: request.method,
    htu: htuFor(url),
    iat: Math.floor(deps.now() / 1000),
    jti: randomToken(),
    ...(access === undefined ? {} : { ath: accessTokenHash(access.accessToken) }),
  });
  return {
    "Poppy-Session": jwt,
    "Poppy-Version": row.poppyVersion,
    ...(row.poppyExtensions === "" ? {} : { "Poppy-Extensions": row.poppyExtensions }),
    ...(request.approval === undefined ? {} : { "Poppy-Approval": request.approval }),
  };
}

const keepsExtensions = (request: CompanyRequest, row: SessionRow) =>
  request.extensions === undefined || request.extensions === row.poppyExtensions;

async function openSession(
  deps: PoppyDeps,
  request: CompanyRequest & { target: SessionTarget },
  url: URL,
  refuse: (reason: string) => Promise<CompanyAnswer>,
): Promise<LiveSession | CompanyAnswer> {
  const { target } = request;
  const destinations = target.company.metadata?.sessionDestinations ?? [];
  const destined = target.apiOperation === undefined
    ? isSessionDestination(destinations, url)
    : isApiDestination(target.apiOperation, target.company, url);
  if (!destined) return refuse("not_session_destination");
  if (!usesAllowedScheme(deps, url)) return refuse("not_https");
  const version = implementedFor(target.company.metadata?.documentVersion ?? "");
  if (version === undefined) return refuse("no_compatible_version");

  const until = await retryAfterUntil(deps, target.company.id);
  if (until !== null && until > deps.now()) {
    const waitMs = until - deps.now();
    if (waitMs > LONGEST_RETRY_AFTER_WAIT_MS) return { type: "stopped", code: "rate_limited" };
    await deps.sleep(waitMs);
  }

  const row = await ensureSession(deps, target.scope, version);
  if (!keepsExtensions(request, row)) return { type: "stopped", code: "extensions_changed" };
  return { target, version, row };
}

export async function companyRequest(deps: PoppyDeps, request: CompanyRequest): Promise<CompanyAnswer> {
  if (!request.target && (request.approval !== undefined || request.extensions !== undefined)) {
    throw new TypeError("a request without a Session carries no Poppy-* header");
  }
  const owned = Object.keys(request.headers ?? {}).find((name) => HEADERS_THE_ENGINE_OWNS.test(name));
  if (owned) throw new TypeError(`the engine sets the ${owned} header itself`);

  const rendered: Rendered | undefined = renderUrl(request.url);
  if (!rendered) return { type: "refused", reason: "invalid_url" };
  const caps = capsFor(request);
  let session: LiveSession | undefined;
  const log = (fields: WireFields) => writeWireRow(deps, {
    userId: request.userId,
    company: request.company,
    sessionId: session?.row.id ?? null,
    step: request.step,
    method: request.method,
    origin: rendered.url.origin,
    path: rendered.pathTemplate,
    ...fields,
  });
  const refuse = async (reason: string, attempt = 1): Promise<CompanyAnswer> => {
    await log({ outcome: "refused", status: null, errorCode: reason, attempt, durationMs: 0 });
    return { type: "refused", reason };
  };

  const firstGate = hostGate(deps, request.company, rendered.url);
  if (firstGate) return refuse(firstGate);
  let access: AccountAccess | undefined;
  if (request.auth) {
    if (!request.target) return refuse("token_without_session");
    if (!await isAccountOf(deps, request.auth.accountId, request.target.scope)) return refuse(ACCOUNT_NOT_THE_CALLERS);
    const got = await accessFor(deps, request.auth.accountId);
    if ("signedOut" in got) return { type: "signed_out", by: got.signedOut };
    if ("error" in got) return { type: "never_sent" };
    access = got;
  }
  if (request.target) {
    const target = { ...request.target, scope: { ...request.target.scope, accountId: access?.accountId ?? null } };
    const opened = await openSession(deps, { ...request, target }, rendered.url, refuse);
    if ("type" in opened) return opened;
    session = opened;
  }

  let resends = 0;
  let restarted = false;
  let nonceResent = false;
  let refreshed = false;
  for (let attempt = 1; ; attempt++) {
    const gate = hostGate(deps, request.company, rendered.url);
    if (gate) return refuse(gate, attempt);

    const proofKey = request.dpopKeyId ?? (access?.tokenType === "DPoP" ? access.dpopKeyId ?? undefined : undefined);
    const headers = {
      ...request.headers,
      ...(session ? await sessionHeaders(deps, request, session, rendered.url, access) : {}),
      ...(access === undefined ? {} : { Authorization: `${access.tokenType} ${access.accessToken}` }),
      ...(proofKey === undefined
        ? {}
        : { DPoP: await dpopProof(deps, proofKey, { method: request.method, url: rendered.url.href, accessToken: access?.accessToken }) }),
    };
    const started = deps.now();
    const answer = await deps.fetch({
      method: request.method,
      url: new URL(rendered.url),
      headers,
      body: request.body,
      timeoutMs: caps.timeoutMs,
      maxBytes: caps.maxBytes,
    });
    await log({ ...wireOutcome(answer), attempt, durationMs: Math.max(0, Math.round(deps.now() - started)) });

    const mayResend = request.resend === "safe" && resends < MAX_RESENDS;
    const resendAfter = async (ms: number) => {
      await deps.sleep(ms);
      resends++;
    };

    const nonce = answer.type === "answered" ? answer.headers.get("dpop-nonce") : null;
    if (nonce !== null && proofKey !== undefined) rememberDpopNonce(rendered.url.href, nonce);
    if (answer.type === "refused") return { type: "refused", reason: answer.reason };
    if (answer.type === "too_large") return { type: "stopped", code: "too_large" };
    if (answer.type === "never_sent" || answer.type === "maybe_sent") {
      if (!mayResend) return { type: answer.type };
      await resendAfter(backoffMs(resends));
      continue;
    }

    const { status, headers: answerHeaders } = answer;
    const location = answerHeaders.get("location");
    if (status >= 300 && status < 400 && location !== null) return { type: "redirect", status, location };

    const retryAfter = retryAfterMs(answerHeaders.get("retry-after"), deps.now());
    if (status === 429 || (status === 503 && retryAfter !== undefined)) {
      const waitMs = retryAfter ?? RETRY_AFTER_DEFAULT_MS;
      if (session) await holdCompanyBack(deps, session.target.company.id, waitMs);
      if (request.resend === "never") return answer;
      if (!mayResend || waitMs > LONGEST_RETRY_AFTER_WAIT_MS) return { type: "stopped", code: "rate_limited" };
      await resendAfter(waitMs);
      continue;
    }
    if (status >= 500 && mayResend) {
      await resendAfter(backoffMs(resends));
      continue;
    }

    if (session && (status === 401 || status === 403)) {
      const challenges = parseChallenges(answerHeaders.get("www-authenticate"));
      const error = challengeError(challenges);
      if (status === 401 && error === "use_dpop_nonce" && proofKey !== undefined && nonce !== null && !nonceResent) {
        nonceResent = true;
        continue;
      }
      if (status === 401 && error === "invalid_token" && access !== undefined && !refreshed) {
        refreshed = true;
        const renewed = await refreshAccount(deps, access.accountId, access.generation);
        if ("signedOut" in renewed) return { type: "signed_out", by: renewed.signedOut };
        if ("error" in renewed) return answer;
        access = renewed;
        continue;
      }
      if ((status === 401 && error === null) || (status === 403 && error === "insufficient_scope")) {
        return { type: "challenge", scopes: challengeScope(challenges), accountId: access?.accountId ?? null };
      }
    }
    if (session && status === 400) {
      const code = companyErrorCode(answer.body);
      if (code === "invalid_session") return { type: "stopped", code: "invalid_session" };
      if (code === "version_unsupported") {
        await endSession(deps, session.row.id, "version_unsupported");
        await deps.db.update(poppyCompanies).set({ expiresAt: new Date(deps.now()) }).where(eq(poppyCompanies.id, session.target.company.id));
        return { type: "stopped", code: "version_unsupported" };
      }
      if (code === "session_ended") {
        await endSession(deps, session.row.id, "session_ended");
        if (request.resend === "never" || restarted) return { type: "stopped", code: "session_ended" };
        restarted = true;
        const row = await ensureSession(deps, session.target.scope, session.version);
        if (!keepsExtensions(request, row)) return { type: "stopped", code: "extensions_changed" };
        session = { ...session, row };
        continue;
      }
    }
    return answer;
  }
}
