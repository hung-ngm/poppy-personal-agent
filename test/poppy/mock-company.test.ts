import { createHash } from "node:crypto";
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, SignJWT } from "jose";
import type { JWK } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { createSafeFetch } from "../../server/utils/poppy/fetch";
import type { HttpMethod, SafeAnswer, SafeRequest } from "../../server/utils/poppy/fetch";
import { createMockCompany, expectNoViolations, expectViolations } from "./mock-company";
import type { MockCompany, ResolveAgent } from "./mock-company";
import { DEFAULT_REPLY, UNBOUNDED_READS } from "./mock-company/conversations";
import type { MockKnobs } from "./mock-company/knobs";
import { AUTH_VIOLATION_IDS, SESSION_VIOLATION_IDS } from "./mock-company/violations";
import type { AUTH_VIOLATIONS, ViolationId } from "./mock-company/violations";
import { fakeClock } from "./helpers/clock";
import type { FakeClock } from "./helpers/clock";
import { resolveNoAgent } from "./helpers/deps";
import { generateRootKey } from "./helpers/env";
import { createForger, FORGED_CLIENT_ID, token } from "./helpers/forge";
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

const TAMPERS: Partial<Record<ViolationId, Tamper>> = {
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
  "extensions.undeclared": { run: (t) => t.send("GET", EVENTS, { extensions: "\"example.com/undeclared\";v=\"1\"" }) },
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
  for (const id of SESSION_VIOLATION_IDS) {
    it(`records exactly ${id} for its tamper`, async () => {
      const tamper = TAMPERS[id]!;
      const target = await kit(tamper.knobs);
      await tamper.run(target);
      declared = [id];
    });
  }

  it("has a tamper for every violation id", () => {
    mock = createMockCompany({ resolveAgent: resolveNoAgent });
    expect(Object.keys(TAMPERS).sort()).toEqual([...SESSION_VIOLATION_IDS].sort());
  });
});

describe("violation helpers", () => {
  it("fail on an undeclared violation and on a missing declared one", async () => {
    const target = await kit();
    expect(() => expectViolations(mock, ["discovery.poppy_header"])).toThrow(/expected the violations/);
    await TAMPERS["discovery.poppy_header"]!.run(target);
    expect(() => expectNoViolations(mock)).toThrow(/discovery.poppy_header/);
    declared = ["discovery.poppy_header"];
  });
});

const ISSUER = "https://auth.mock.test";
const REDIRECT_URI = "https://agent.test/poppy/callback";
const ORDERS = "https://api.mock.test/shop/orders";
const PAR = `${ISSUER}/oauth/par`;
const AUTHORIZE = `${ISSUER}/oauth/authorize`;
const TOKEN = `${ISSUER}/oauth/token`;
const REVOKE = `${ISSUER}/oauth/revoke`;

type ProofKey = { privateKey: CryptoKey; publicJwk: JWK };
type ProofOptions = { nonce?: string; ath?: string; header?: (header: Record<string, unknown>) => void };
type AssertionPatch = (claims: Record<string, unknown>) => void;
type Grant = { access_token: string; refresh_token: string; token_type: string; scope: string; expires_in: number };

type AuthKit = Kit & {
  dpopKey(): Promise<ProofKey>;
  proof(key: ProofKey, method: string, url: string, options?: ProofOptions): Promise<string>;
  assertion(patch?: AssertionPatch): Promise<string>;
  post(url: string, fields: Record<string, string>, headers?: Record<string, string>): Promise<{ status: number; headers: Headers; json: Record<string, unknown> }>;
  clientFields(patch?: AssertionPatch): Promise<Record<string, string>>;
  authorizationUrl(key: ProofKey | null, fields?: Record<string, string>): Promise<{ url: string; verifier: string; state: string }>;
  signIn(options?: { key?: ProofKey | null; account?: "personal" | "business"; scope?: string }): Promise<{ grant: Grant; key: ProofKey | null }>;
  callOrders(grant: Grant, key: ProofKey | null, options?: { sid?: string; nonce?: string }): Promise<SafeAnswer>;
};

const sha = (text: string) => createHash("sha256").update(text).digest("base64url");

async function authKit(knobs: Partial<MockKnobs> = {}): Promise<AuthKit> {
  const base = await kit({ issuer: true, ...knobs });
  const rootKey = await generateRootKey();
  const signingKey = await importJWK(rootKey, "ES256");
  const resolveAgent = base.forger.resolveAgent;
  const sessionJwt = base.forger.sessionJwt;
  base.forger.sessionJwt = (method, url, options = {}) => sessionJwt(method, url, {
    ...options,
    claims: (claims) => {
      claims.aud = ISSUER;
      options.claims?.(claims);
    },
  });
  const target = base.mock as { resolveAgent: ResolveAgent };
  target.resolveAgent = async (clientId) => {
    const agent = await resolveAgent(clientId);
    const jwks = agent.jwks as { keys: unknown[] };
    const { d: _d, ...rootPublic } = rootKey;
    return {
      metadata: { ...(agent.metadata as object), client_name: "Test Agent", redirect_uris: [REDIRECT_URI] },
      jwks: { keys: [...jwks.keys, rootPublic] },
    };
  };
  const safeFetch = createSafeFetch({ transport: base.mock.transport, lookup: base.mock.lookup });
  const nowS = () => Math.floor(base.clock.now() / 1000);

  const auth: AuthKit = {
    ...base,
    async dpopKey() {
      const { privateKey, publicKey } = await generateKeyPair("ES256");
      const { kty, crv, x, y } = await exportJWK(publicKey);
      return { privateKey, publicJwk: { kty, crv, x, y } };
    },
    async proof(key, method, url, options = {}) {
      const parsed = new URL(url);
      const header: Record<string, unknown> = { typ: "dpop+jwt", alg: "ES256", jwk: key.publicJwk };
      options.header?.(header);
      return new SignJWT({
        htm: method,
        htu: `${parsed.origin}${parsed.pathname}`,
        iat: nowS(),
        jti: token(),
        ...(options.nonce === undefined ? {} : { nonce: options.nonce }),
        ...(options.ath === undefined ? {} : { ath: options.ath }),
      }).setProtectedHeader(header as { alg: string }).sign(key.privateKey);
    },
    async assertion(patch) {
      const claims: Record<string, unknown> = { iss: FORGED_CLIENT_ID, sub: FORGED_CLIENT_ID, aud: ISSUER, iat: nowS(), exp: nowS() + 60, jti: token() };
      patch?.(claims);
      return new SignJWT(claims).setProtectedHeader({ alg: "ES256", typ: "JWT", kid: rootKey.kid }).sign(signingKey);
    },
    async post(url, fields, headers = {}) {
      const answer = await safeFetch({
        method: "POST",
        url: new URL(url),
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams(fields).toString(),
        timeoutMs: 5_000,
        maxBytes: 100_000,
      });
      if (answer.type !== "answered") throw new Error(`no answer: ${answer.type}`);
      return { status: answer.status, headers: answer.headers, json: JSON.parse(answer.body || "{}") as Record<string, unknown> };
    },
    async clientFields(patch) {
      return {
        client_id: FORGED_CLIENT_ID,
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: await auth.assertion(patch),
      };
    },
    async authorizationUrl(key, fields = {}) {
      const verifier = token() + token();
      const state = token();
      const request = {
        response_type: "code",
        client_id: FORGED_CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        scope: "orders:read",
        state,
        code_challenge: sha(verifier),
        code_challenge_method: "S256",
        prompt: "consent",
        ...fields,
      };
      if (base.mock.knobs.par === "off") {
        const url = new URL(AUTHORIZE);
        for (const [name, value] of Object.entries(request)) url.searchParams.set(name, value);
        if (key) url.searchParams.set("dpop_jkt", await calculateJwkThumbprint(key.publicJwk, "sha256"));
        return { url: url.href, verifier, state };
      }
      const headers = key ? { DPoP: await auth.proof(key, "POST", PAR) } : undefined;
      const pushed = await auth.post(PAR, { ...request, ...(await auth.clientFields()) }, headers);
      if (pushed.status !== 201) throw new Error(`PAR answered ${pushed.status} ${JSON.stringify(pushed.json)}`);
      const url = new URL(AUTHORIZE);
      url.searchParams.set("client_id", FORGED_CLIENT_ID);
      url.searchParams.set("request_uri", String(pushed.json.request_uri));
      return { url: url.href, verifier, state };
    },
    async signIn(options = {}) {
      const key = options.key === undefined ? await auth.dpopKey() : options.key;
      const { url, verifier } = await auth.authorizationUrl(key, options.scope ? { scope: options.scope } : {});
      const location = new URL(await base.mock.auth.approve(url, { decision: "approve", account: options.account ?? "personal" }));
      const headers = key ? { DPoP: await auth.proof(key, "POST", TOKEN) } : undefined;
      const answer = await auth.post(TOKEN, {
        grant_type: "authorization_code",
        code: location.searchParams.get("code") ?? "",
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        ...(await auth.clientFields()),
      }, headers);
      if (answer.status !== 200) throw new Error(`token answered ${answer.status} ${JSON.stringify(answer.json)}`);
      return { grant: answer.json as unknown as Grant, key };
    },
    async callOrders(grant, key, options = {}) {
      const ath = sha(grant.access_token);
      const headers: Record<string, string> = {
        "Authorization": `${grant.token_type} ${grant.access_token}`,
        "Poppy-Session": await base.forger.sessionJwt("GET", ORDERS, { sid: options.sid, claims: (claims) => { claims.ath = ath; } }),
        "Poppy-Version": "1.0",
      };
      if (key) headers.DPoP = await auth.proof(key, "GET", ORDERS, { ath, nonce: options.nonce });
      return safeFetch({ method: "GET", url: new URL(ORDERS), headers, timeoutMs: 5_000, maxBytes: 100_000 });
    },
  };
  return auth;
}

const bodyOf = (answer: SafeAnswer) => (answer.type === "answered" ? JSON.parse(answer.body || "{}") as Record<string, unknown> : {});
const statusOf = (answer: SafeAnswer) => (answer.type === "answered" ? answer.status : answer.type);

describe("Mock Company authorization server", () => {
  it("lists the endpoints the knobs turn on", async () => {
    const full = await authKit();
    expect(await full.sendJson("GET", `${ISSUER}/.well-known/oauth-authorization-server`, { session: false, version: null })).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: AUTHORIZE,
      token_endpoint: TOKEN,
      revocation_endpoint: REVOKE,
      pushed_authorization_request_endpoint: PAR,
      dpop_signing_alg_values_supported: ["ES256"],
      grant_types_supported: ["authorization_code", "refresh_token"],
    });
    const bare = await authKit({ par: "off", dpop: "off" });
    const metadata = await bare.sendJson("GET", `${ISSUER}/.well-known/oauth-authorization-server`, { session: false, version: null });
    expect(metadata).not.toHaveProperty("pushed_authorization_request_endpoint");
    expect(metadata).not.toHaveProperty("dpop_signing_alg_values_supported");
    const strict = await authKit({ par: "required" });
    expect(await strict.sendJson("GET", `${ISSUER}/.well-known/oauth-authorization-server`, { session: false, version: null }))
      .toMatchObject({ require_pushed_authorization_requests: true });
  });

  it("shows a consent page with no password field", async () => {
    const t = await authKit();
    const { url } = await t.authorizationUrl(await t.dpopKey());
    const page = await t.send("GET", url, { session: false, version: null });
    const html = page.type === "answered" ? page.body : "";
    expect(html).toContain("Continue only if you just asked Test Agent to sign in.");
    expect(html).toContain("orders:read");
    for (const label of ["Approve as personal", "Approve as business", "Deny"]) expect(html).toContain(label);
    expect(html).not.toMatch(/type="password"/);
  });

  it("signs in with PAR and DPoP and serves the account's orders", async () => {
    const t = await authKit();
    const { grant, key } = await t.signIn();
    expect(grant).toMatchObject({ token_type: "DPoP", scope: "orders:read" });
    expect(grant.access_token).toMatch(/^mock_at_/);
    expect(grant.refresh_token).toMatch(/^mock_rt_/);
    const answer = await t.callOrders(grant, key);
    expect(statusOf(answer)).toBe(200);
    expect(bodyOf(answer)).toMatchObject({ account: "personal", orders: [{ id: "ord-1" }] });
    expect(t.mock.auth.counts()).toMatchObject({ par: 1, token: 1, refresh: 0, revoke: 0 });
  });

  it("signs in without PAR and issues Bearer tokens without DPoP", async () => {
    const t = await authKit({ par: "off", dpop: "off" });
    const { grant } = await t.signIn({ key: null, account: "business" });
    expect(grant.token_type).toBe("Bearer");
    expect(bodyOf(await t.callOrders(grant, null))).toMatchObject({ account: "business" });
  });

  it("redirects a denial with state and iss", async () => {
    const t = await authKit();
    const { url, state } = await t.authorizationUrl(await t.dpopKey());
    const location = new URL(await t.mock.auth.approve(url, { decision: "deny" }));
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT_URI);
    expect(Object.fromEntries(location.searchParams)).toEqual({ error: "access_denied", state, iss: ISSUER });
  });

  it("grants only the scopes the User keeps", async () => {
    const t = await authKit();
    const key = await t.dpopKey();
    const { url, verifier } = await t.authorizationUrl(key, { scope: "orders:read orders:write" });
    const location = new URL(await t.mock.auth.approve(url, { decision: "approve", account: "personal", grant: ["orders:read"] }));
    const answer = await t.post(TOKEN, {
      grant_type: "authorization_code",
      code: location.searchParams.get("code")!,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
      ...(await t.clientFields()),
    }, { DPoP: await t.proof(key, "POST", TOKEN) });
    expect(answer.json.scope).toBe("orders:read");
  });

  it("answers a missing token with both challenges and a missing scope with 403", async () => {
    const t = await authKit();
    const signedOut = await t.send("GET", ORDERS);
    expect(signedOut.type === "answered" && [signedOut.status, signedOut.headers.get("www-authenticate")])
      .toEqual([401, "Bearer scope=\"orders:read\", DPoP scope=\"orders:read\", algs=\"ES256\""]);
    const { grant, key } = await t.signIn();
    const ath = sha(grant.access_token);
    const note = await t.send("POST", "https://api.mock.test/shop/orders/ord-1/note", {
      body: { note: "gift" },
      session: { claims: (claims) => { claims.ath = ath; } },
      headers: { Authorization: `DPoP ${grant.access_token}`, DPoP: await t.proof(key!, "POST", "https://api.mock.test/shop/orders/ord-1/note", { ath }) },
    });
    expect(note.type === "answered" && [note.status, note.headers.get("www-authenticate")])
      .toEqual([403, "DPoP error=\"insufficient_scope\", scope=\"orders:write\""]);
  });

  it("asks for a nonce at the token endpoint and the API in nonce mode", async () => {
    const t = await authKit({ dpop: "nonce", par: "off" });
    const key = await t.dpopKey();
    const { url, verifier } = await t.authorizationUrl(key);
    const location = new URL(await t.mock.auth.approve(url, { decision: "approve", account: "personal" }));
    const fields = { grant_type: "authorization_code", code: location.searchParams.get("code")!, redirect_uri: REDIRECT_URI, code_verifier: verifier };
    const first = await t.post(TOKEN, { ...fields, ...(await t.clientFields()) }, { DPoP: await t.proof(key, "POST", TOKEN) });
    expect([first.status, first.json.error]).toEqual([400, "use_dpop_nonce"]);
    const nonce = first.headers.get("dpop-nonce")!;
    const second = await t.post(TOKEN, { ...fields, ...(await t.clientFields()) }, { DPoP: await t.proof(key, "POST", TOKEN, { nonce }) });
    expect(second.status).toBe(200);
    const grant = second.json as unknown as Grant;
    const withoutNonce = await t.callOrders(grant, key);
    expect(withoutNonce.type === "answered" && [withoutNonce.status, withoutNonce.headers.get("www-authenticate"), withoutNonce.headers.get("dpop-nonce")])
      .toEqual([401, "DPoP error=\"use_dpop_nonce\", algs=\"ES256\"", nonce]);
    expect(statusOf(await t.callOrders(grant, key, { nonce }))).toBe(200);
  });

  it("expires a code after two minutes", async () => {
    const t = await authKit();
    const key = await t.dpopKey();
    const { url, verifier } = await t.authorizationUrl(key);
    const location = new URL(await t.mock.auth.approve(url, { decision: "approve", account: "personal" }));
    t.clock.advance(120_001);
    const answer = await t.post(TOKEN, {
      grant_type: "authorization_code",
      code: location.searchParams.get("code")!,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
      ...(await t.clientFields()),
    }, { DPoP: await t.proof(key, "POST", TOKEN) });
    expect(answer.json.error).toBe("invalid_grant");
  });

  it("revokes a refresh token and the access tokens under it, with the hint and no proof", async () => {
    const t = await authKit();
    const { grant, key } = await t.signIn();
    const answer = await t.post(REVOKE, { token: grant.refresh_token, token_type_hint: "refresh_token", ...(await t.clientFields()) });
    expect(answer.status).toBe(200);
    expect(t.mock.auth.isRevoked(grant.refresh_token)).toBe(true);
    expect(statusOf(await t.callOrders(grant, key))).toBe(401);
  });

  it("rotates refresh tokens when asked and keeps them otherwise", async () => {
    const t = await authKit({ rotateRefreshTokens: true, accessTokenTtlSeconds: 60 });
    const { grant, key } = await t.signIn();
    const refresh = async (refreshToken: string) => t.post(TOKEN, { grant_type: "refresh_token", refresh_token: refreshToken, ...(await t.clientFields()) }, { DPoP: await t.proof(key!, "POST", TOKEN) });
    const rotated = await refresh(grant.refresh_token);
    expect(rotated.status).toBe(200);
    expect(rotated.json.refresh_token).not.toBe(grant.refresh_token);
    expect(t.mock.auth.liveRefreshTokens()).toEqual([rotated.json.refresh_token]);

    const kept = await authKit({ accessTokenTtlSeconds: 60 });
    const signedIn = await kept.signIn();
    const answer = await kept.post(TOKEN, { grant_type: "refresh_token", refresh_token: signedIn.grant.refresh_token, ...(await kept.clientFields()) }, { DPoP: await kept.proof(signedIn.key!, "POST", TOKEN) });
    expect(answer.status).toBe(200);
    expect(answer.json).not.toHaveProperty("refresh_token");
  });

  it("refuses a refresh signed by another key once the harness swaps it, without a violation", async () => {
    const t = await authKit({ breaks: ["changed_dpop_key_at_refresh"] });
    const { grant, key } = await t.signIn();
    t.mock.auth.swapDpopKeyFor(grant.refresh_token);
    const answer = await t.post(TOKEN, { grant_type: "refresh_token", refresh_token: grant.refresh_token, ...(await t.clientFields()) }, { DPoP: await t.proof(key!, "POST", TOKEN) });
    expect(answer.json.error).toBe("invalid_grant");
  });

  it("answers session_ended when one Session carries a second account", async () => {
    const t = await authKit();
    const personal = await t.signIn({ account: "personal" });
    const business = await t.signIn({ account: "business" });
    const sid = token();
    expect(statusOf(await t.callOrders(personal.grant, personal.key, { sid }))).toBe(200);
    const second = await t.callOrders(business.grant, business.key, { sid });
    expect([statusOf(second), bodyOf(second).error]).toEqual([400, "session_ended"]);
    declared = ["session.two_accounts"];
  });

  it("adds an authorization event and challenge to a message that needs the account", async () => {
    const t = await authKit({ authorizationEvent: true });
    const answer = await t.send("POST", `${ENDPOINT}?wait=1`, { body: { id: `msg_${token()}`, message: message("Where is my order?") } });
    expect(answer.type === "answered" && answer.headers.get("www-authenticate")).toBe("DPoP error=\"insufficient_scope\", scope=\"orders:read\"");
    expect(answer.type === "answered" && answer.body).toContain("\"authorization\"");
  });

  it("redirects with another issuer under wrong_iss", async () => {
    const t = await authKit({ breaks: ["wrong_iss"] });
    const { url } = await t.authorizationUrl(await t.dpopKey());
    const location = new URL(await t.mock.auth.approve(url, { decision: "approve", account: "personal" }));
    expect(location.searchParams.get("iss")).toBe(`${ISSUER}/other-issuer`);
  });

  it("redirects with invalid_request under missing_prompt_consent", async () => {
    const t = await authKit({ breaks: ["missing_prompt_consent"] });
    const { url } = await t.authorizationUrl(await t.dpopKey());
    const location = new URL(await t.mock.auth.approve(url, { decision: "approve", account: "personal" }));
    expect(location.searchParams.get("error")).toBe("invalid_request");
  });

  it("shows an error page and never redirects under redirect_uri_mismatch", async () => {
    const t = await authKit({ breaks: ["redirect_uri_mismatch"] });
    const { url } = await t.authorizationUrl(await t.dpopKey());
    await expect(t.mock.auth.approve(url, { decision: "approve", account: "personal" })).rejects.toThrow(/answered 400/);
  });

  it("answers the first token request with use_dpop_nonce under replayed_assertion_jti", async () => {
    const t = await authKit({ breaks: ["replayed_assertion_jti"] });
    const key = await t.dpopKey();
    const { url, verifier } = await t.authorizationUrl(key);
    const location = new URL(await t.mock.auth.approve(url, { decision: "approve", account: "personal" }));
    const fields = { grant_type: "authorization_code", code: location.searchParams.get("code")!, redirect_uri: REDIRECT_URI, code_verifier: verifier };
    const first = await t.post(TOKEN, { ...fields, ...(await t.clientFields()) }, { DPoP: await t.proof(key, "POST", TOKEN) });
    expect(first.json.error).toBe("use_dpop_nonce");
    const nonce = first.headers.get("dpop-nonce")!;
    const second = await t.post(TOKEN, { ...fields, ...(await t.clientFields()) }, { DPoP: await t.proof(key, "POST", TOKEN, { nonce }) });
    expect(second.status).toBe(200);
  });

  type AuthTamper = { knobs?: Partial<MockKnobs>; run(t: AuthKit): Promise<void> };

  const exchange = async (t: AuthKit, patch: { fields?: Record<string, string>; assertion?: AssertionPatch; proof?: ProofOptions } = {}) => {
    const key = await t.dpopKey();
    const { url, verifier } = await t.authorizationUrl(key);
    const location = new URL(await t.mock.auth.approve(url, { decision: "approve", account: "personal" }));
    return t.post(TOKEN, {
      grant_type: "authorization_code",
      code: location.searchParams.get("code")!,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
      ...(await t.clientFields(patch.assertion)),
      ...patch.fields,
    }, { DPoP: await t.proof(key, "POST", TOKEN, patch.proof) });
  };

  const AUTH_TAMPERS: Record<keyof typeof AUTH_VIOLATIONS, AuthTamper> = {
    "client_assertion.invalid": { run: async (t) => void await exchange(t, { assertion: (claims) => { claims.iss = "https://other.test/agent.json"; } }) },
    "client_assertion.aud": { run: async (t) => void await exchange(t, { assertion: (claims) => { claims.aud = [ISSUER]; } }) },
    "client_assertion.lifetime": { run: async (t) => void await exchange(t, { assertion: (claims) => { claims.exp = Number(claims.iat) + 301; } }) },
    "client_assertion.jti_reused": {
      run: async (t) => {
        const fields = await t.clientFields();
        await t.post(REVOKE, { token: "mock_rt_unknown", token_type_hint: "refresh_token", ...fields });
        await t.post(REVOKE, { token: "mock_rt_unknown", token_type_hint: "refresh_token", ...fields });
      },
    },
    "dpop.invalid": { run: async (t) => void await exchange(t, { proof: { header: (header) => { header.typ = "JWT"; } } }) },
    "dpop.jti_reused": {
      run: async (t) => {
        const key = await t.dpopKey();
        const proof = await t.proof(key, "POST", PAR);
        const request = { response_type: "code", client_id: FORGED_CLIENT_ID, redirect_uri: REDIRECT_URI, scope: "orders:read", state: "s", code_challenge: sha("v"), code_challenge_method: "S256", prompt: "consent" };
        await t.post(PAR, { ...request, ...(await t.clientFields()) }, { DPoP: proof });
        await t.post(PAR, { ...request, ...(await t.clientFields()) }, { DPoP: proof });
      },
    },
    "dpop.ath": {
      run: async (t) => {
        const { grant, key } = await t.signIn();
        await t.send("GET", ORDERS, {
          session: { claims: (claims) => { claims.ath = sha(grant.access_token); } },
          headers: { Authorization: `DPoP ${grant.access_token}`, DPoP: await t.proof(key!, "GET", ORDERS) },
        });
      },
    },
    "authorize.pkce": { knobs: { par: "off" }, run: async (t) => void await t.send("GET", (await t.authorizationUrl(null, { code_challenge_method: "plain" })).url, { session: false, version: null }) },
    "authorize.prompt_missing": { knobs: { par: "off" }, run: async (t) => void await t.send("GET", (await t.authorizationUrl(null, { prompt: "login" })).url, { session: false, version: null }) },
    "authorize.redirect_uri": { knobs: { par: "off" }, run: async (t) => void await t.send("GET", (await t.authorizationUrl(null, { redirect_uri: "https://agent.test/elsewhere" })).url, { session: false, version: null }) },
    "authorize.par_required": { knobs: { par: "required" }, run: async (t) => void await t.send("GET", `${AUTHORIZE}?client_id=${encodeURIComponent(FORGED_CLIENT_ID)}`, { session: false, version: null }) },
    "authorize.scope_missing": { knobs: { par: "off" }, run: async (t) => void await t.send("GET", (await t.authorizationUrl(null, { scope: "" })).url, { session: false, version: null }) },
    "token.redirect_uri": { run: async (t) => void await exchange(t, { fields: { redirect_uri: "https://agent.test/elsewhere" } }) },
    "token.pkce_mismatch": { run: async (t) => void await exchange(t, { fields: { code_verifier: "wrong" } }) },
    "code.replayed": {
      run: async (t) => {
        const key = await t.dpopKey();
        const { url, verifier } = await t.authorizationUrl(key);
        const code = new URL(await t.mock.auth.approve(url, { decision: "approve", account: "personal" })).searchParams.get("code")!;
        const send = async () => t.post(TOKEN, { grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, code_verifier: verifier, ...(await t.clientFields()) }, { DPoP: await t.proof(key, "POST", TOKEN) });
        const first = await send();
        const grant = first.json as unknown as Grant;
        expect((await send()).json.error).toBe("invalid_grant");
        expect(t.mock.auth.counts().replays).toBe(1);
        expect(t.mock.auth.isRevoked(grant.refresh_token)).toBe(true);
      },
    },
    "refresh.reused": {
      knobs: { rotateRefreshTokens: true, reuseDetection: true },
      run: async (t) => {
        const { grant, key } = await t.signIn();
        const refresh = async () => t.post(TOKEN, { grant_type: "refresh_token", refresh_token: grant.refresh_token, ...(await t.clientFields()) }, { DPoP: await t.proof(key!, "POST", TOKEN) });
        await refresh();
        expect((await refresh()).json.error).toBe("invalid_grant");
        expect(t.mock.auth.liveRefreshTokens()).toEqual([]);
      },
    },
    "refresh.key_changed": {
      run: async (t) => {
        const { grant } = await t.signIn();
        const other = await t.dpopKey();
        await t.post(TOKEN, { grant_type: "refresh_token", refresh_token: grant.refresh_token, ...(await t.clientFields()) }, { DPoP: await t.proof(other, "POST", TOKEN) });
      },
    },
    "revoke.dpop_proof": {
      run: async (t) => void await t.post(REVOKE, { token: "mock_rt_unknown", token_type_hint: "refresh_token", ...(await t.clientFields()) }, { DPoP: await t.proof(await t.dpopKey(), "POST", REVOKE) }),
    },
    "revoke.hint": { run: async (t) => void await t.post(REVOKE, { token: "mock_rt_unknown", ...(await t.clientFields()) }) },
    "resource.scheme": {
      run: async (t) => {
        const { grant, key } = await t.signIn();
        await t.callOrders({ ...grant, token_type: "Bearer" }, key);
      },
    },
    "session.ath": {
      run: async (t) => {
        const { grant, key } = await t.signIn();
        await t.send("GET", ORDERS, { headers: { Authorization: `DPoP ${grant.access_token}`, DPoP: await t.proof(key!, "GET", ORDERS, { ath: sha(grant.access_token) }) } });
      },
    },
    "session.two_accounts": {
      run: async (t) => {
        const personal = await t.signIn({ account: "personal" });
        const business = await t.signIn({ account: "business" });
        const sid = token();
        await t.callOrders(personal.grant, personal.key, { sid });
        await t.callOrders(business.grant, business.key, { sid });
      },
    },
  };

  for (const id of AUTH_VIOLATION_IDS) {
    it(`records exactly ${id} for its tamper`, async () => {
      const tamper = AUTH_TAMPERS[id as keyof typeof AUTH_VIOLATIONS];
      const t = await authKit(tamper.knobs);
      await tamper.run(t);
      declared = [id];
    });
  }

  it("has a tamper for every authorization violation id", () => {
    mock = createMockCompany({ resolveAgent: resolveNoAgent });
    expect(Object.keys(AUTH_TAMPERS).sort()).toEqual([...AUTH_VIOLATION_IDS].sort());
  });
});
