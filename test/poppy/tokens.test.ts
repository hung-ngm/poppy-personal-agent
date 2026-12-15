import { join } from "node:path";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { decodeJwt, decodeProtectedHeader } from "jose";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { poppyAccounts, poppyKeys, poppySessions } from "../../server/db/schema/poppy";
import { accessFor, refreshDue, refreshAccount, settleBackground } from "../../server/utils/poppy/accounts";
import type { PoppyDb } from "../../server/utils/poppy/deps";
import { accessTokenHash } from "../../server/utils/poppy/dpop";
import { companyRequest } from "../../server/utils/poppy/engine";
import { openSecret } from "../../server/utils/poppy/kek";
import { jwkThumbprint } from "../../server/utils/poppy/keys";
import { expectNoViolations } from "./mock-company";
import type { MockKnobs } from "./mock-company/knobs";
import { withPoppyEnv } from "./helpers/env";
import { signInKit } from "./helpers/sign-in";
import type { SignInKit } from "./helpers/sign-in";

const HOUR = 3_600_000;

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
});

async function setup(knobs: Partial<MockKnobs> = {}, db?: PoppyDb) {
  kit = await signInKit(knobs, db);
  return kit;
}

const refreshRequests = (k: SignInKit) => k.mock.requests.filter((request) =>
  request.path === "/oauth/token" && new URLSearchParams(request.body ?? "").get("grant_type") === "refresh_token");
const ordersRequests = (k: SignInKit) => k.mock.requests.filter((request) => request.host === k.mock.hosts.api && request.path === "/shop/orders");

function refreshTokenOf(_k: SignInKit, row: { id: string; refreshTokenCiphertext: string | null }) {
  return openSecret(row.refreshTokenCiphertext!, `poppy_accounts.refresh_token_ciphertext:${row.id}`);
}

describe("refreshDue", () => {
  const obtainedAt = new Date("2026-12-16T00:00:00Z");
  const at = (ms: number) => new Date(obtainedAt.getTime() + ms);

  it("refreshes an expired token", () => {
    expect(refreshDue({ obtainedAt, expiresAt: at(HOUR) }, at(HOUR))).toBe(true);
    expect(refreshDue({ obtainedAt, expiresAt: at(HOUR) }, at(2 * HOUR))).toBe(true);
  });

  it("keeps a token obtained now with an hour left", () => {
    expect(refreshDue({ obtainedAt, expiresAt: at(HOUR) }, obtainedAt)).toBe(false);
  });

  it("refreshes once 80 percent of the lifetime has passed, for short and long tokens alike", () => {
    expect(refreshDue({ obtainedAt, expiresAt: at(300_000) }, at(239_999))).toBe(false);
    expect(refreshDue({ obtainedAt, expiresAt: at(300_000) }, at(240_000))).toBe(true);
    expect(refreshDue({ obtainedAt, expiresAt: at(24 * HOUR) }, at(19 * HOUR))).toBe(false);
    expect(refreshDue({ obtainedAt, expiresAt: at(24 * HOUR) }, at(19.2 * HOUR))).toBe(true);
  });

  it("never refreshes ahead when the token response had no expires_in, leaving it to invalid_token", () => {
    expect(refreshDue({ obtainedAt, expiresAt: null }, at(365 * 24 * HOUR))).toBe(false);
  });

  it("refreshes a token whose expiry is not after the time it was obtained", () => {
    expect(refreshDue({ obtainedAt, expiresAt: obtainedAt }, obtainedAt)).toBe(true);
  });
});

describe("accessFor and refreshAccount", () => {
  it("returns the stored access token without a token request while it is fresh", async () => {
    const k = await setup();
    const accountId = await k.signIn();
    const access = await accessFor(k.deps, accountId);
    expect(access).toMatchObject({ accountId, generation: 0, tokenType: "DPoP", accessToken: expect.stringMatching(/^mock_at_/) });
    expect(refreshRequests(k)).toEqual([]);
  });

  it("stores a rotated refresh token", async () => {
    const k = await setup({ rotateRefreshTokens: true });
    const accountId = await k.signIn();
    const before = refreshTokenOf(k, await k.account(accountId));
    k.clock.advance(HOUR);
    const access = await accessFor(k.deps, accountId);
    const after = await k.account(accountId);
    expect(access).toMatchObject({ generation: 1 });
    expect(refreshTokenOf(k, after)).not.toBe(before);
    expect(k.mock.auth.liveRefreshTokens()).toEqual([refreshTokenOf(k, after)]);
    expect(after.accessTokenExpiresAt).toEqual(new Date(k.clock.now() + HOUR));
  });

  it("keeps the old refresh token when none comes back", async () => {
    const k = await setup({ rotateRefreshTokens: false });
    const accountId = await k.signIn();
    const before = refreshTokenOf(k, await k.account(accountId));
    k.clock.advance(HOUR);
    await accessFor(k.deps, accountId);
    expect(refreshTokenOf(k, await k.account(accountId))).toBe(before);
    expect(refreshRequests(k)).toHaveLength(1);
  });

  it("signs three refreshes with the lineage's own key", async () => {
    const k = await setup({ rotateRefreshTokens: true });
    const accountId = await k.signIn();
    const account = await k.account(accountId);
    const [key] = await k.deps.db.select().from(poppyKeys).where(eq(poppyKeys.id, account.dpopKeyId!));
    for (let round = 0; round < 3; round++) {
      k.clock.advance(HOUR);
      await accessFor(k.deps, accountId);
    }
    const thumbprints = refreshRequests(k).map((request) => jwkThumbprint(decodeProtectedHeader(request.headers.dpop!).jwk as Parameters<typeof jwkThumbprint>[0]));
    expect(thumbprints).toEqual([key!.thumbprint, key!.thumbprint, key!.thumbprint]);
    expect((await k.account(accountId)).dpopKeyId).toBe(account.dpopKeyId);
  });

  it("ends signed out by the Company when a refresh is signed by another key (changed_dpop_key_at_refresh)", async () => {
    const k = await setup({ breaks: ["changed_dpop_key_at_refresh"] });
    const accountId = await k.signIn();
    const account = await k.account(accountId);
    k.mock.auth.swapDpopKeyFor(refreshTokenOf(k, account));
    k.clock.advance(HOUR);
    expect(await accessFor(k.deps, accountId)).toEqual({ signedOut: "company" });
    expect(await k.account(accountId)).toMatchObject({
      status: "signed_out",
      signedOutBy: "company",
      refreshTokenCiphertext: null,
      accessTokenCiphertext: null,
      dpopKeyId: null,
      refreshGeneration: 1,
    });
    expect(await k.deps.db.select().from(poppyKeys).where(eq(poppyKeys.id, account.dpopKeyId!))).toEqual([]);
    expect(await k.orders(accountId)).toEqual({ type: "signed_out", by: "company" });
  });

  it("leaves the row untouched when the token endpoint answers 5xx", async () => {
    const k = await setup();
    const accountId = await k.signIn();
    const before = await k.account(accountId);
    k.clock.advance(HOUR);
    k.intercept(async (request, send) => request.url.pathname === "/oauth/token"
      ? { type: "answered", status: 503, headers: new Headers(), body: "" }
      : send(request));
    expect(await accessFor(k.deps, accountId)).toEqual({ error: "company_unavailable" });
    expect(await k.account(accountId)).toEqual(before);
    expect(await k.orders(accountId)).toEqual({ type: "never_sent" });
    expect(ordersRequests(k)).toEqual([]);
  });

  it("sends nothing when another refresher already moved the generation on", async () => {
    const k = await setup();
    const accountId = await k.signIn();
    k.clock.advance(HOUR);
    const first = await refreshAccount(k.deps, accountId, 0);
    const second = await refreshAccount(k.deps, accountId, 0);
    expect(second).toEqual(first);
    expect(refreshRequests(k)).toHaveLength(1);
  });

  it("signs the account out by the Company when its issuer no longer matches", async () => {
    const k = await setup();
    const accountId = await k.signIn();
    await k.deps.db.update(poppyAccounts).set({ issuer: "https://elsewhere.test" }).where(eq(poppyAccounts.id, accountId));
    expect(await accessFor(k.deps, accountId)).toEqual({ signedOut: "company" });
    expect(await k.account(accountId)).toMatchObject({ status: "signed_out", signedOutBy: "company" });
  });

  it("gives ten concurrent callers with an expired token one refresh and the same access token", async () => {
    const k = await setup({ rotateRefreshTokens: true, reuseDetection: true });
    const accountId = await k.signIn();
    k.clock.advance(HOUR);
    const answers = await Promise.all(Array.from({ length: 10 }, () => accessFor(k.deps, accountId)));
    expect(refreshRequests(k)).toHaveLength(1);
    expect(new Set(answers.map((answer) => ("accessToken" in answer ? answer.accessToken : "none"))).size).toBe(1);
    expect(k.mock.auth.liveRefreshTokens()).toHaveLength(1);
  });
});

describe("tokens on requests", () => {
  it("sends DPoP with a proof and a Session JWT that carry ath, on the account's own Session", async () => {
    const k = await setup();
    const accountId = await k.signIn();
    const signedOut = await k.orders();
    expect(signedOut).toMatchObject({ type: "challenge", accountId: null });
    const answer = await k.orders(accountId);
    expect(answer).toMatchObject({ type: "answered", status: 200 });
    const [anonymous, signedIn] = ordersRequests(k);
    expect(anonymous!.headers.authorization).toBeUndefined();
    expect(anonymous!.headers.dpop).toBeUndefined();
    const token = (await accessFor(k.deps, accountId) as { accessToken: string }).accessToken;
    expect(signedIn!.headers.authorization).toBe(`DPoP ${token}`);
    expect(decodeJwt(signedIn!.headers.dpop!)).toMatchObject({ htm: "GET", htu: `https://${k.mock.hosts.api}/shop/orders`, ath: accessTokenHash(token) });
    expect(decodeJwt(signedIn!.headers["poppy-session"]!).ath).toBe(accessTokenHash(token));
    expect(decodeJwt(anonymous!.headers["poppy-session"]!).ath).toBeUndefined();
    expect(decodeJwt(anonymous!.headers["poppy-session"]!).sid).not.toBe(decodeJwt(signedIn!.headers["poppy-session"]!).sid);
    const sessions = await k.deps.db.select().from(poppySessions);
    expect(sessions.map((session) => session.accountId).sort()).toEqual([accountId, null].sort());
  });

  it("sends a Bearer token with no proof when the Company does not use DPoP", async () => {
    const k = await setup({ dpop: "off" });
    const accountId = await k.signIn();
    expect(await k.orders(accountId)).toMatchObject({ type: "answered", status: 200 });
    const [request] = ordersRequests(k);
    expect(request!.headers.authorization).toMatch(/^Bearer mock_at_/);
    expect(request!.headers.dpop).toBeUndefined();
  });

  it("refreshes once and resends once on invalid_token", async () => {
    const k = await setup({ accessTokenTtlSeconds: 60 });
    k.intercept(async (request, send) => {
      const answer = await send(request);
      if (request.url.pathname !== "/oauth/token" || answer.type !== "answered" || answer.status !== 200) return answer;
      return { ...answer, body: JSON.stringify({ ...JSON.parse(answer.body) as object, expires_in: 3600 }) };
    });
    const accountId = await k.signIn();
    k.clock.advance(61_000);
    expect(await k.orders(accountId)).toMatchObject({ type: "answered", status: 200 });
    expect(refreshRequests(k)).toHaveLength(1);
    expect(ordersRequests(k)).toHaveLength(2);
    const [first, second] = ordersRequests(k);
    expect(first!.headers.authorization).not.toBe(second!.headers.authorization);
    expect(decodeJwt(first!.headers.dpop!).jti).not.toBe(decodeJwt(second!.headers.dpop!).jti);
  });

  it("refreshes only once when the new token is refused too", async () => {
    const k = await setup({ accessTokenTtlSeconds: 1 });
    const accountId = await k.signIn();
    k.intercept(async (request, send) => {
      if (request.url.pathname === "/shop/orders") k.clock.advance(2_000);
      const answer = await send(request);
      if (request.url.pathname === "/oauth/token" && answer.type === "answered" && answer.status === 200) {
        return { ...answer, body: JSON.stringify({ ...JSON.parse(answer.body) as object, expires_in: 3600 }) };
      }
      return answer;
    });
    expect(await k.orders(accountId)).toMatchObject({ type: "answered", status: 401 });
    expect(refreshRequests(k)).toHaveLength(1);
    expect(ordersRequests(k)).toHaveLength(2);
  });

  it("answers a resource's use_dpop_nonce with one resend carrying the nonce", async () => {
    const k = await setup({ dpop: "nonce" });
    const accountId = await k.signIn();
    const before = ordersRequests(k).length;
    expect(await k.orders(accountId)).toMatchObject({ type: "answered", status: 200 });
    const sent = ordersRequests(k).slice(before);
    expect(sent.length).toBeLessThanOrEqual(2);
    expect(decodeJwt(sent.at(-1)!.headers.dpop!).nonce).toEqual(expect.any(String));
  });

  it("refuses a token without a Session target", async () => {
    const k = await setup();
    const accountId = await k.signIn();
    const answer = await companyRequest(k.deps, {
      step: "api_call",
      method: "GET",
      url: { base: `https://${k.mock.hosts.api}/shop/orders` },
      resend: "never",
      company: "mock.test",
      userId: k.alice,
      auth: { kind: "account", accountId },
    });
    expect(answer).toEqual({ type: "refused", reason: "token_without_session" });
    expect(ordersRequests(k)).toEqual([]);
  });
});

const PG_URL = process.env.POPPY_TEST_POSTGRES_URL;

describe.skipIf(!PG_URL)("refresh on separate Postgres connections", () => {
  const MIGRATIONS = join(import.meta.dirname, "..", "..", "server", "db", "migrations", "postgresql");
  const database = `poppy_p6_tokens_${process.pid}`;
  let admin: postgres.Sql;
  let client: postgres.Sql;

  beforeAll(async () => {
    admin = postgres(PG_URL!, { max: 1 });
    await admin.unsafe(`create database ${database}`);
    const url = new URL(PG_URL!);
    url.pathname = `/${database}`;
    client = postgres(url.href, { max: 12 });
    await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS });
  });

  afterAll(async () => {
    await client?.end();
    await admin?.unsafe(`drop database if exists ${database}`);
    await admin?.end();
  });

  it("serializes ten concurrent accessFor calls with an expired token into one token request", async () => {
    const db = drizzle({ client }) as unknown as PoppyDb;
    const k = await setup({ rotateRefreshTokens: true, reuseDetection: true }, db);
    const accountId = await k.signIn();
    k.clock.advance(HOUR);
    k.intercept(async (request, send) => {
      if (request.url.pathname === "/oauth/token") await new Promise((resolve) => setTimeout(resolve, 150));
      return send(request);
    });
    const answers = await Promise.all(Array.from({ length: 10 }, () => accessFor(k.deps, accountId)));
    expect(refreshRequests(k)).toHaveLength(1);
    expect(new Set(answers.map((answer) => ("accessToken" in answer ? answer.accessToken : "none"))).size).toBe(1);
    expect(k.mock.auth.liveRefreshTokens()).toHaveLength(1);
  });
});
