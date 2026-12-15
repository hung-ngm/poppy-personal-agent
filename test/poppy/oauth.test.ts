import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { poppyCompanies, poppyWireLog } from "../../server/db/schema/poppy";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import { createDpopKey } from "../../server/utils/poppy/dpop";
import type { SafeAnswer, SafeFetch, SafeRequest } from "../../server/utils/poppy/fetch";
import {
  CLIENT_ASSERTION_TYPE, clientAssertion, exchangeCode, pushAuthorizationRequest, refreshGrant, revokeRefreshToken,
} from "../../server/utils/poppy/oauth";
import type { OAuthTarget } from "../../server/utils/poppy/oauth";
import { readSignInMetadata } from "../../server/utils/poppy/sign-in";
import { expectNoViolations, expectViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import type { MockKnobs } from "./mock-company/knobs";
import type { ViolationId } from "./mock-company/violations";
import { fakeClock } from "./helpers/clock";
import type { FakeClock } from "./helpers/clock";
import { companyWithAgent, mockFetch } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";

const ISSUER = "https://auth.mock.test";
const TOKEN = `${ISSUER}/oauth/token`;

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
let mock: MockCompany;
let declared: ViolationId[] | undefined;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => {
  if (declared) expectViolations(mock, declared);
  else expectNoViolations(mock);
  declared = undefined;
});

type Setup = { deps: PoppyDeps; clock: FakeClock; alice: string; addedId: string; target: OAuthTarget; intercept(fn: Interceptor): void };
type Interceptor = (request: SafeRequest, send: SafeFetch) => Promise<SafeAnswer>;

async function setup(knobs: Partial<MockKnobs> = {}): Promise<Setup> {
  const clock = fakeClock();
  let interceptor: Interceptor | undefined;
  const made = await companyWithAgent({ knobs: { issuer: true, ...knobs }, clock });
  mock = made.mock;
  const real = mockFetch(mock);
  made.deps.fetch = (request) => (interceptor ? interceptor(request, real) : real(request));
  const deps = made.deps;
  const alice = await insertUser(deps.db, "alice");
  const added = await markAdded(deps, alice, "mock.test");
  const [company] = await deps.db.select().from(poppyCompanies).where(eq(poppyCompanies.id, added.companyId!));
  const meta = readSignInMetadata(company!);
  if ("refused" in meta) throw new Error(meta.refused);
  return {
    deps,
    clock,
    alice,
    addedId: added.id,
    target: { ...meta, company: "mock.test", userId: alice },
    intercept: (fn) => {
      interceptor = fn;
    },
  };
}

const verifierPair = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

async function approvedCode(s: Setup, options: { dpop?: boolean; account?: "personal" | "business" } = {}) {
  const { verifier, challenge } = verifierPair();
  const key = options.dpop === false ? null : await createDpopKey(s.deps, { userId: s.alice, addedCompanyId: s.addedId });
  const pushed = await pushAuthorizationRequest(s.deps, s.target, { scope: "orders:read", state: "state-1", codeChallenge: challenge }, key?.keyId ?? null);
  if (!pushed.ok) throw new Error(pushed.error);
  const url = new URL(s.target.authorizationEndpoint);
  url.searchParams.set("client_id", s.deps.config.clientId);
  url.searchParams.set("request_uri", pushed.value.requestUri);
  const location = new URL(await mock.auth.approve(url.href, { decision: "approve", account: options.account ?? "personal" }));
  return { code: location.searchParams.get("code")!, verifier, keyId: key?.keyId ?? null };
}

const formsTo = (url: string) => mock.requests
  .filter((request) => `https://${request.host}${request.path}` === url && request.method === "POST")
  .map((request) => new URLSearchParams(request.body ?? ""));

describe("clientAssertion", () => {
  it("signs exact claims with aud set to the issuer, never the token endpoint", async () => {
    const s = await setup();
    const assertion = await clientAssertion(s.deps, s.target.issuer);
    expect(decodeProtectedHeader(assertion)).toEqual({ alg: "ES256", typ: "JWT", kid: s.deps.signer.kid });
    const claims = decodeJwt(assertion);
    expect(Object.keys(claims).sort()).toEqual(["aud", "exp", "iat", "iss", "jti", "sub"]);
    const nowS = Math.floor(s.clock.now() / 1000);
    expect(claims).toMatchObject({ iss: s.deps.config.clientId, sub: s.deps.config.clientId, aud: ISSUER, iat: nowS });
    expect(claims.exp! - claims.iat!).toBeLessThanOrEqual(300);
    expect(claims.aud).not.toBe(TOKEN);
  });

  it("makes 1,000 distinct jti values", async () => {
    const s = await setup();
    const jtis = new Set<unknown>();
    for (let index = 0; index < 1_000; index++) jtis.add(decodeJwt(await clientAssertion(s.deps, ISSUER)).jti);
    expect(jtis.size).toBe(1_000);
  });
});

describe("the OAuth calls", () => {
  it("pushes, exchanges, refreshes and revokes against the Mock", async () => {
    const s = await setup({ rotateRefreshTokens: true });
    const { code, verifier, keyId } = await approvedCode(s);
    const exchanged = await exchangeCode(s.deps, s.target, { code, codeVerifier: verifier, dpopKeyId: keyId });
    expect(exchanged).toMatchObject({ ok: true, value: { tokenType: "DPoP", expiresIn: 3_600, scope: ["orders:read"] } });
    if (!exchanged.ok) return;
    expect(exchanged.value.refreshToken).toMatch(/^mock_rt_/);

    const refreshed = await refreshGrant(s.deps, s.target, { refreshToken: exchanged.value.refreshToken!, dpopKeyId: keyId });
    expect(refreshed).toMatchObject({ ok: true, value: { tokenType: "DPoP" } });
    if (!refreshed.ok) return;
    expect(refreshed.value.refreshToken).not.toBe(exchanged.value.refreshToken);

    expect(await revokeRefreshToken(s.deps, s.target, refreshed.value.refreshToken!)).toBe("revoked");
    expect(mock.auth.isRevoked(refreshed.value.refreshToken!)).toBe(true);
    expect(mock.auth.counts()).toMatchObject({ par: 1, token: 2, refresh: 1, revoke: 1 });

    for (const form of [...formsTo(`${ISSUER}/oauth/par`), ...formsTo(TOKEN), ...formsTo(`${ISSUER}/oauth/revoke`)]) {
      expect(form.get("client_id")).toBe(s.deps.config.clientId);
      expect(form.get("client_assertion_type")).toBe(CLIENT_ASSERTION_TYPE);
      expect(decodeJwt(form.get("client_assertion")!).aud).toBe(ISSUER);
    }
    const [par] = formsTo(`${ISSUER}/oauth/par`);
    expect(Object.fromEntries([...par!].filter(([name]) => !name.startsWith("client_assertion")))).toEqual({
      response_type: "code",
      client_id: s.deps.config.clientId,
      redirect_uri: s.deps.config.redirectUri,
      scope: "orders:read",
      state: "state-1",
      code_challenge: expect.any(String),
      code_challenge_method: "S256",
      prompt: "consent",
    });
    const revoke = mock.requests.find((request) => request.path === "/oauth/revoke")!;
    expect(revoke.headers).not.toHaveProperty("dpop");
    expect(formsTo(`${ISSUER}/oauth/revoke`)[0]!.get("token_type_hint")).toBe("refresh_token");
  });

  it("keeps Bearer and sends no proof when the issuer lists no ES256", async () => {
    const s = await setup({ dpop: "off" });
    const { code, verifier } = await approvedCode(s, { dpop: true });
    const exchanged = await exchangeCode(s.deps, s.target, { code, codeVerifier: verifier, dpopKeyId: "pky_ignored" });
    expect(exchanged).toMatchObject({ ok: true, value: { tokenType: "Bearer" } });
    expect(mock.requests.filter((request) => request.headers.dpop !== undefined)).toEqual([]);
  });

  it("resends once with a new assertion and proof under replayed_assertion_jti", async () => {
    const s = await setup({ breaks: ["replayed_assertion_jti"] });
    const { code, verifier, keyId } = await approvedCode(s);
    const exchanged = await exchangeCode(s.deps, s.target, { code, codeVerifier: verifier, dpopKeyId: keyId });
    expect(exchanged.ok).toBe(true);
    const tokenRequests = mock.requests.filter((request) => request.path === "/oauth/token");
    expect(tokenRequests).toHaveLength(2);
    const [first, second] = formsTo(TOKEN);
    expect(decodeJwt(first!.get("client_assertion")!).jti).not.toBe(decodeJwt(second!.get("client_assertion")!).jti);
    expect(decodeJwt(tokenRequests[0]!.headers.dpop!).jti).not.toBe(decodeJwt(tokenRequests[1]!.headers.dpop!).jti);
    expect(decodeJwt(tokenRequests[1]!.headers.dpop!).nonce).toMatch(/^nonce_/);
  });

  it("resends once with the nonce after use_dpop_nonce at PAR and at the token endpoint", async () => {
    const s = await setup({ dpop: "nonce" });
    const { code, verifier, keyId } = await approvedCode(s);
    expect((await exchangeCode(s.deps, s.target, { code, codeVerifier: verifier, dpopKeyId: keyId })).ok).toBe(true);
    const nonces = (path: string) => mock.requests.filter((request) => request.path === path).map((request) => ({
      status: request.status,
      nonce: decodeJwt(request.headers.dpop!).nonce,
    }));
    const [refused, pushed] = nonces("/oauth/par");
    expect(nonces("/oauth/par")).toHaveLength(2);
    expect([refused!.status, pushed!.status]).toEqual([400, 201]);
    expect(pushed!.nonce).toMatch(/^nonce_/);
    expect(refused!.nonce).not.toBe(pushed!.nonce);
    expect(nonces("/oauth/token")).toEqual([{ status: 200, nonce: expect.stringMatching(/^nonce_/) }]);
  });

  it("never resends an exchange after a timeout", async () => {
    const s = await setup();
    const { code, verifier, keyId } = await approvedCode(s);
    s.intercept(async (request, send) => {
      if (request.url.pathname !== "/oauth/token") return send(request);
      await send(request);
      return { type: "maybe_sent", reason: "timeout" };
    });
    expect(await exchangeCode(s.deps, s.target, { code, codeVerifier: verifier, dpopKeyId: keyId })).toEqual({ ok: false, error: "unreachable" });
    expect(mock.requests.filter((request) => request.path === "/oauth/token")).toHaveLength(1);
    expect(mock.auth.counts().replays).toBe(0);
  });

  it("sends every token request with a 15 second timeout", async () => {
    const s = await setup();
    const timeouts: number[] = [];
    s.intercept(async (request, send) => {
      timeouts.push(request.timeoutMs);
      return send(request);
    });
    await refreshGrant(s.deps, s.target, { refreshToken: "mock_rt_unknown", dpopKeyId: null });
    expect(timeouts).toEqual([15_000]);
  });

  it("resends once after a 429 of at most 10 seconds and not after a longer one", async () => {
    const s = await setup();
    let calls = 0;
    const rateLimited = (seconds: number): Interceptor => async (request, send) => {
      calls++;
      if (calls > 1) return send(request);
      return { type: "answered", status: 429, headers: new Headers({ "retry-after": String(seconds) }), body: "{\"error\":\"rate_limited\"}" };
    };
    s.intercept(rateLimited(10));
    const started = s.clock.now();
    expect(await refreshGrant(s.deps, s.target, { refreshToken: "mock_rt_unknown", dpopKeyId: null })).toEqual({ ok: false, error: "invalid_grant" });
    expect(calls).toBe(2);
    expect(s.clock.now() - started).toBeGreaterThanOrEqual(10_000);
    calls = 0;
    s.intercept(rateLimited(11));
    expect(await refreshGrant(s.deps, s.target, { refreshToken: "mock_rt_unknown", dpopKeyId: null })).toEqual({ ok: false, error: "rate_limited" });
    expect(calls).toBe(1);
  });

  it.each([
    ["an unknown token_type", { access_token: "a", token_type: "mac", refresh_token: "r" }],
    ["DPoP without a proof", { access_token: "a", token_type: "DPoP", refresh_token: "r" }],
    ["no refresh_token from an exchange", { access_token: "a", token_type: "Bearer" }],
    ["no access_token", { token_type: "Bearer", refresh_token: "r" }],
  ])("refuses %s as invalid_response", async (_name, body) => {
    const s = await setup();
    s.intercept(async () => ({ type: "answered", status: 200, headers: new Headers(), body: JSON.stringify(body) }));
    expect(await exchangeCode(s.deps, s.target, { code: "c", codeVerifier: "v", dpopKeyId: null })).toEqual({ ok: false, error: "invalid_response" });
  });

  it("accepts token_type in any case and keeps an absent scope as null", async () => {
    const s = await setup();
    s.intercept(async () => ({ type: "answered", status: 200, headers: new Headers(), body: JSON.stringify({ access_token: "a", token_type: "bEaReR", refresh_token: "r" }) }));
    expect(await exchangeCode(s.deps, s.target, { code: "c", codeVerifier: "v", dpopKeyId: null })).toEqual({
      ok: true,
      value: { accessToken: "a", tokenType: "Bearer", expiresIn: null, refreshToken: "r", scope: null },
    });
  });

  it("counts invalid_token and invalid_grant as revoked, and anything else as not revoked", async () => {
    const s = await setup();
    const answering = (status: number, error?: string): Interceptor => async () =>
      ({ type: "answered", status, headers: new Headers(), body: error ? JSON.stringify({ error }) : "" });
    s.intercept(answering(400, "invalid_token"));
    expect(await revokeRefreshToken(s.deps, s.target, "mock_rt_x")).toBe("revoked");
    s.intercept(answering(400, "invalid_grant"));
    expect(await revokeRefreshToken(s.deps, s.target, "mock_rt_x")).toBe("revoked");
    s.intercept(answering(401, "invalid_client"));
    expect(await revokeRefreshToken(s.deps, s.target, "mock_rt_x")).toBe("not_revoked");
    s.intercept(answering(503));
    expect(await revokeRefreshToken(s.deps, s.target, "mock_rt_x")).toBe("not_revoked");
    s.intercept(async () => ({ type: "never_sent", reason: "connect" }));
    expect(await revokeRefreshToken(s.deps, s.target, "mock_rt_x")).toBe("not_revoked");
  });

  it("answers not_revoked when the Mock's revoke endpoint is down", async () => {
    const s = await setup({ revokeDown: true });
    expect(await revokeRefreshToken(s.deps, s.target, "mock_rt_x")).toBe("not_revoked");
  });

  it("keeps every Mock token prefix out of the Wire log", async () => {
    const s = await setup({ rotateRefreshTokens: true });
    const { code, verifier, keyId } = await approvedCode(s);
    const exchanged = await exchangeCode(s.deps, s.target, { code, codeVerifier: verifier, dpopKeyId: keyId });
    if (!exchanged.ok) throw new Error(exchanged.error);
    await refreshGrant(s.deps, s.target, { refreshToken: exchanged.value.refreshToken!, dpopKeyId: keyId });
    await revokeRefreshToken(s.deps, s.target, exchanged.value.refreshToken!);
    const rows = await s.deps.db.select().from(poppyWireLog);
    expect(rows.map((row) => row.step)).toEqual(expect.arrayContaining(["oauth_par", "oauth_token", "oauth_revoke"]));
    expect(JSON.stringify(rows)).not.toMatch(/mock_(at|rt|code)_|request_uri|eyJ/);
  });
});
