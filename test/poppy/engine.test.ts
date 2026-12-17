import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { poppyCompanies, poppySessions, poppyWireLog } from "../../server/db/schema/poppy";
import { findAddedCompany } from "../../server/utils/poppy/added-companies";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import { discoverCompany } from "../../server/utils/poppy/discovery";
import { companyErrorCode, companyRequest, DISCOVERY_CAPS, PROTOCOL_CAPS } from "../../server/utils/poppy/engine";
import type { CompanyRequest, SessionTarget } from "../../server/utils/poppy/engine";
import type { SafeAnswer, SafeFetch, SafeRequest } from "../../server/utils/poppy/fetch";
import { expectNoViolations } from "./mock-company";
import type { MockCompany, RecordedRequest } from "./mock-company";
import type { MockKnobs } from "./mock-company/knobs";
import { fakeClock } from "./helpers/clock";
import type { FakeClock } from "./helpers/clock";
import { baseDeps, companyWithAgent, TEST_ALLOWLIST, testConfig } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";

function scriptedFetch(answers: SafeAnswer[]) {
  const sent: SafeRequest[] = [];
  const fetch: SafeFetch = async (request) => {
    sent.push(request);
    const answer = answers.shift();
    if (!answer) throw new Error("no scripted answer left");
    return answer;
  };
  return { sent, fetch };
}

function ok(status = 200, headers: Record<string, string> = {}, body = "{}"): SafeAnswer {
  return { type: "answered", status, headers: new Headers(headers), body };
}

function poppyJsonRequest(overrides: Partial<CompanyRequest> = {}): CompanyRequest {
  return {
    step: "poppy_json",
    method: "GET",
    url: { base: "https://mock.test/.well-known/poppy.json" },
    resend: "safe",
    company: "mock.test",
    userId: null,
    ...overrides,
  };
}

async function engineWith(answers: SafeAnswer[]) {
  const { sent, fetch } = scriptedFetch(answers);
  const sleeps: number[] = [];
  const deps = await baseDeps({
    fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const rows = () => deps.db.select().from(poppyWireLog).orderBy(poppyWireLog.id);
  return { deps, sent, sleeps, rows };
}

describe("companyRequest discovery request", () => {
  it("carries no Poppy-* header and writes one row for its one attempt", async () => {
    const { deps, sent, rows } = await engineWith([ok()]);
    const answer = await companyRequest(deps, poppyJsonRequest({ headers: { accept: "application/json" } }));
    expect(answer).toMatchObject({ type: "answered", status: 200 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url.href).toBe("https://mock.test/.well-known/poppy.json");
    expect(Object.keys(sent[0]!.headers).filter((name) => /^poppy-/i.test(name))).toEqual([]);
    expect(sent[0]!.headers).toEqual({ accept: "application/json" });
    expect(await rows()).toMatchObject([{
      userId: null,
      company: "mock.test",
      sessionId: null,
      step: "poppy_json",
      method: "GET",
      origin: "https://mock.test",
      path: "/.well-known/poppy.json",
      status: 200,
      errorCode: null,
      outcome: "answered",
      attempt: 1,
    }]);
  });

  it("writes one row per attempt when it resends a read that never left", async () => {
    const { deps, sent, sleeps, rows } = await engineWith([
      { type: "never_sent", reason: "connect" },
      { type: "maybe_sent", reason: "reset" },
      ok(),
    ]);
    expect(await companyRequest(deps, poppyJsonRequest())).toMatchObject({ type: "answered", status: 200 });
    expect(sent).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[0]).toBeGreaterThanOrEqual(500);
    expect(sleeps[0]).toBeLessThan(1_000);
    expect(sleeps[1]).toBeGreaterThanOrEqual(1_000);
    expect(sleeps[1]).toBeLessThan(2_000);
    expect((await rows()).map((row) => [row.attempt, row.outcome, row.errorCode])).toEqual([
      [1, "never_sent", "connect"],
      [2, "maybe_sent", "reset"],
      [3, "answered", null],
    ]);
  });

  it("returns maybe_sent after two resends", async () => {
    const dropped: SafeAnswer = { type: "maybe_sent", reason: "timeout" };
    const { deps, sent } = await engineWith([dropped, dropped, dropped]);
    expect(await companyRequest(deps, poppyJsonRequest())).toEqual({ type: "maybe_sent" });
    expect(sent).toHaveLength(3);
  });

  it("sends exactly one attempt with resend never", async () => {
    const { deps, sent, rows } = await engineWith([{ type: "maybe_sent", reason: "reset" }]);
    expect(await companyRequest(deps, poppyJsonRequest({ resend: "never" }))).toEqual({ type: "maybe_sent" });
    expect(sent).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
  });

  it("returns a redirect and never follows it", async () => {
    const { deps, sent } = await engineWith([ok(302, { location: "https://www.mock.test/.well-known/poppy.json" })]);
    expect(await companyRequest(deps, poppyJsonRequest()))
      .toEqual({ type: "redirect", status: 302, location: "https://www.mock.test/.well-known/poppy.json" });
    expect(sent).toHaveLength(1);
  });

  it("refuses a Company off the allowlist, sends nothing, and logs the refusal", async () => {
    const { deps, sent, rows } = await engineWith([]);
    deps.config = testConfig({ companyAllowlist: ["other.test"] });
    expect(await companyRequest(deps, poppyJsonRequest())).toEqual({ type: "refused", reason: "not_allowed" });
    expect(sent).toEqual([]);
    expect(await rows()).toMatchObject([{ outcome: "refused", errorCode: "not_allowed", status: null }]);
  });

  it("refuses a URL whose host is off the allowlist even when the Company is on it", async () => {
    const { deps, sent, rows } = await engineWith([]);
    expect(await companyRequest(deps, poppyJsonRequest({ url: { base: "https://auth.elsewhere.test/.well-known/oauth-authorization-server" } })))
      .toEqual({ type: "refused", reason: "not_allowed" });
    expect(sent).toEqual([]);
    expect(await rows()).toMatchObject([{ outcome: "refused", errorCode: "not_allowed", origin: "https://auth.elsewhere.test" }]);
  });

  it("refuses printwithpoppy.com and its subdomains even when the allowlist names them", async () => {
    const { deps, sent } = await engineWith([]);
    deps.config = testConfig({ companyAllowlist: ["mock.test", "printwithpoppy.com", "shop.printwithpoppy.com"] });
    for (const base of ["https://printwithpoppy.com/x", "https://shop.printwithpoppy.com/x"]) {
      expect(await companyRequest(deps, poppyJsonRequest({ url: { base } }))).toEqual({ type: "refused", reason: "blocked" });
    }
    expect(sent).toEqual([]);
  });

  it("logs a refusal from the safe fetcher", async () => {
    const { deps, rows } = await engineWith([{ type: "refused", reason: "private_address" }]);
    expect(await companyRequest(deps, poppyJsonRequest())).toEqual({ type: "refused", reason: "private_address" });
    expect(await rows()).toMatchObject([{ outcome: "refused", errorCode: "private_address" }]);
  });

  it("stops on a body over the cap", async () => {
    const { deps, rows } = await engineWith([{ type: "too_large", status: 200 }]);
    expect(await companyRequest(deps, poppyJsonRequest())).toEqual({ type: "stopped", code: "too_large" });
    expect(await rows()).toMatchObject([{ outcome: "answered", status: 200, errorCode: "too_large" }]);
  });

  it("resends after a 5xx with backoff, then returns the answer", async () => {
    const { deps, sent, rows } = await engineWith([ok(500), ok(502), ok(500, {}, "{\"error\":\"made_up\"}")]);
    expect(await companyRequest(deps, poppyJsonRequest())).toMatchObject({ type: "answered", status: 500 });
    expect(sent).toHaveLength(3);
    expect((await rows()).map((row) => row.errorCode)).toEqual([null, null, "unrecognized"]);
  });

  it("waits out a short Retry-After and stops on a long one", async () => {
    const short = await engineWith([ok(429, { "retry-after": "2" }), ok()]);
    expect(await companyRequest(short.deps, poppyJsonRequest())).toMatchObject({ type: "answered", status: 200 });
    expect(short.sleeps).toEqual([2_000]);

    const long = await engineWith([ok(503, { "retry-after": "120" })]);
    expect(await companyRequest(long.deps, poppyJsonRequest())).toEqual({ type: "stopped", code: "rate_limited" });
    expect(long.sent).toHaveLength(1);
    expect(long.sleeps).toEqual([]);

    const never = await engineWith([ok(429, { "retry-after": "2" })]);
    expect(await companyRequest(never.deps, poppyJsonRequest({ resend: "never" }))).toMatchObject({ type: "answered", status: 429 });
  });

  it("uses the discovery caps for discovery steps and the protocol caps plus the hold otherwise", async () => {
    const { deps, sent } = await engineWith([ok(), ok(), ok()]);
    await companyRequest(deps, poppyJsonRequest());
    await companyRequest(deps, poppyJsonRequest({
      step: "conversation_events",
      url: { base: "https://api.mock.test/poppy/conversations", path: "/{conversation}/events", params: { conversation: "c1" } },
      holdSeconds: 20,
    }));
    await companyRequest(deps, poppyJsonRequest({ timeoutMs: 1_234, maxBytes: 5_678 }));
    expect(sent.map(({ timeoutMs, maxBytes }) => ({ timeoutMs, maxBytes }))).toEqual([
      DISCOVERY_CAPS,
      { timeoutMs: PROTOCOL_CAPS.timeoutMs + 20_000, maxBytes: PROTOCOL_CAPS.maxBytes },
      { timeoutMs: 1_234, maxBytes: 5_678 },
    ]);
  });

  it("fills path params, adds the query, and logs only the template", async () => {
    const { deps, sent, rows } = await engineWith([ok()]);
    await companyRequest(deps, poppyJsonRequest({
      step: "conversation_events",
      url: {
        base: "https://api.mock.test/poppy/conversations/",
        path: "/{conversation}/events",
        params: { conversation: "conv_SECRET-1" },
        query: { cursor: "cursor_SECRET", wait: "0" },
      },
    }));
    expect(sent[0]!.url.href).toBe("https://api.mock.test/poppy/conversations/conv_SECRET-1/events?cursor=cursor_SECRET&wait=0");
    const [row] = await rows();
    expect(row!.path).toBe("/poppy/conversations/{conversation}/events");
    expect(JSON.stringify(row)).not.toMatch(/SECRET/);
  });

  it("refuses a path param outside the id alphabet and sends nothing", async () => {
    const { deps, sent } = await engineWith([]);
    for (const conversation of ["../x", "a/b", "", "x".repeat(257), "a?b", "%2E%2E", "%2e%2E", ".%2E", "..%2F..%2Fpoppy", "a%2fb", "a%5Cb", "%25", "%252F"]) {
      expect(await companyRequest(deps, poppyJsonRequest({
        url: { base: "https://api.mock.test/c", path: "/{conversation}", params: { conversation } },
      }))).toEqual({ type: "refused", reason: "invalid_url" });
    }
    expect(sent).toEqual([]);
  });

  it("refuses to carry a header the engine owns", async () => {
    const { deps, sent } = await engineWith([]);
    for (const name of ["Authorization", "DPoP", "Poppy-Session", "poppy-version", "Cookie"]) {
      await expect(companyRequest(deps, poppyJsonRequest({ headers: { [name]: "x" } }))).rejects.toThrow(TypeError);
    }
    await expect(companyRequest(deps, poppyJsonRequest({ approval: "x" }))).rejects.toThrow(TypeError);
    expect(sent).toEqual([]);
  });
});

const ENDPOINT = "https://api.mock.test/poppy/conversations";

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
let linked: MockCompany | undefined;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => {
  if (linked) expectNoViolations(linked);
  linked = undefined;
});

type SessionEngine = {
  mock: MockCompany;
  deps: PoppyDeps;
  clock: FakeClock;
  alice: string;
  target(userId?: string, eveSessionId?: string): Promise<SessionTarget>;
  protocolRequests(): RecordedRequest[];
  start(overrides?: Partial<CompanyRequest>): ReturnType<typeof companyRequest>;
};

const messageBody = (text = "What do you sell?") => JSON.stringify({ id: `msg_${randomBytes(16).toString("base64url")}`, message: { author: { type: "agent" }, text } });

async function sessionEngine(knobs: Partial<MockKnobs> = {}): Promise<SessionEngine> {
  const clock = fakeClock();
  const { mock, deps } = await companyWithAgent({ knobs, clock });
  linked = mock;
  const alice = await insertUser(deps.db, "alice");
  await markAdded(deps, alice, "mock.test");
  const target = async (userId = alice, eveSessionId = "eve_session_1"): Promise<SessionTarget> => {
    const found = await findAddedCompany(deps, userId, "mock.test");
    if (!found?.added.companyUserId) throw new Error(`${userId} has not added mock.test`);
    return { scope: { userId, addedCompanyId: found.added.id, eveSessionId, accountId: null }, company: found.company, companyUserId: found.added.companyUserId };
  };
  const engine: SessionEngine = {
    mock,
    deps,
    clock,
    alice,
    target,
    protocolRequests: () => mock.requests.filter((request) => !request.path.startsWith("/.well-known/")),
    start: async (overrides = {}) => companyRequest(deps, {
      step: "conversation_start",
      method: "POST",
      url: { base: ENDPOINT },
      headers: { "content-type": "application/json" },
      body: messageBody(),
      resend: "safe",
      company: "mock.test",
      userId: alice,
      target: await target(),
      ...overrides,
    }),
  };
  return engine;
}

const sidOf = (request: RecordedRequest) => {
  const token = request.headers["poppy-session"]!;
  return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).sid as string;
};

describe("companyRequest with a Session target", () => {
  it("signs a Session JWT per attempt and writes the Session row id on its Wire log row", async () => {
    const { start, protocolRequests, deps } = await sessionEngine();
    expect(await start()).toMatchObject({ type: "answered", status: 201 });
    const [sent] = protocolRequests();
    expect(sent!.headers["poppy-version"]).toBe("1.0");
    expect(sent!.headers["poppy-extensions"]).toBe("\"operations\";v=\"3\", \"links\";v=\"1\", \"disclosures\";v=\"1\"");
    const [session] = await deps.db.select().from(poppySessions);
    const rows = await deps.db.select().from(poppyWireLog).where(eq(poppyWireLog.step, "conversation_start"));
    expect(rows).toMatchObject([{ sessionId: session!.id, outcome: "answered", status: 201 }]);
  });

  it("refuses a request to cdn.mock.test before sending", async () => {
    const { start, protocolRequests } = await sessionEngine();
    expect(await start({ step: "conversation_events", method: "GET", url: { base: "https://cdn.mock.test/logo.png" }, body: undefined }))
      .toEqual({ type: "refused", reason: "not_session_destination" });
    expect(protocolRequests()).toEqual([]);
  });

  it.each([
    ["another path on the endpoint's host", "https://api.mock.test/other"],
    ["a path that only shares the endpoint's prefix", `${ENDPOINT}X`],
  ])("refuses %s before sending", async (_case, base) => {
    const { start, protocolRequests } = await sessionEngine();
    expect(await start({ step: "conversation_events", method: "GET", url: { base }, body: undefined }))
      .toEqual({ type: "refused", reason: "not_session_destination" });
    expect(protocolRequests()).toEqual([]);
  });

  it("treats a URL under an API operation's server as a Session destination and nothing beside it", async () => {
    const { start, target, protocolRequests } = await sessionEngine();
    const apiTarget = { ...await target(), apiOperation: { serverUrl: "https://api.mock.test/shop", pathTemplate: "/products/{id}" } };
    const get = (base: string, path?: string) => start({
      step: "api_call",
      method: "GET",
      url: { base, path, params: { id: "sku-1" } },
      headers: {},
      body: undefined,
      target: apiTarget,
    });
    expect(await get("https://api.mock.test/shop", "/products/{id}")).toMatchObject({ type: "answered", status: 200 });
    for (const base of ["https://api.mock.test/shopping", "https://www.mock.test/shop", "https://api.mock.test/other"]) {
      expect(await get(base)).toEqual({ type: "refused", reason: "not_session_destination" });
    }
    expect(protocolRequests().map((request) => request.path)).toEqual(["/shop/products/sku-1"]);
  });

  it("refuses a URL under the API server that the operation's path template does not describe", async () => {
    const { start, target, protocolRequests } = await sessionEngine();
    const apiTarget = { ...await target(), apiOperation: { serverUrl: "https://api.mock.test/shop", pathTemplate: "/products/{id}" } };
    const get = (path: string, params: Record<string, string> = {}) => start({
      step: "api_call",
      method: "GET",
      url: { base: "https://api.mock.test/shop", path, params },
      headers: {},
      body: undefined,
      target: apiTarget,
    });
    expect(await get("/orders")).toEqual({ type: "refused", reason: "not_session_destination" });
    expect(await get("/products/{id}/reviews", { id: "sku-1" })).toEqual({ type: "refused", reason: "not_session_destination" });
    expect(await get("/products")).toEqual({ type: "refused", reason: "not_session_destination" });
    expect(await get("/{id}", { id: "products" })).toEqual({ type: "refused", reason: "not_session_destination" });
    expect(protocolRequests()).toEqual([]);
  });

  it("refuses an API operation whose URL is a protocol endpoint", async () => {
    const { start, target, protocolRequests } = await sessionEngine();
    const apiTarget = { ...await target(), apiOperation: { serverUrl: "https://api.mock.test/poppy", pathTemplate: "/conversations" } };
    expect(await start({ step: "api_call", url: { base: "https://api.mock.test/poppy", path: "/conversations" }, target: apiTarget }))
      .toEqual({ type: "refused", reason: "not_session_destination" });
    expect(protocolRequests()).toEqual([]);
  });

  it("starts one new Session after session_ended once and succeeds", async () => {
    const { start, protocolRequests, mock } = await sessionEngine({ sessionEnded: "once" });
    expect(await start()).toMatchObject({ type: "answered", status: 201 });
    const sids = protocolRequests().map(sidOf);
    expect(sids).toHaveLength(2);
    expect(new Set(sids).size).toBe(2);
    expect(mock.conversations.size).toBe(1);
  });

  it("stops with extensions_changed instead of resending in a new Session whose Poppy-Extensions value differs from the request's", async () => {
    const engine = await sessionEngine({ sessionEnded: "once" });
    const pinned = "\"operations\";v=\"3\", \"links\";v=\"1\", \"disclosures\";v=\"1\"";
    const fetch: SafeFetch = async (request) => {
      const answer = await engine.deps.fetch(request);
      const company = (await engine.target()).company;
      await engine.deps.db.update(poppyCompanies).set({ document: { ...company.document, extensions: {} } }).where(eq(poppyCompanies.id, company.id));
      return answer;
    };
    const answer = await companyRequest({ ...engine.deps, fetch }, {
      step: "conversation_start",
      method: "POST",
      url: { base: ENDPOINT },
      headers: { "content-type": "application/json" },
      body: messageBody(),
      resend: "safe",
      company: "mock.test",
      userId: engine.alice,
      target: await engine.target(),
      extensions: pinned,
    });
    expect(answer).toEqual({ type: "stopped", code: "extensions_changed" });
    expect(engine.protocolRequests().map((request) => request.headers["poppy-extensions"])).toEqual([pinned]);
  });

  it("stops after the second Session when session_ended always answers", async () => {
    const { start, protocolRequests, deps } = await sessionEngine({ sessionEnded: "always" });
    expect(await start()).toEqual({ type: "stopped", code: "session_ended" });
    expect(new Set(protocolRequests().map(sidOf)).size).toBe(2);
    expect((await deps.db.select().from(poppySessions)).map((row) => row.endReason)).toEqual(["session_ended", "session_ended"]);
  });

  it("returns stopped session_ended without a resend when resend is never", async () => {
    const { start, protocolRequests } = await sessionEngine({ sessionEnded: "once" });
    expect(await start({ resend: "never" })).toEqual({ type: "stopped", code: "session_ended" });
    expect(protocolRequests()).toHaveLength(1);
  });

  it("stops on invalid_session with one sid", async () => {
    const { start, protocolRequests, deps } = await sessionEngine({ invalidSession: true });
    expect(await start()).toEqual({ type: "stopped", code: "invalid_session" });
    expect(protocolRequests()).toHaveLength(1);
    expect(await deps.db.select().from(poppySessions)).toHaveLength(1);
  });

  it("ends the Session on version_unsupported, rediscovers once, and sends nothing again", async () => {
    const { start, protocolRequests, deps, mock, alice, clock } = await sessionEngine({ versionUnsupported: true });
    expect(await start()).toEqual({ type: "stopped", code: "version_unsupported" });
    expect((await deps.db.select().from(poppySessions)).map((row) => row.endReason)).toEqual(["version_unsupported"]);
    const [company] = await deps.db.select().from(poppyCompanies);
    expect(company!.expiresAt!.getTime()).toBeLessThanOrEqual(clock.now());
    const before = mock.requests.length;
    expect(await discoverCompany(deps, "mock.test", { fresh: true, userId: alice })).toMatchObject({ ok: true });
    expect(mock.requests.slice(before).filter((request) => request.path === "/.well-known/poppy.json")).toHaveLength(1);
    expect(protocolRequests()).toHaveLength(1);
  });

  it("waits out a 2 second Retry-After and succeeds", async () => {
    const { start, protocolRequests, clock } = await sessionEngine({ rateLimit: 2 });
    const started = clock.now();
    expect(await start()).toMatchObject({ type: "answered", status: 201 });
    expect(protocolRequests()).toHaveLength(2);
    expect(clock.now() - started).toBeGreaterThanOrEqual(2_000);
  });

  it("stops on a 120 second Retry-After, and another app user's request inside it sends nothing", async () => {
    const { start, protocolRequests, deps, target } = await sessionEngine({ rateLimit: 120 });
    expect(await start()).toEqual({ type: "stopped", code: "rate_limited" });
    expect(protocolRequests()).toHaveLength(1);
    const bob = await insertUser(deps.db, "bob");
    await markAdded(deps, bob, "mock.test");
    expect(await start({ userId: bob, target: await target(bob) })).toEqual({ type: "stopped", code: "rate_limited" });
    expect(protocolRequests()).toHaveLength(1);
  });

  it("returns a 429 as answered with its Retry-After when resend is never", async () => {
    const { start, deps } = await sessionEngine({ rateLimit: 120 });
    const answer = await start({ resend: "never" });
    expect(answer).toMatchObject({ type: "answered", status: 429 });
    if (answer.type === "answered") expect(answer.headers.get("retry-after")).toBe("120");
    const [company] = await deps.db.select().from(poppyCompanies);
    expect(company!.retryAfterUntil).not.toBeNull();
  });

  it("resends a 503 without Retry-After after a backoff", async () => {
    const { start, protocolRequests } = await sessionEngine({ serviceUnavailable: { retryAfter: null, times: 1 } });
    expect(await start()).toMatchObject({ type: "answered", status: 201 });
    expect(protocolRequests()).toHaveLength(2);
  });

  it("returns the redirect from the events URL and sends nothing to cdn.mock.test", async () => {
    const { start, mock, target, deps, alice } = await sessionEngine({ redirectFromEndpoint: true });
    const started = await start();
    const conversation = started.type === "answered" ? JSON.parse(started.body).conversation_id as string : "";
    const answer = await companyRequest(deps, {
      step: "conversation_events",
      method: "GET",
      url: { base: ENDPOINT, path: "/{conversation}/events", params: { conversation } },
      resend: "safe",
      company: "mock.test",
      userId: alice,
      target: await target(),
    });
    expect(answer).toMatchObject({ type: "redirect", status: 307, location: "https://cdn.mock.test/poppy/moved/events" });
    expect(mock.requests.filter((request) => request.host === "cdn.mock.test")).toEqual([]);
  });

  it("returns maybe_sent after one attempt when a POST is dropped and resend is never", async () => {
    const { start, protocolRequests } = await sessionEngine({ dropAfterAccept: "once" });
    expect(await start({ resend: "never" })).toEqual({ type: "maybe_sent" });
    expect(protocolRequests()).toHaveLength(1);
  });

  it("sends the same body 3 times when every answer is dropped, and the Mock Company acts once", async () => {
    const { start, protocolRequests, mock } = await sessionEngine({ dropAfterAccept: "always" });
    const body = messageBody();
    expect(await start({ body })).toEqual({ type: "maybe_sent" });
    expect(protocolRequests().map((request) => request.body)).toEqual([body, body, body]);
    expect(mock.conversations.size).toBe(1);
    const [conversation] = mock.conversations.values();
    expect(conversation!.events.filter((event) => (event.message as { role?: string } | undefined)?.role === "user")).toHaveLength(1);
  });

  it("delivers a Uint8Array body byte for byte", async () => {
    const { start, protocolRequests } = await sessionEngine();
    const bytes = new TextEncoder().encode(messageBody("Caf\u00e9 \u2713 \ud83d\udce6"));
    expect(await start({ body: bytes })).toMatchObject({ type: "answered", status: 201 });
    expect(Buffer.from(protocolRequests()[0]!.bodyBytes!).equals(Buffer.from(bytes))).toBe(true);
  });

  it("sends approval as Poppy-Approval", async () => {
    const { start, protocolRequests } = await sessionEngine();
    await start({ approval: "apr_test_approval" });
    expect(protocolRequests()[0]!.headers["poppy-approval"]).toBe("apr_test_approval");
  });

  it("stops with extensions_changed and sends nothing when extensions differ from the Session's", async () => {
    const { start, protocolRequests } = await sessionEngine();
    expect(await start({ extensions: "\"example.com/gift-wrap\";v=\"1\"" })).toEqual({ type: "stopped", code: "extensions_changed" });
    expect(protocolRequests()).toEqual([]);
  });

  it("refuses a Company removed from the allowlist and sends nothing", async () => {
    const engine = await sessionEngine();
    const target = await engine.target();
    const config = testConfig({ companyAllowlist: TEST_ALLOWLIST.filter((domain) => !domain.endsWith("mock.test")) });
    const answer = await companyRequest({ ...engine.deps, config }, {
      step: "conversation_start",
      method: "POST",
      url: { base: ENDPOINT },
      body: messageBody(),
      resend: "safe",
      company: "mock.test",
      userId: engine.alice,
      target,
    });
    expect(answer).toEqual({ type: "refused", reason: "not_allowed" });
    expect(engine.protocolRequests()).toEqual([]);
  });

  it("refuses an engine-owned header on a Session request", async () => {
    const { start } = await sessionEngine();
    await expect(start({ headers: { "Poppy-Session": "forged" } })).rejects.toThrow(TypeError);
  });
});

describe("companyErrorCode", () => {
  it("knows use_dpop_nonce, so the Wire log records it by name", () => {
    expect(companyErrorCode(JSON.stringify({ error: "use_dpop_nonce" }))).toBe("use_dpop_nonce");
    expect(companyErrorCode(JSON.stringify({ error: "made_up" }))).toBe("unrecognized");
  });
});
