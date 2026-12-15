import { afterEach, describe, expect, it } from "vitest";
import { createSafeFetch } from "../../server/utils/poppy/fetch";
import type { HttpMethod, SafeAnswer, SafeRequest } from "../../server/utils/poppy/fetch";
import { createMockCompany, expectNoViolations, expectViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { DEFAULT_REPLY, UNBOUNDED_READS } from "./mock-company/conversations";
import type { MockKnobs } from "./mock-company/knobs";
import { VIOLATION_IDS } from "./mock-company/violations";
import type { ViolationId } from "./mock-company/violations";
import { fakeClock } from "./helpers/clock";
import type { FakeClock } from "./helpers/clock";
import { resolveNoAgent } from "./helpers/deps";
import { createForger, token } from "./helpers/forge";
import type { ForgeOptions, Forger } from "./helpers/forge";

const ENDPOINT = "https://api.mock.test/poppy/conversations";
const EVENTS = `${ENDPOINT}/cnv_unknown/events`;

function get(url: string, headers: Record<string, string> = {}): SafeRequest {
  return { method: "GET", url: new URL(url), headers, timeoutMs: 5_000, maxBytes: 100_000 };
}

let mock: MockCompany;
let declared: ViolationId[] | undefined;

afterEach(() => {
  if (declared) expectViolations(mock, declared);
  else expectNoViolations(mock);
  declared = undefined;
});

type SendOptions = {
  body?: unknown;
  session?: ForgeOptions | false;
  version?: string | null;
  extensions?: string;
  headers?: Record<string, string>;
};

type Kit = {
  mock: MockCompany;
  forger: Forger;
  clock: FakeClock;
  send(method: HttpMethod, url: string, options?: SendOptions): Promise<SafeAnswer>;
  sendJson(method: HttpMethod, url: string, options?: SendOptions): Promise<Record<string, unknown>>;
  start(): Promise<string>;
};

const message = (text = "Hello from the Personal Agent") => ({ author: { type: "agent" }, text });

async function kit(knobs: Partial<MockKnobs> = {}): Promise<Kit> {
  const clock = fakeClock();
  const forger = await createForger(clock);
  mock = createMockCompany({ resolveAgent: forger.resolveAgent, knobs, clock });
  const safeFetch = createSafeFetch({ transport: mock.transport, lookup: mock.lookup });
  const send: Kit["send"] = async (method, url, options = {}) => {
    const headers: Record<string, string> = { ...options.headers };
    if (options.session !== false) headers["Poppy-Session"] = await forger.sessionJwt(method, url, options.session ?? {});
    if (options.version !== null) headers["Poppy-Version"] = options.version ?? "1.0";
    if (options.extensions !== undefined) headers["Poppy-Extensions"] = options.extensions;
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    if (body !== undefined) headers["content-type"] = "application/json";
    return safeFetch({ method, url: new URL(url), headers, body, timeoutMs: 5_000, maxBytes: 1_000_000 });
  };
  const sendJson: Kit["sendJson"] = async (method, url, options) => {
    const answer = await send(method, url, options);
    if (answer.type !== "answered") throw new Error(`no answer: ${answer.type}`);
    return { status: answer.status, ...JSON.parse(answer.body || "{}") };
  };
  const start = async () => {
    const answer = await sendJson("POST", ENDPOINT, { body: { id: `msg_${token()}`, message: message() } });
    if (answer.status !== 201) throw new Error(`start answered ${String(answer.status)}`);
    return String(answer.conversation_id);
  };
  return { mock, forger, clock, send, sendJson, start };
}

const conversationUrl = (id: string, route: "messages" | "events" | "close") => `${ENDPOINT}/${id}/${route}`;

describe("Mock Company discovery half", () => {
  it("serves poppy.json for mock.test to a plain safe fetcher", async () => {
    mock = createMockCompany({ resolveAgent: resolveNoAgent });
    const answer = await createSafeFetch({ transport: mock.transport, lookup: mock.lookup })(get("https://mock.test/.well-known/poppy.json"));
    expect(answer.type).toBe("answered");
    if (answer.type !== "answered") return;
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toMatchObject({
      protocol_version: "1.0",
      organization: { domain: "mock.test" },
      agent: { protocols: expect.arrayContaining([{ type: "poppy", endpoint: "https://api.mock.test/poppy/conversations", description: expect.any(String) }]) },
    });
    expect(mock.requests).toMatchObject([{ method: "GET", host: "mock.test", path: "/.well-known/poppy.json" }]);
  });

  it("resolves internal.test to a private address, so the fetcher sends it nothing", async () => {
    mock = createMockCompany({ resolveAgent: resolveNoAgent });
    const safeFetch = createSafeFetch({ transport: mock.transport, lookup: mock.lookup });
    expect(await safeFetch(get("https://internal.test/poppy/conversations"))).toEqual({ type: "refused", reason: "private_address" });
    expect(mock.requests).toEqual([]);
  });

  it("serves every URL on the loopback origin with organization.domain localhost:4010", async () => {
    mock = createMockCompany({ resolveAgent: resolveNoAgent, origin: "http://localhost:4010" });
    const safeFetch = createSafeFetch({ transport: mock.transport, lookup: mock.lookup, loopbackEntry: "localhost:4010" });
    const answer = await safeFetch(get("http://localhost:4010/.well-known/poppy.json"));
    expect(answer.type === "answered" && JSON.parse(answer.body)).toMatchObject({
      organization: { domain: "localhost:4010" },
      agent: { protocols: expect.arrayContaining([expect.objectContaining({ endpoint: "http://localhost:4010/poppy/conversations" })]) },
    });
  });
});

describe("Mock Company protocol half", () => {
  it("accepts a well-signed conversation, replies, and closes it", async () => {
    const { sendJson, start } = await kit();
    const id = await start();
    const read = await sendJson("GET", conversationUrl(id, "events"));
    expect(read).toMatchObject({ status: 200, conversation_id: id, has_more: false, working: false, handoff: "none", responder: "agent", closed: false });
    const events = read.events as { type: string; message?: { role: string; text: string } }[];
    expect(events.map((entry) => [entry.type, entry.message?.role, entry.message?.text])).toEqual([
      ["message", "user", "Hello from the Personal Agent"],
      ["message", "company", DEFAULT_REPLY],
    ]);
    expect(await sendJson("POST", conversationUrl(id, "close"), { body: { id: `cls_${token()}` } })).toMatchObject({ status: 202 });
    expect(await sendJson("GET", conversationUrl(id, "events"))).toMatchObject({ closed: true });
  });

  it("returns the stored answer for an exact retry and acts once", async () => {
    const { sendJson } = await kit();
    const body = { id: `msg_${token()}`, message: message() };
    const first = await sendJson("POST", ENDPOINT, { body });
    const again = await sendJson("POST", ENDPOINT, { body });
    expect(again).toEqual(first);
    expect(mock.conversations.size).toBe(1);
  });

  it("answers another User's conversation as not found", async () => {
    const { sendJson, start, forger } = await kit();
    const id = await start();
    const other = await forger.otherKey();
    expect(await sendJson("GET", conversationUrl(id, "events"), { session: { sub: `usr_${token()}`, sid: token(), key: other } }))
      .toMatchObject({ status: 404, error: "conversation_not_found" });
  });

  it("answers a repeat close with 202 and no new event", async () => {
    const { sendJson, start } = await kit();
    const id = await start();
    await sendJson("POST", conversationUrl(id, "close"), { body: { id: `cls_${token()}` } });
    const eventCount = mock.conversations.get(id)!.events.length;
    expect(await sendJson("POST", conversationUrl(id, "close"), { body: { id: `cls_${token()}` } })).toMatchObject({ status: 202 });
    expect(mock.conversations.get(id)!.events).toHaveLength(eventCount);
  });

  it("answers a POST with wait as a read of the conversation", async () => {
    const { sendJson } = await kit();
    const answer = await sendJson("POST", `${ENDPOINT}?wait=20`, { body: { id: `msg_${token()}`, message: message() } });
    expect(answer).toMatchObject({ status: 201, working: false, has_more: false });
    expect((answer.events as unknown[]).length).toBe(2);
  });

  it("splits events across pages with hasMorePages", async () => {
    const { sendJson, start } = await kit({ hasMorePages: 3 });
    const id = await start();
    let cursor: string | undefined;
    const pages: number[] = [];
    for (let read = 0; read < 5; read++) {
      const url = `${conversationUrl(id, "events")}${cursor ? `?cursor=${cursor}` : ""}`;
      const page = await sendJson("GET", url);
      pages.push((page.events as unknown[]).length);
      cursor = String(page.cursor);
      if (!page.has_more) break;
    }
    expect(pages).toHaveLength(3);
    expect(pages.reduce((sum, count) => sum + count, 0)).toBe(4);
  });

  it("answers session_ended with HTTP 400 and a JSON body", async () => {
    const { sendJson } = await kit({ sessionEnded: "once" });
    expect(await sendJson("GET", EVENTS)).toEqual({ status: 400, error: "session_ended" });
    expect(await sendJson("GET", EVENTS, { session: { sid: token() } })).toMatchObject({ status: 404 });
  });

  it("is served over local HTTP", async () => {
    mock = createMockCompany({ resolveAgent: resolveNoAgent });
    const served = await mock.serve({ port: 0 });
    try {
      const response = await fetch(`${served.origin}/.well-known/poppy.json`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ organization: { name: "Mock Company" } });
    }
    finally {
      await served.close();
    }
  });
});

type Tamper = { knobs?: Partial<MockKnobs>; run(kit: Kit): Promise<unknown> };

const withClaims = (patch: (claims: Record<string, unknown>) => void): SendOptions => ({ session: { claims: patch } });

async function sendTwice(target: Kit, first: SendOptions, second: SendOptions, url = EVENTS) {
  await target.send("GET", url, first);
  await target.send("GET", url, second);
}

const TAMPERS: Record<ViolationId, Tamper> = {
  "session.header_missing": { run: (t) => t.send("GET", EVENTS, { session: false }) },
  "session.typ": { run: (t) => t.send("GET", EVENTS, { session: { header: (header) => { header.typ = "JWT"; } } }) },
  "session.alg": { run: (t) => t.send("GET", EVENTS, { session: { header: (header) => { header.alg = "ES384"; } } }) },
  "session.claim_missing": { run: (t) => t.send("GET", EVENTS, withClaims((claims) => { delete claims.jti; })) },
  "session.iss": { run: (t) => t.send("GET", EVENTS, withClaims((claims) => { claims.iss = "https://evil.test/poppy/agent.json"; })) },
  "session.aud": { run: (t) => t.send("GET", EVENTS, withClaims((claims) => { claims.aud = ["https://mock.test"]; })) },
  "session.htm": { run: (t) => t.send("GET", EVENTS, withClaims((claims) => { claims.htm = "POST"; })) },
  "session.htu": { run: (t) => t.send("GET", EVENTS, withClaims((claims) => { claims.htu = `${EVENTS}?wait=1`; })) },
  "session.iat_window": { run: (t) => t.send("GET", EVENTS, withClaims((claims) => { claims.iat = Number(claims.iat) - 120; })) },
  "session.jti_reused": {
    run: async (t) => {
      const jwt = await t.forger.sessionJwt("GET", EVENTS);
      await sendTwice(t, { session: false, headers: { "Poppy-Session": jwt } }, { session: false, headers: { "Poppy-Session": jwt } });
    },
  },
  "session.ath_without_token": { run: (t) => t.send("GET", EVENTS, withClaims((claims) => { claims.ath = "fUHyO2r2Z3DZ53EsNrWBb0xWXoaNy59IiKCAqksmQEo"; })) },
  "session.sub_changed": {
    run: async (t) => {
      const other = await t.forger.otherKey();
      await sendTwice(t, {}, { session: { sub: `usr_${token()}`, key: other } });
    },
  },
  "session.sid_reused": { knobs: { sessionEnded: "once" }, run: (t) => sendTwice(t, {}, {}) },
  "session.kid_thumbprint": { run: (t) => t.send("GET", EVENTS, { session: { header: (header) => { header.kid = "not-the-thumbprint"; } } }) },
  "session.signature": {
    run: async (t) => t.send("GET", EVENTS, { session: { signSessionWith: (await t.forger.otherKey()).privateKey } }),
  },
  "session.after_delegation_exp": {
    run: (t) => t.send("GET", EVENTS, {
      session: {
        delegationClaims: (claims) => { claims.exp = Math.floor(t.clock.now() / 1000) + 30; },
        claims: (claims) => { claims.iat = Number(claims.iat) + 45; },
      },
    }),
  },
  "session.new_after_invalid": { knobs: { invalidSession: true }, run: (t) => sendTwice(t, {}, { session: { sid: token() } }) },
  "session.restart_twice": {
    knobs: { sessionEnded: "always" },
    run: async (t) => {
      for (let attempt = 0; attempt < 3; attempt++) await t.send("GET", EVENTS, { session: { sid: token() } });
    },
  },
  "session.to_other_destination": { run: (t) => t.send("GET", "https://cdn.mock.test/logo.png", { session: false, version: null, headers: { "Poppy-Session": "x" } }) },
  "session.after_redirect": {
    knobs: { redirectFromEndpoint: true },
    run: async (t) => {
      const answer = await t.send("GET", EVENTS);
      const location = answer.type === "answered" ? answer.headers.get("location") : null;
      if (!location) throw new Error("no redirect");
      await t.send("GET", location, { session: false, version: null, headers: { "Poppy-Session": "x" } });
    },
  },
  "delegation.missing": { run: (t) => t.send("GET", EVENTS, { session: { header: (header) => { delete header.poppy_dlg; } } }) },
  "delegation.typ": { run: (t) => t.send("GET", EVENTS, { session: { delegationHeader: (header) => { header.typ = "JWT"; } } }) },
  "delegation.alg": { run: (t) => t.send("GET", EVENTS, { session: { delegationHeader: (header) => { header.alg = "HS256"; } } }) },
  "delegation.kid_unknown": { run: (t) => t.send("GET", EVENTS, { session: { delegationHeader: (header) => { header.kid = "unknown-root-key"; } } }) },
  "delegation.signature": { run: (t) => t.send("GET", EVENTS, { session: { signDelegationWith: t.forger.otherRootKey } }) },
  "delegation.iss": { run: (t) => t.send("GET", EVENTS, { session: { delegationClaims: (claims) => { claims.iss = "https://evil.test/poppy/agent.json"; } } }) },
  "delegation.lifetime": {
    run: (t) => t.send("GET", EVENTS, {
      session: {
        delegationClaims: (claims) => {
          const nowS = Math.floor(t.clock.now() / 1000);
          claims.iat = nowS - 3_600;
          claims.exp = nowS + 86_400;
        },
      },
    }),
  },
  "delegation.expired": {
    run: (t) => t.send("GET", EVENTS, {
      session: {
        delegationClaims: (claims) => {
          const nowS = Math.floor(t.clock.now() / 1000);
          claims.iat = nowS - 7_200;
          claims.exp = nowS - 60;
        },
      },
    }),
  },
  "delegation.private_key": {
    run: (t) => t.send("GET", EVENTS, {
      session: { delegationClaims: (claims) => { (claims.cnf as { jwk: Record<string, unknown> }).jwk.d = "private-member"; } },
    }),
  },
  "delegation.user_data": { run: (t) => t.send("GET", EVENTS, { session: { delegationClaims: (claims) => { claims.sub = "usr_someone"; } } }) },
  "key.two_users": { run: (t) => sendTwice(t, {}, { session: { sid: token(), sub: `usr_${token()}` } }) },
  "version.missing": { run: (t) => t.send("GET", EVENTS, { version: null }) },
  "version.changed_in_session": { run: (t) => sendTwice(t, {}, { version: "1.1" }) },
  "version.resend_unchanged": { knobs: { versionUnsupported: true }, run: (t) => sendTwice(t, {}, { session: { sid: token() } }) },
  "extensions.changed_in_session": { run: (t) => sendTwice(t, {}, { extensions: "\"example.com/gift-wrap\";v=\"1\"" }) },
  "extensions.undeclared": { run: (t) => t.send("GET", EVENTS, { extensions: "\"operations\";v=\"3\"" }) },
  "discovery.poppy_header": { run: (t) => t.send("GET", "https://mock.test/.well-known/poppy.json", { session: false, version: "1.0" }) },
  "api_document.poppy_header": { run: (t) => t.send("GET", "https://api.mock.test/openapi.json") },
  "secret.in_url": {
    run: async (t) => t.send("GET", `${EVENTS}?session=${await t.forger.sessionJwt("GET", EVENTS)}`),
  },
  "retry_after.ignored": { knobs: { rateLimit: 120 }, run: (t) => sendTwice(t, {}, {}) },
  "request_id.format": { run: (t) => t.send("POST", ENDPOINT, { body: { id: "not a valid id!", message: message() } }) },
  "request_id.reused": {
    run: async (t) => {
      const id = `msg_${token()}`;
      await t.send("POST", ENDPOINT, { body: { id, message: message("first") } });
      await t.send("POST", ENDPOINT, { body: { id, message: message("second") } });
    },
  },
  "request.not_ordered": {
    run: async (t) => {
      const conversation = await t.start();
      t.mock.knobs.dropAfterAccept = "once";
      await t.send("POST", conversationUrl(conversation, "messages"), { body: { id: `msg_${token()}`, message: message("one") } });
      await t.send("POST", conversationUrl(conversation, "messages"), { body: { id: `msg_${token()}`, message: message("two") } });
    },
  },
  "message.empty": { run: (t) => t.send("POST", ENDPOINT, { body: { id: `msg_${token()}`, message: { author: { type: "agent" } } } }) },
  "message.id_or_role": { run: (t) => t.send("POST", ENDPOINT, { body: { id: `msg_${token()}`, message: { ...message(), role: "user" } } }) },
  "message.author_human": { run: (t) => t.send("POST", ENDPOINT, { body: { id: `msg_${token()}`, message: { author: { type: "human" }, text: "Hi" } } }) },
  "read.wait_format": { run: async (t) => t.send("GET", `${conversationUrl(await t.start(), "events")}?wait=1.5`) },
  "read.cursor_invented": { run: async (t) => t.send("GET", `${conversationUrl(await t.start(), "events")}?cursor=evt_invented`) },
  "read.unbounded": {
    knobs: { workingStuck: true },
    run: async (t) => {
      const url = `${conversationUrl(await t.start(), "events")}?wait=0`;
      for (let read = 0; read <= UNBOUNDED_READS; read++) await t.send("GET", url);
    },
  },
  "close.while_working": {
    knobs: { workingStuck: true },
    run: async (t) => t.send("POST", conversationUrl(await t.start(), "close"), { body: { id: `cls_${token()}` } }),
  },
};

describe("Mock Company violation catalogue", () => {
  for (const id of VIOLATION_IDS) {
    it(`records exactly ${id} for its tamper`, async () => {
      const tamper = TAMPERS[id];
      const target = await kit(tamper.knobs);
      await tamper.run(target);
      declared = [id];
    });
  }

  it("has a tamper for every violation id", () => {
    mock = createMockCompany({ resolveAgent: resolveNoAgent });
    expect(Object.keys(TAMPERS).sort()).toEqual([...VIOLATION_IDS].sort());
  });
});

describe("violation helpers", () => {
  it("fail on an undeclared violation and on a missing declared one", async () => {
    const target = await kit();
    expect(() => expectViolations(mock, ["discovery.poppy_header"])).toThrow(/expected the violations/);
    await TAMPERS["discovery.poppy_header"].run(target);
    expect(() => expectNoViolations(mock)).toThrow(/discovery.poppy_header/);
    declared = ["discovery.poppy_header"];
  });
});
