import { TransportFailure } from "../../../server/utils/poppy/fetch.ts";
import type { LookupAll, Transport, TransportInit } from "../../../server/utils/poppy/fetch.ts";
import { apiDocumentResponse, createShopApi, isShopRequest, RATE_LIMIT_ONCE_S, SHOP_PATH } from "./api.ts";
import { mountAuthorizationServer, TOKEN_PREFIXES } from "./authorization-server.ts";
import type { MockAuthControl, MockAuthServer } from "./authorization-server.ts";
import { createConversations } from "./conversations.ts";
import type { MockAgentScript, MockConversation } from "./conversations.ts";
import { DEFAULT_ORIGIN, discoveryResponse, json, mockHosts, OTHER_COMPANY_HOSTS, poppyDocument } from "./discovery.ts";
import type { MockHosts, MockResponse } from "./discovery.ts";
import { serveMockCompany } from "./http.ts";
import { DEFAULT_KNOBS } from "./knobs.ts";
import type { MockKnobs } from "./knobs.ts";
import { createOperations, sha256 } from "./operations.ts";
import type { LedgerOperation } from "./operations.ts";
import { parseApprovalHeader } from "./approval-header.ts";
import type { ParsedApproval } from "./approval-header.ts";
import { createSessionVerifier } from "./session.ts";
import type { Inbound, ResolveAgent } from "./session.ts";
import type { Violation, ViolationId } from "./violations.ts";

export type { ResolveAgent } from "./session.ts";

export type MockClock = { now(): number; sleep(ms: number): Promise<void> };

export type RecordedRequest = {
  method: string;
  url: string;
  host: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  body: string | undefined;
  bodyBytes: Uint8Array | undefined;
  status: number | null;
};

export type LedgerRequest = {
  method: string;
  url: string;
  bodySha256: string | null;
  extensions: string | null;
  idempotencyKey: string | null;
  session: boolean;
  approval: ParsedApproval | null;
  status: number | null;
};

export type MockLedger = { requests: LedgerRequest[]; operations: LedgerOperation[] };

export const LEDGER_PATH = "/__mock/ledger";

export type MockCompany = {
  origin: string;
  hosts: MockHosts;
  transport: Transport;
  lookup: LookupAll;
  requests: RecordedRequest[];
  violations: Violation[];
  knobs: MockKnobs;
  agent: MockAgentScript;
  conversations: ReadonlyMap<string, MockConversation>;
  identifier(): string;
  resolveAgent: ResolveAgent;
  clock: MockClock;
  auth: MockAuthControl;
  ledger(): MockLedger;
  serve(options: { port: number }): Promise<{ origin: string; close(): Promise<void> }>;
};

export const INTERNAL_ADDRESS = "10.0.0.5";
const TEST_NET_PREFIX = "203.0.113.";
const JWT_IN_TEXT = /eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/;
const TOKEN_IN_TEXT = new RegExp(`${TOKEN_PREFIXES.access}|${TOKEN_PREFIXES.refresh}`);
const REDIRECTED_EVENTS_PATH = "/poppy/moved/events";

const realClock: MockClock = {
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

function testHosts(hosts: MockHosts): string[] {
  return [...new Set([hosts.company, hosts.www, hosts.api, hosts.cdn, hosts.auth, ...OTHER_COMPANY_HOSTS].map((host) => host.split(":")[0]!))];
}

function lowercaseHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
}

function bodyBytes(body: TransportInit["body"]): Uint8Array | undefined {
  if (body === undefined) return undefined;
  return typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body);
}

function streamOf(text: string): AsyncIterable<Uint8Array> {
  return (async function* () {
    yield new TextEncoder().encode(text);
  })();
}

export function createMockCompany(options: {
  resolveAgent: ResolveAgent;
  knobs?: Partial<MockKnobs>;
  origin?: string;
  clock?: MockClock;
}): MockCompany {
  const origin = options.origin ?? DEFAULT_ORIGIN;
  const hosts = mockHosts(origin);
  const knobs: MockKnobs = { ...DEFAULT_KNOBS, ...options.knobs };
  const clock = options.clock ?? realClock;
  const requests: RecordedRequest[] = [];
  const violations: Violation[] = [];
  const agent: MockAgentScript = [];
  const knownHosts = testHosts(hosts);
  const redirectTargets = new Set<string>();
  let retryAfterUntil = 0;
  let rateLimitUsed = false;
  let serviceUnavailableAnswers = 0;
  let apiRateLimitUsed = false;

  const lookup: LookupAll = async (host) => {
    if (host === "internal.test") return [INTERNAL_ADDRESS];
    if (host === "localhost") return ["127.0.0.1"];
    const index = knownHosts.indexOf(host);
    if (index === -1) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
    return [`${TEST_NET_PREFIX}${10 + index}`];
  };

  const violate = (id: ViolationId, request: number, detail: string) => {
    violations.push({ id, request, detail });
  };

  const companyHost = () => (knobs.redirectApexToWww ? hosts.www : hosts.company);
  const identifier = () => (knobs.issuer ? hosts.issuer : `${hosts.scheme}//${companyHost()}`);
  const listedExtensions = () => {
    const extensions = poppyDocument(knobs, hosts, companyHost()).extensions;
    return typeof extensions === "object" && extensions !== null ? Object.keys(extensions) : [];
  };

  const sessions = createSessionVerifier({ knobs, now: clock.now, resolveAgent: options.resolveAgent, identifier, listedExtensions, violate });
  const challengeHeader = (scope: string) => auth.challengeHeader(scope);
  const shop = createShopApi({ knobs, hosts, challengeHeader });
  const operations = createOperations({ knobs, now: clock.now, sleep: clock.sleep, violate });
  const conversations = createConversations({
    knobs, now: clock.now, sleep: clock.sleep, endpoint: hosts.conversationEndpoint, linkHost: hosts.company, agent, violate,
  });

  const isSessionDestination = (url: URL) => {
    const endpoint = hosts.conversationEndpoint.replace(/\/+$/, "");
    const href = `${url.origin}${url.pathname}`;
    return href === endpoint || href.startsWith(`${endpoint}/`) || isShopRequest(hosts, url);
  };

  const retryAfter = (seconds: number, status: 429 | 503) =>
    json(status, { error: status === 429 ? "rate_limited" : "unavailable" }, { "retry-after": String(seconds) });

  function checkUrlForSecrets(inbound: Inbound) {
    const values = [...inbound.url.searchParams.values()];
    const search = decodeURIComponent(inbound.url.search);
    const leaked = JWT_IN_TEXT.test(search) || TOKEN_IN_TEXT.test(search)
      || values.some((value) => conversations.seenRequestIds.has(value));
    if (leaked) violate("secret.in_url", inbound.index, `${inbound.url.pathname} carries a secret in its query`);
  }

  function ledger(): MockLedger {
    return {
      requests: requests.filter((request) => request.path !== LEDGER_PATH).map((request) => ({
        method: request.method,
        url: request.url,
        bodySha256: sha256(request.bodyBytes),
        extensions: request.headers["poppy-extensions"] ?? null,
        idempotencyKey: request.headers["idempotency-key"] ?? null,
        session: request.headers["poppy-session"] !== undefined,
        approval: parseApprovalHeader(request.headers["poppy-approval"] ?? null),
        status: request.status,
      })),
      operations: operations.ledger(),
    };
  }

  async function respond(inbound: Inbound): Promise<MockResponse> {
    const { url, headers } = inbound;
    if (inbound.method === "GET" && url.pathname === LEDGER_PATH) return json(200, ledger());
    checkUrlForSecrets(inbound);
    const oauth = auth.handle(inbound);
    if (oauth) return oauth;
    const discovery = discoveryResponse(knobs, hosts, url);
    if (discovery) {
      const poppyHeaders = Object.keys(headers).filter((name) => name.startsWith("poppy-"));
      if (poppyHeaders.length > 0) violate("discovery.poppy_header", inbound.index, `${url.pathname} carried ${poppyHeaders.join(", ")}`);
      return discovery;
    }
    const apiDocument = apiDocumentResponse(knobs, hosts, url);
    if (apiDocument) {
      const poppyHeaders = Object.keys(headers).filter((name) => name.startsWith("poppy-"));
      if (poppyHeaders.length > 0) violate("api_document.poppy_header", inbound.index, `${url.pathname} carried ${poppyHeaders.join(", ")}`);
      return apiDocument;
    }

    if (!isSessionDestination(url)) {
      if (headers["poppy-session"] !== undefined) {
        const redirected = redirectTargets.has(`${url.origin}${url.pathname}`);
        violate(redirected ? "session.after_redirect" : "session.to_other_destination", inbound.index, `${url.host}${url.pathname} received a Session header`);
      }
      return url.host === hosts.cdn ? json(200, { file: "static" }) : json(404, { error: "not_found" });
    }

    const nowMs = clock.now();
    if (nowMs < retryAfterUntil) {
      violate("retry_after.ignored", inbound.index, `arrived ${retryAfterUntil - nowMs} ms before Retry-After`);
      return retryAfter(Math.ceil((retryAfterUntil - nowMs) / 1_000), 429);
    }
    if (knobs.rateLimit !== null && !rateLimitUsed) {
      rateLimitUsed = true;
      retryAfterUntil = nowMs + knobs.rateLimit * 1_000;
      return retryAfter(knobs.rateLimit, 429);
    }
    if (knobs.rateLimitOnce && !apiRateLimitUsed && isShopRequest(hosts, url)) {
      apiRateLimitUsed = true;
      retryAfterUntil = nowMs + RATE_LIMIT_ONCE_S * 1_000;
      return retryAfter(RATE_LIMIT_ONCE_S, 429);
    }
    if (knobs.serviceUnavailable && serviceUnavailableAnswers < knobs.serviceUnavailable.times) {
      serviceUnavailableAnswers++;
      const seconds = knobs.serviceUnavailable.retryAfter;
      if (seconds === null) return json(503, { error: "unavailable" });
      retryAfterUntil = nowMs + seconds * 1_000;
      return retryAfter(seconds, 503);
    }

    const verified = await sessions.verify(inbound);
    if (!verified.ok) return verified.response;
    const checked = await auth.checkAccess(inbound);
    if (!checked.ok) return checked.response;
    if (headers.authorization !== undefined && !auth.sessionCarriesAth(inbound)) {
      violate("session.ath", inbound.index, "the Session JWT lacks the access token's ath");
      return json(401, { error: "invalid_session" });
    }
    const ended = auth.sessionAccount(inbound, verified.session.sid, checked.access);
    if (ended) return ended;
    if (knobs.redirectFromEndpoint && inbound.method === "GET" && url.pathname.endsWith("/events")) {
      const location = `${hosts.scheme}//${hosts.cdn}${REDIRECTED_EVENTS_PATH}`;
      redirectTargets.add(location);
      return { kind: "answer", status: 307, headers: { location }, body: "" };
    }
    const shopPath = url.pathname.slice(SHOP_PATH.length);
    if (isShopRequest(hosts, url) && operations.matches(shopPath)) return operations.handle(inbound, shopPath, checked.access);
    if (isShopRequest(hosts, url)) return shop.handle(inbound, checked.access);
    return conversations.handle(inbound, verified.session, checked.access);
  }

  const transport: Transport = async (url, init) => {
    init.onConnect();
    const bytes = bodyBytes(init.body);
    const recorded: RecordedRequest = {
      method: init.method,
      url: url.href,
      host: url.host,
      path: url.pathname,
      query: url.search,
      headers: lowercaseHeaders(init.headers),
      body: bytes && new TextDecoder().decode(bytes),
      bodyBytes: bytes,
      status: null,
    };
    const index = requests.push(recorded) - 1;
    const response = await respond({ index, method: recorded.method, url, headers: recorded.headers, body: recorded.body });
    if (response.kind === "timeout") throw new TransportFailure("timeout");
    if (response.kind === "reset") throw new TransportFailure("reset");
    recorded.status = response.status;
    return { status: response.status, headers: new Headers(response.headers), body: streamOf(response.body) };
  };

  const mock: MockCompany = {
    origin,
    hosts,
    transport,
    lookup,
    requests,
    violations,
    knobs,
    agent,
    conversations: conversations.conversations,
    identifier,
    resolveAgent: options.resolveAgent,
    clock,
    get auth(): MockAuthControl {
      return auth;
    },
    ledger,
    serve: (serveOptions) => serveMockCompany(mock, serveOptions),
  };
  const auth: MockAuthServer = mountAuthorizationServer(mock, knobs);
  return mock;
}

function describeViolations(violations: readonly Violation[]): string {
  return violations.map((violation) => `${violation.id} on request ${violation.request}: ${violation.detail}`).join("; ");
}

export function expectNoViolations(mock: MockCompany): void {
  if (mock.violations.length > 0) {
    throw new Error(`the Mock Company recorded protocol violations: ${describeViolations(mock.violations)}`);
  }
}

export function expectViolations(mock: MockCompany, ids: ViolationId[]): void {
  const recorded = [...new Set(mock.violations.map((violation) => violation.id))].sort();
  const expected = [...new Set(ids)].sort();
  if (recorded.join(",") !== expected.join(",")) {
    throw new Error(`expected the violations ${expected.join(", ") || "none"}, recorded ${describeViolations(mock.violations) || "none"}`);
  }
}
