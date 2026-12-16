import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { poppyKeys, poppySignIns } from "../../server/db/schema/poppy";
import { readRetired, settleBackground } from "../../server/utils/poppy/accounts";
import { openSecret } from "../../server/utils/poppy/kek";
import { finishSignIn, readSignInForPage, readSignInState } from "../../server/utils/poppy/sign-in";
import { storeCallbackUrl } from "../../server/utils/poppy/waits";
import { signInOutcome } from "../../shared/utils/poppy-sign-in";
import { expectNoViolations } from "./mock-company";
import { TOKEN_PREFIXES } from "./mock-company/authorization-server";
import type { MockKnobs } from "./mock-company/knobs";
import { TEST_IDENTITY_ORIGIN } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser } from "./helpers/fixtures";
import { LOGIN_SESSION, signInKit } from "./helpers/sign-in";
import type { SignInKit } from "./helpers/sign-in";

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
let kit: SignInKit | undefined;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(async () => {
  await settleBackground();
  if (kit) expectNoViolations(kit.mock);
  kit = undefined;
  vi.unstubAllGlobals();
});

async function setup(knobs: Partial<MockKnobs> = {}) {
  kit = await signInKit(knobs);
  return kit;
}

const queryOf = (location: URL) => Object.fromEntries(location.searchParams);

function callback(k: SignInKit, query: Record<string, string>, who: { userId?: string | null; loginSessionId?: string | null } = {}) {
  return finishSignIn(k.deps, {
    userId: who.userId === undefined ? k.alice : who.userId,
    loginSessionId: who.loginSessionId === undefined ? LOGIN_SESSION : who.loginSessionId,
    query,
  });
}

async function approved(k: SignInKit, scopes?: string[]) {
  const id = await k.open(scopes);
  const location = await k.approve(await k.start(id));
  return { id, location, query: queryOf(location) };
}

async function outcome(k: SignInKit, id: string) {
  const state = await readSignInState(k.deps, k.alice, id);
  return state && signInOutcome(state);
}

function recordWakes() {
  const urls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    urls.push(url);
    return new Response(null, { status: 200 });
  }));
  return urls;
}

const parkUrl = (callId: string) => `${TEST_IDENTITY_ORIGIN}/eve/v1/connections/poppy.sign_in.x/callback/${callId}/tok_${callId}`;

function park(k: SignInKit, id: string, callId = "call_1") {
  return storeCallbackUrl(k.deps, { userId: k.alice, eveSessionId: "eve_1", callId, act: "sign_in", id, callbackUrl: parkUrl(callId) });
}

describe("the callback's stopping checks", () => {
  it("answers sign_in_to_app without a login session, changes nothing, and sends no token request", async () => {
    const k = await setup();
    const { id, query } = await approved(k);
    const before = await k.row(id);
    expect(await callback(k, query, { userId: null, loginSessionId: null })).toEqual({ kind: "plain", message: "sign_in_to_app" });
    expect(await k.row(id)).toEqual(before);
    expect(k.mock.auth.counts().token).toBe(0);
  });

  it("answers not_valid to a state that matches no attempt, and to no state at all", async () => {
    const k = await setup();
    const { id, query } = await approved(k);
    const before = await k.row(id);
    expect(await callback(k, { ...query, state: "not-a-state" })).toEqual({ kind: "plain", message: "not_valid" });
    const { state: _state, ...withoutState } = query;
    expect(await callback(k, withoutState)).toEqual({ kind: "plain", message: "not_valid" });
    expect(await k.row(id)).toEqual(before);
    expect(k.mock.auth.counts().token).toBe(0);
  });

  it("answers other_browser to another login session and to another app user, changing nothing", async () => {
    const k = await setup();
    const { id, query } = await approved(k);
    const bob = await insertUser(k.deps.db, "bob");
    const before = await k.row(id);
    expect(await callback(k, query, { loginSessionId: "another-session" })).toEqual({ kind: "plain", message: "other_browser" });
    expect(await callback(k, query, { userId: bob })).toEqual({ kind: "plain", message: "other_browser" });
    expect(await k.row(id)).toEqual(before);
    expect(k.mock.auth.counts().token).toBe(0);
  });

  it("binds to the login session of the latest Continue press", async () => {
    const k = await setup();
    const id = await k.open();
    const first = queryOf(await k.approve(await k.start(id, { loginSessionId: "first-session" })));
    const second = queryOf(await k.approve(await k.start(id, { loginSessionId: "second-session" })));
    expect(await callback(k, first, { loginSessionId: "first-session" })).toEqual({ kind: "plain", message: "not_valid" });
    expect(await callback(k, second, { loginSessionId: "second-session" })).toEqual({ kind: "page", signInId: id });
    expect((await k.row(id)).status).toBe("completed");
  });

  it("sends the code once when the browser delivers the callback twice (replayed_code)", async () => {
    const k = await setup({ breaks: ["replayed_code"] });
    const { id, query } = await approved(k);
    expect(await callback(k, query)).toEqual({ kind: "page", signInId: id });
    expect(await callback(k, query)).toEqual({ kind: "page", signInId: id });
    expect(k.mock.auth.counts()).toMatchObject({ token: 1, replays: 0 });
    expect((await k.row(id)).status).toBe("completed");
  });

  it("lets only one of two simultaneous callbacks spend the code", async () => {
    const k = await setup();
    const { id, query } = await approved(k);
    const answers = await Promise.all([callback(k, query), callback(k, query)]);
    expect(answers).toEqual([{ kind: "page", signInId: id }, { kind: "page", signInId: id }]);
    expect(k.mock.auth.counts()).toMatchObject({ token: 1, replays: 0 });
  });

  it("answers page to a settled attempt without touching it", async () => {
    const k = await setup();
    const { id, query } = await approved(k);
    await k.deps.db.update(poppySignIns).set({ status: "denied", errorCode: "cancelled" }).where(eq(poppySignIns.id, id));
    expect(await callback(k, query)).toEqual({ kind: "page", signInId: id });
    expect(k.mock.auth.counts().token).toBe(0);
  });
});

describe("a completed sign-in", () => {
  it("stores the account with sealed tokens, the DPoP key, the label and the granted scopes, then wakes the call", async () => {
    const k = await setup();
    const wakes = recordWakes();
    const id = await k.open(["orders:read", "orders:write"]);
    await park(k, id);
    const location = await k.approve(await k.start(id, { label: "Personal" }));
    expect(await callback(k, queryOf(location))).toEqual({ kind: "page", signInId: id });

    const signIn = await k.row(id);
    expect(signIn).toMatchObject({ status: "completed", errorCode: null, accountId: expect.stringMatching(/^pau_/) });
    const account = await k.account(signIn.accountId!);
    expect(account).toMatchObject({
      userId: k.alice,
      addedCompanyId: k.added.id,
      issuer: "https://auth.mock.test",
      label: "Personal",
      status: "signed_in",
      signedOutBy: null,
      scopes: "orders:read orders:write",
      accessTokenType: "DPoP",
      dpopKeyId: signIn.dpopKeyId,
      refreshGeneration: 0,
      accessTokenExpiresAt: new Date(k.clock.now() + 3_600_000),
    });
    expect(account.refreshTokenCiphertext).not.toContain(TOKEN_PREFIXES.refresh);
    expect(account.accessTokenCiphertext).not.toContain(TOKEN_PREFIXES.access);
    const refresh = openSecret(account.refreshTokenCiphertext!, `poppy_accounts.refresh_token_ciphertext:${account.id}`);
    expect(k.mock.auth.liveRefreshTokens()).toEqual([refresh]);
    expect(openSecret(account.accessTokenCiphertext!, `poppy_accounts.access_token_ciphertext:${account.id}`)).toMatch(/^mock_at_/);
    expect(wakes).toEqual([parkUrl("call_1")]);
    expect(await readSignInState(k.deps, k.alice, id)).toEqual({
      status: "completed",
      errorCode: null,
      account: { id: account.id, label: "Personal", status: "signed_in", signedOutBy: null, scopes: ["orders:read", "orders:write"] },
      flow: { request: "par", proof: "DPoP" },
      tokenType: "DPoP",
    });
    expect((await readSignInForPage(k.deps, k.alice, id))?.status).toBe("completed");
  });

  it("counts only requested scopes when the Company grants more", async () => {
    const k = await setup();
    k.intercept(async (request, send) => {
      const answer = await send(request);
      if (request.url.pathname !== "/oauth/token" || answer.type !== "answered") return answer;
      const json = JSON.parse(answer.body) as Record<string, unknown>;
      return { ...answer, body: JSON.stringify({ ...json, scope: "orders:read admin:all" }) };
    });
    const { id, query } = await approved(k);
    await callback(k, query);
    expect((await k.account((await k.row(id)).accountId!)).scopes).toBe("orders:read");
  });

  it("means the requested scopes when the token response has no scope", async () => {
    const k = await setup();
    k.intercept(async (request, send) => {
      const answer = await send(request);
      if (request.url.pathname !== "/oauth/token" || answer.type !== "answered") return answer;
      const { scope: _scope, ...json } = JSON.parse(answer.body) as Record<string, unknown>;
      return { ...answer, body: JSON.stringify(json) };
    });
    const { id, query } = await approved(k, ["orders:read", "orders:write"]);
    await callback(k, query);
    expect((await k.account((await k.row(id)).accountId!)).scopes).toBe("orders:read orders:write");
  });

  it("signs an existing account in again, retires and revokes the old token, and removes the old DPoP key", async () => {
    const k = await setup();
    const first = await approved(k);
    await callback(k, first.query);
    const accountId = (await k.row(first.id)).accountId!;
    const before = await k.account(accountId);
    const oldRefresh = openSecret(before.refreshTokenCiphertext!, `poppy_accounts.refresh_token_ciphertext:${accountId}`);

    const again = await k.open(["orders:write"], { kind: "account", accountId });
    const location = await k.approve(await k.start(again));
    await callback(k, queryOf(location));
    await settleBackground();

    const after = await k.account(accountId);
    expect(after).toMatchObject({ refreshGeneration: 1, scopes: "orders:read orders:write", status: "signed_in", label: before.label });
    expect(after.dpopKeyId).not.toBe(before.dpopKeyId);
    expect(await k.deps.db.select().from(poppyKeys).where(eq(poppyKeys.id, before.dpopKeyId!))).toEqual([]);
    expect(k.mock.auth.isRevoked(oldRefresh)).toBe(true);
    expect(readRetired(after)).toEqual([]);
    expect(k.mock.auth.counts().revoke).toBe(1);
  });
});

describe("each outcome in the table", () => {
  it("access_denied: denied with access_denied, sign_in_declined, and the parked call wakes exactly once", async () => {
    const k = await setup();
    const wakes = recordWakes();
    const id = await k.open();
    await park(k, id);
    const location = new URL(await k.mock.auth.approve(await k.start(id), { decision: "deny" }));
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(await callback(k, queryOf(location))).toEqual({ kind: "page", signInId: id });
    expect(await callback(k, queryOf(location))).toEqual({ kind: "page", signInId: id });
    expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: "access_denied" });
    expect(await outcome(k, id)).toBe("sign_in_declined");
    expect(wakes).toEqual([parkUrl("call_1")]);
    expect(k.mock.auth.counts().token).toBe(0);
  });

  it("a wake that fails after settling before the code still answers the page", async () => {
    const k = await setup();
    const id = await k.open();
    const location = new URL(await k.mock.auth.approve(await k.start(id), { decision: "deny" }));
    await k.deps.db.execute(sql`drop table poppy_waits`);
    expect(await callback(k, queryOf(location))).toEqual({ kind: "page", signInId: id });
    expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: "access_denied" });
  });

  it("cancel on our page: denied with cancelled, sign_in_declined", async () => {
    const k = await setup();
    const { cancelSignIn } = await import("../../server/utils/poppy/sign-in");
    const id = await k.open();
    await cancelSignIn(k.deps, k.alice, id);
    expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: "cancelled" });
    expect(await outcome(k, id)).toBe("sign_in_declined");
  });

  it("zero granted scopes: denied with no_scope_granted, sign_in_declined, and the issued refresh token is revoked", async () => {
    const k = await setup();
    const id = await k.open();
    const location = await k.approve(await k.start(id), "personal", []);
    await callback(k, queryOf(location));
    expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: "no_scope_granted", accountId: null });
    expect(await outcome(k, id)).toBe("sign_in_declined");
    expect(k.mock.auth.counts()).toMatchObject({ token: 1, revoke: 1 });
    expect(k.mock.auth.liveRefreshTokens()).toEqual([]);
  });

  it.each(["invalid_scope", "invalid_request", "server_error", "temporarily_unavailable"])(
    "error=%s: denied with that value, sign_in_failed",
    async (error) => {
      const k = await setup();
      const { id, query } = await approved(k);
      await callback(k, { state: query.state!, iss: query.iss!, error, error_description: "secret detail" });
      expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: error });
      expect(await outcome(k, id)).toBe("sign_in_failed");
      expect(JSON.stringify(await k.row(id))).not.toContain("secret detail");
      expect(k.mock.auth.counts().token).toBe(0);
    },
  );

  it("stores an error code that is not plain lower case as unknown_error", async () => {
    const k = await setup();
    const { id, query } = await approved(k);
    await callback(k, { state: query.state!, iss: query.iss!, error: "<script>" });
    expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: "unknown_error" });
  });

  it("iss different (wrong_iss): denied with iss_mismatch, sign_in_failed, and no token request", async () => {
    const k = await setup({ breaks: ["wrong_iss"] });
    const { id, query } = await approved(k);
    expect(query.iss).toBe("https://auth.mock.test/other-issuer");
    await callback(k, query);
    expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: "iss_mismatch" });
    expect(await outcome(k, id)).toBe("sign_in_failed");
    expect(k.mock.auth.counts().token).toBe(0);
  });

  it("iss missing: denied with iss_mismatch and no token request", async () => {
    const k = await setup();
    const { id, query } = await approved(k);
    const { iss: _iss, ...withoutIss } = query;
    await callback(k, withoutIss);
    expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: "iss_mismatch" });
    expect(k.mock.auth.counts().token).toBe(0);
  });

  it("code missing: denied with invalid_request, sign_in_failed", async () => {
    const k = await setup();
    const { id, query } = await approved(k);
    const { code: _code, ...withoutCode } = query;
    await callback(k, withoutCode);
    expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: "invalid_request" });
    expect(await outcome(k, id)).toBe("sign_in_failed");
  });

  it("token endpoint invalid_grant: denied with invalid_grant, sign_in_failed", async () => {
    const k = await setup();
    const { id, query } = await approved(k);
    k.clock.advance(121_000);
    await callback(k, query);
    expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: "invalid_grant" });
    expect(await outcome(k, id)).toBe("sign_in_failed");
  });

  it.each(["invalid_client", "unauthorized_client"])("token endpoint %s: denied with that value, sign_in_refused", async (error) => {
    const k = await setup();
    const { id, query } = await approved(k);
    k.intercept(async (request, send) => request.url.pathname === "/oauth/token"
      ? { type: "answered", status: 401, headers: new Headers(), body: JSON.stringify({ error }) }
      : send(request));
    await callback(k, query);
    expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: error });
    expect(await outcome(k, id)).toBe("sign_in_refused");
  });

  it.each([
    ["unreachable", { type: "never_sent", reason: "connect" }],
    ["sent without an answer", { type: "maybe_sent", reason: "timeout" }],
  ] as const)("token endpoint %s: denied with exchange_failed, company_unavailable, never resent", async (_name, answer) => {
    const k = await setup();
    const { id, query } = await approved(k);
    let sent = 0;
    k.intercept(async (request, send) => {
      if (request.url.pathname !== "/oauth/token") return send(request);
      sent++;
      return answer;
    });
    await callback(k, query);
    expect(sent).toBe(1);
    expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: "exchange_failed" });
    expect(await outcome(k, id)).toBe("company_unavailable");
  });

  it("token response not valid: denied with invalid_response, sign_in_failed", async () => {
    const k = await setup();
    const { id, query } = await approved(k);
    k.intercept(async (request, send) => request.url.pathname === "/oauth/token"
      ? { type: "answered", status: 200, headers: new Headers(), body: JSON.stringify({ access_token: 5, token_type: "DPoP" }) }
      : send(request));
    await callback(k, query);
    expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: "invalid_response" });
    expect(await outcome(k, id)).toBe("sign_in_failed");
  });

  it("pending past expires_at with the code not spent: expired, sign_in_expired", async () => {
    const k = await setup();
    const { id, query } = await approved(k);
    k.clock.advance(3_600_001);
    expect(await callback(k, query)).toEqual({ kind: "page", signInId: id });
    expect((await k.row(id)).status).toBe("expired");
    expect(await outcome(k, id)).toBe("sign_in_expired");
    expect(k.mock.auth.counts().token).toBe(0);
  });

  it("code spent more than 2 minutes ago and still pending: denied with exchange_interrupted, sign_in_failed", async () => {
    const k = await setup();
    const { id } = await approved(k);
    await k.deps.db.update(poppySignIns).set({ exchangeStartedAt: new Date(k.clock.now()) }).where(eq(poppySignIns.id, id));
    k.clock.advance(119_000);
    expect((await readSignInState(k.deps, k.alice, id))?.status).toBe("pending");
    expect((await readSignInForPage(k.deps, k.alice, id))?.status).toBe("exchanging");
    k.clock.advance(1_001);
    expect(await k.row(id)).toMatchObject({ status: "pending" });
    expect(await outcome(k, id)).toBe("sign_in_failed");
    expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: "exchange_interrupted" });
  });
});

describe("the callback route", () => {
  const text = readFileSync(join(import.meta.dirname, "..", "..", "server/routes/poppy/callback.get.ts"), "utf8");

  it("guards the identity origin first and answers with no-store and no-referrer", () => {
    expect(text.indexOf("guardIdentityOrigin(getRequestURL(event).origin)")).toBeLessThan(text.indexOf("readLoginSession(event)"));
    expect(text).toContain(`"cache-control", "no-store"`);
    expect(text).toContain(`"referrer-policy", "no-referrer"`);
    expect(text).toContain("303");
  });

  it("serves the plain pages with no outside resources and the exact sentences", () => {
    expect(text).toContain("default-src 'none'");
    expect(text).not.toMatch(/<(script|link|img)\b/);
    expect(text).toContain("Sign in to ${agent.name} in this browser, then open the link from your chat again.");
    expect(text).toContain("This sign-in link is not valid. Ask in your chat again.");
    expect(text).toContain("This sign-in was started in another browser. Finish it there.");
  });
});
