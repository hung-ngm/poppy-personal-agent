import { describe, expect, it } from "vitest";
import { poppyWireLog } from "../../server/db/schema/poppy";
import { companyRequest, DISCOVERY_CAPS, PROTOCOL_CAPS } from "../../server/utils/poppy/engine";
import type { CompanyRequest } from "../../server/utils/poppy/engine";
import type { SafeAnswer, SafeFetch, SafeRequest } from "../../server/utils/poppy/fetch";
import { baseDeps, testConfig } from "./helpers/deps";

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
    for (const conversation of ["../x", "a/b", "", "x".repeat(257), "a?b"]) {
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
