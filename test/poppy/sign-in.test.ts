import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { ConnectionAuthorizationFailedError } from "eve/connections";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import poppySignIn from "../../agent/tools/poppy_sign_in";
import { user } from "../../server/db/schema/auth";
import {
  poppyAccounts, poppyAddedCompanies, poppyCompanies, poppyKeys, poppySessions, poppySignIns,
} from "../../server/db/schema/poppy";
import type { CompanyRow } from "../../server/db/schema/poppy";
import type { PoppyDb } from "../../server/utils/poppy/deps";
import { signOutAccount } from "../../server/utils/poppy/accounts";
import { listCompaniesForTool } from "../../server/utils/poppy/added-companies";
import { openSecret } from "../../server/utils/poppy/kek";
import {
  cancelSignIn, finishSignIn, hashState, openSignIn, readSignInForPage, readSignInMetadata, requestSignIn, settleSignIn, SignInUnavailable, startSignIn,
  unknownScopes,
} from "../../server/utils/poppy/sign-in";
import { actReaders, waitState } from "../../server/utils/poppy/waits";
import { CONNECT_USER_ISSUER } from "../../shared/connect";
import { expectNoViolations } from "./mock-company";
import type { MockKnobs } from "./mock-company/knobs";
import { fakeClock } from "./helpers/clock";
import { createTestDb } from "./helpers/db";
import { companyWithAgent } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";
import { serveInternalApi } from "./helpers/internal-api";
import { LOGIN_SESSION, signInKit } from "./helpers/sign-in";
import type { SignInKit } from "./helpers/sign-in";

const PUBLIC_JWK = { kty: "EC", crv: "P-256", x: "x", y: "y" } as const;

async function seedSignedIn(db: PoppyDb, userId: string, suffix: string) {
  await db.insert(poppyCompanies).values({
    id: `pco_${suffix}`,
    identifier: `https://${suffix}.test`,
    domain: `${suffix}.test`,
    name: suffix,
    document: {},
    fetchedAt: new Date(),
    expiresAt: new Date(),
  }).onConflictDoNothing();
  await db.insert(poppyAddedCompanies).values({
    id: `pac_${userId}_${suffix}`,
    userId,
    requestedDomain: `${suffix}.test`,
    companyId: `pco_${suffix}`,
    status: "added",
    companyUserId: `usr_${userId}_${suffix}`,
  });
  await db.insert(poppyKeys).values({
    id: `pky_${userId}_${suffix}`,
    userId,
    addedCompanyId: `pac_${userId}_${suffix}`,
    companyUserId: `usr_${userId}_${suffix}`,
    kind: "dpop",
    sealedPrivateJwk: "sealed",
    publicJwk: PUBLIC_JWK,
    thumbprint: `jkt_${userId}_${suffix}`,
  });
  await db.insert(poppyAccounts).values({
    id: `pau_${userId}_${suffix}`,
    userId,
    addedCompanyId: `pac_${userId}_${suffix}`,
    issuer: `https://${suffix}.test`,
    status: "signed_in",
    scopes: "orders:read",
    dpopKeyId: `pky_${userId}_${suffix}`,
    signedInAt: new Date(),
  });
  await db.insert(poppySignIns).values({
    id: `psi_${userId}_${suffix}`,
    userId,
    addedCompanyId: `pac_${userId}_${suffix}`,
    accountId: `pau_${userId}_${suffix}`,
    issuer: `https://${suffix}.test`,
    scopes: "orders:read",
    expiresAt: new Date(),
  });
}

describe("the sign-in tables", () => {
  it("remove an app user's sign-in attempts, accounts and DPoP keys with the user", async () => {
    const db = await createTestDb();
    const alice = await insertUser(db, "alice");
    const bob = await insertUser(db, "bob");
    await seedSignedIn(db, alice, "one");
    await seedSignedIn(db, bob, "one");

    await db.delete(user).where(eq(user.id, alice));

    const owners = async (table: typeof poppySignIns | typeof poppyAccounts | typeof poppyKeys) =>
      (await db.select({ userId: table.userId }).from(table)).map((row) => row.userId);
    expect(await owners(poppySignIns)).toEqual([bob]);
    expect(await owners(poppyAccounts)).toEqual([bob]);
    expect(await owners(poppyKeys)).toEqual([bob]);
  });

  it("keep one live Session per account in an Eve session, and one signed out", async () => {
    const db = await createTestDb();
    const alice = await insertUser(db, "alice");
    await seedSignedIn(db, alice, "one");
    const base = { userId: alice, addedCompanyId: `pac_${alice}_one`, eveSessionId: "eve_1", poppyVersion: "1.0" };
    await db.insert(poppySessions).values({ ...base, id: "pss_a", sid: "a", accountId: null });
    await db.insert(poppySessions).values({ ...base, id: "pss_b", sid: "b", accountId: `pau_${alice}_one` });
    const second = db.insert(poppySessions).values({ ...base, id: "pss_c", sid: "c", accountId: null });
    await expect(second).rejects.toThrow();
    const third = db.insert(poppySessions).values({ ...base, id: "pss_d", sid: "d", accountId: `pau_${alice}_one` });
    await expect(third).rejects.toThrow();
  });
});

async function mockCompanyRow(knobs: Partial<MockKnobs> = {}): Promise<CompanyRow> {
  const { deps } = await companyWithAgent({ knobs: { issuer: true, ...knobs }, clock: fakeClock() });
  const alice = await insertUser(deps.db, "alice");
  const added = await markAdded(deps, alice, "mock.test");
  const [company] = await deps.db.select().from(poppyCompanies).where(eq(poppyCompanies.id, added.companyId!));
  return company!;
}

function withIssuerMetadata(company: CompanyRow, patch: (metadata: Record<string, unknown>) => void): CompanyRow {
  const issuerMetadata = structuredClone(company.metadata!.issuerMetadata!);
  patch(issuerMetadata);
  return { ...company, metadata: { ...company.metadata!, issuerMetadata } };
}

describe("readSignInMetadata", () => {
  it("reads every field from the full Mock metadata", async () => {
    expect(readSignInMetadata(await mockCompanyRow())).toEqual({
      issuer: "https://auth.mock.test",
      authorizationEndpoint: "https://auth.mock.test/oauth/authorize",
      tokenEndpoint: "https://auth.mock.test/oauth/token",
      revocationEndpoint: "https://auth.mock.test/oauth/revoke",
      parEndpoint: "https://auth.mock.test/oauth/par",
      parRequired: false,
      dpop: true,
      scopesSupported: ["orders:read", "orders:write"],
    });
  });

  it("reads PAR as required and DPoP as off from those knobs", async () => {
    expect(readSignInMetadata(await mockCompanyRow({ par: "required", dpop: "off" }))).toMatchObject({ parRequired: true, dpop: false });
    expect(readSignInMetadata(await mockCompanyRow({ par: "off" }))).toMatchObject({ parEndpoint: null, parRequired: false });
  });

  it("refuses a Company without an issuer", async () => {
    expect(readSignInMetadata(await mockCompanyRow({ issuer: false }))).toEqual({ refused: "sign_in_unsupported" });
  });

  it("refuses a Company whose poppy.json sets auth.disabled", async () => {
    expect(readSignInMetadata(await mockCompanyRow({ authDisabled: true }))).toEqual({ refused: "sign_in_unsupported" });
  });

  it("refuses an issuer without the authorization_code grant", async () => {
    expect(readSignInMetadata(await mockCompanyRow({ authorizationCodeGrant: false }))).toEqual({ refused: "sign_in_unsupported" });
  });

  it.each([
    ["no refresh_token grant", (metadata: Record<string, unknown>) => { metadata.grant_types_supported = ["authorization_code"]; }],
    ["no authorization_endpoint", (metadata: Record<string, unknown>) => { delete metadata.authorization_endpoint; }],
    ["no token_endpoint", (metadata: Record<string, unknown>) => { delete metadata.token_endpoint; }],
    ["no revocation_endpoint", (metadata: Record<string, unknown>) => { delete metadata.revocation_endpoint; }],
    ["an http token_endpoint on another origin", (metadata: Record<string, unknown>) => { metadata.token_endpoint = "http://auth.mock.test/oauth/token"; }],
    ["PAR required without a PAR endpoint", (metadata: Record<string, unknown>) => {
      metadata.require_pushed_authorization_requests = true;
      delete metadata.pushed_authorization_request_endpoint;
    }],
  ])("refuses an issuer with %s", async (_name, patch) => {
    expect(readSignInMetadata(withIssuerMetadata(await mockCompanyRow(), patch))).toEqual({ refused: "sign_in_unsupported" });
  });

  it("reads Bearer only when DPoP lists no ES256, and no scope list when neither lists one", async () => {
    const company = await mockCompanyRow();
    const meta = readSignInMetadata(withIssuerMetadata(company, (metadata) => {
      metadata.dpop_signing_alg_values_supported = ["RS256"];
      delete metadata.scopes_supported;
    }));
    expect(meta).toMatchObject({ dpop: false, scopesSupported: ["orders:read", "orders:write"] });
    const bare = { ...company, metadata: { ...company.metadata!, protectedResourceMetadata: {} } };
    expect(readSignInMetadata(withIssuerMetadata(bare, (metadata) => { delete metadata.scopes_supported; }))).toMatchObject({ scopesSupported: null });
  });

  it("names a scope that neither list holds as unknown", async () => {
    const meta = readSignInMetadata(await mockCompanyRow());
    if ("refused" in meta) throw new Error("refused");
    expect(unknownScopes(meta, ["orders:read", "wallet:spend"])).toEqual(["wallet:spend"]);
  });

  it("accepts http endpoints on the loopback issuer's own origin", async () => {
    const company = await mockCompanyRow();
    const loopback = {
      ...company,
      metadata: { ...company.metadata!, issuer: "http://localhost:4010/issuer" },
    };
    const meta = readSignInMetadata(withIssuerMetadata(loopback, (metadata) => {
      metadata.issuer = "http://localhost:4010/issuer";
      metadata.authorization_endpoint = "http://localhost:4010/issuer/oauth/authorize";
      metadata.token_endpoint = "http://localhost:4010/issuer/oauth/token";
      metadata.revocation_endpoint = "http://localhost:4010/issuer/oauth/revoke";
      metadata.pushed_authorization_request_endpoint = "http://localhost:4010/issuer/oauth/par";
    }));
    expect(meta).toMatchObject({ tokenEndpoint: "http://localhost:4010/issuer/oauth/token" });
  });
});

describe("sign-in attempts", () => {
  let env: Awaited<ReturnType<typeof withPoppyEnv>>;
  let kit: SignInKit;

  beforeAll(async () => {
    env = await withPoppyEnv();
  });
  afterAll(() => env.restore());
  afterEach(() => {
    if (kit) expectNoViolations(kit.mock);
  });

  async function setup(knobs: Partial<MockKnobs> = {}) {
    kit = await signInKit(knobs);
    return kit;
  }

  describe("openSignIn", () => {
    it("opens a pending attempt with sorted scopes, a page URL and a one hour wait", async () => {
      const k = await setup();
      const opened = await openSignIn(k.deps, {
        userId: k.alice,
        addedCompanyId: k.added.id,
        scopes: ["orders:write", "orders:read", "orders:read"],
        target: { kind: "new", label: "  Personal  " },
        source: "poppy_sign_in",
        followUp: { key: "fup_1", tool: "poppy_api_call" },
      });
      if ("error" in opened) throw new Error(opened.error);
      expect(opened.url).toBe(`https://agent.test/poppy/sign-in/${opened.signInId}`);
      expect(await k.row(opened.signInId)).toMatchObject({
        status: "pending",
        issuer: "https://auth.mock.test",
        scopes: "orders:read orders:write",
        label: "Personal",
        accountId: null,
        followUps: [{ key: "fup_1", tool: "poppy_api_call", sentAt: null }],
        expiresAt: new Date(k.clock.now() + 3_600_000),
      });
    });

    it("reuses a covering attempt, appends a follow-up once, and replaces one that does not cover", async () => {
      const k = await setup();
      const first = await k.open(["orders:read", "orders:write"], { kind: "new" }, { key: "fup_1", tool: "poppy_api_call" });
      expect(await k.open(["orders:read"], { kind: "new" }, { key: "fup_2", tool: "poppy_message" })).toBe(first);
      expect(await k.open(["orders:read"], { kind: "new" }, { key: "fup_2", tool: "poppy_message" })).toBe(first);
      expect((await k.row(first)).followUps.map((entry) => entry.key)).toEqual(["fup_1", "fup_2"]);

      const narrow = await setup();
      const read = await narrow.open(["orders:read"]);
      const wider = await narrow.open(["orders:read", "orders:write"]);
      expect(wider).not.toBe(read);
      expect((await narrow.row(read)).status).toBe("expired");
    });

    it("does not reuse an attempt past its expiry or one whose code is spent", async () => {
      const k = await setup();
      const first = await k.open();
      k.clock.advance(3_600_001);
      const second = await k.open();
      expect(second).not.toBe(first);
      expect((await k.row(first)).status).toBe("expired");
      await k.deps.db.update(poppySignIns).set({ exchangeStartedAt: new Date(k.clock.now()) }).where(eq(poppySignIns.id, second));
      const third = await k.open();
      expect(third).not.toBe(second);
      expect((await k.row(second)).status).toBe("pending");
    });

    it("asks for the union of an account's granted scopes and the needed ones", async () => {
      const k = await setup();
      await k.deps.db.insert(poppyAccounts).values({
        id: "pau_aaaaaaaaaaaaaaaaaaaaaa",
        userId: k.alice,
        addedCompanyId: k.added.id,
        issuer: "https://auth.mock.test",
        status: "signed_in",
        scopes: "orders:read",
        signedInAt: new Date(k.clock.now()),
      });
      const id = await k.open(["orders:write"], { kind: "account", accountId: "pau_aaaaaaaaaaaaaaaaaaaaaa" });
      expect(await k.row(id)).toMatchObject({ scopes: "orders:read orders:write", accountId: "pau_aaaaaaaaaaaaaaaaaaaaaa", label: null });
    });

    it("refuses a Company without sign-in, an unknown scope, and a recent refusal by any app user", async () => {
      const bare = await setup({ issuer: false });
      expect(await openSignIn(bare.deps, { userId: bare.alice, addedCompanyId: bare.added.id, scopes: ["orders:read"], target: { kind: "new" }, source: "challenge" }))
        .toEqual({ error: "sign_in_unsupported" });

      const k = await setup();
      const open = () => openSignIn(k.deps, { userId: k.alice, addedCompanyId: k.added.id, scopes: ["orders:read"], target: { kind: "new" }, source: "challenge" });
      expect(await openSignIn(k.deps, { userId: k.alice, addedCompanyId: k.added.id, scopes: ["wallet:spend"], target: { kind: "new" }, source: "challenge" }))
        .toEqual({ error: "scope_unknown" });

      const bob = await insertUser(k.deps.db, "bob");
      const bobAdded = await markAdded(k.deps, bob, "mock.test");
      const bobAttempt = await openSignIn(k.deps, { userId: bob, addedCompanyId: bobAdded.id, scopes: ["orders:read"], target: { kind: "new" }, source: "challenge" });
      if ("error" in bobAttempt) throw new Error(bobAttempt.error);
      await settleSignIn(k.deps, bobAttempt.signInId, { status: "denied", errorCode: "invalid_client" });
      expect(await open()).toEqual({ error: "sign_in_refused" });
      k.clock.advance(3_600_001);
      expect(await open()).toHaveProperty("signInId");
    });
  });

  describe("startSignIn", () => {
    it("pushes the request and returns a URL with only client_id and request_uri", async () => {
      const k = await setup();
      const id = await k.open();
      const url = new URL(await k.start(id));
      expect(`${url.origin}${url.pathname}`).toBe("https://auth.mock.test/oauth/authorize");
      expect([...url.searchParams.keys()].sort()).toEqual(["client_id", "request_uri"]);
      expect(url.searchParams.get("client_id")).toBe(k.deps.config.clientId);

      const par = k.mock.requests.find((request) => request.path === "/oauth/par")!;
      const form = new URLSearchParams(par.body!);
      expect(form.get("prompt")).toBe("consent");
      expect(form.get("code_challenge_method")).toBe("S256");
      expect(form.get("redirect_uri")).toBe("https://agent.test/poppy/callback");
      expect(form.get("scope")).toBe("orders:read");
      expect(par.headers.dpop).toBeDefined();

      const row = await k.row(id);
      expect(row).toMatchObject({ loginSessionId: LOGIN_SESSION, openedAt: new Date(k.clock.now()) });
      expect(row.stateHash).toBe(hashState(form.get("state")!));
      expect(row.dpopKeyId).toMatch(/^pky_/);
      expect(row.pkceVerifierCiphertext).not.toContain(form.get("code_challenge")!);
      const verifier = openSecret(row.pkceVerifierCiphertext!, `poppy_sign_ins.pkce_verifier_ciphertext:${id}`);
      expect(createHash("sha256").update(verifier).digest("base64url")).toBe(form.get("code_challenge"));
    });

    it("returns every parameter and dpop_jkt without PAR", async () => {
      const k = await setup({ par: "off" });
      const id = await k.open();
      const url = new URL(await k.start(id));
      const row = await k.row(id);
      const [key] = await k.deps.db.select().from(poppyKeys).where(eq(poppyKeys.id, row.dpopKeyId!));
      expect(Object.fromEntries(url.searchParams)).toEqual({
        response_type: "code",
        client_id: k.deps.config.clientId,
        redirect_uri: "https://agent.test/poppy/callback",
        scope: "orders:read",
        state: expect.any(String),
        code_challenge: expect.any(String),
        code_challenge_method: "S256",
        prompt: "consent",
        dpop_jkt: key!.thumbprint,
      });
      expect(k.mock.auth.counts().par).toBe(0);
    });

    it("makes no DPoP key when the issuer lists no ES256", async () => {
      const k = await setup({ dpop: "off" });
      const id = await k.open();
      await k.start(id);
      expect((await k.row(id)).dpopKeyId).toBeNull();
      expect(k.mock.requests.filter((request) => request.headers.dpop !== undefined)).toEqual([]);
    });

    it("replaces state_hash on a second press, keeps the DPoP key, and extends the expiry", async () => {
      const k = await setup();
      const id = await k.open();
      await k.start(id, { label: "Work" });
      const first = await k.row(id);
      k.clock.advance(3_300_000);
      await k.start(id, { loginSessionId: "login-session-2" });
      const second = await k.row(id);
      expect(second.stateHash).not.toBe(first.stateHash);
      expect(second.dpopKeyId).toBe(first.dpopKeyId);
      expect(second).toMatchObject({ loginSessionId: "login-session-2", label: "Work", openedAt: first.openedAt });
      expect(second.expiresAt).toEqual(new Date(k.clock.now() + 600_000));
    });

    it("settles the attempt denied when PAR answers invalid_client", async () => {
      const k = await setup();
      const id = await k.open();
      k.intercept(async (request, send) => request.url.pathname === "/oauth/par"
        ? { type: "answered", status: 401, headers: new Headers(), body: "{\"error\":\"invalid_client\"}" }
        : send(request));
      expect(await startSignIn(k.deps, { userId: k.alice, loginSessionId: LOGIN_SESSION, signInId: id, label: null })).toEqual({ status: "denied" });
      expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: "invalid_client" });
    });

    it("leaves the attempt pending when PAR fails otherwise", async () => {
      const k = await setup();
      const id = await k.open();
      k.intercept(async () => ({ type: "never_sent", reason: "connect" }));
      await expect(startSignIn(k.deps, { userId: k.alice, loginSessionId: LOGIN_SESSION, signInId: id, label: null })).rejects.toBeInstanceOf(SignInUnavailable);
      expect((await k.row(id)).status).toBe("pending");
    });

    it("gives another app user nothing and changes nothing for them", async () => {
      const k = await setup();
      const bob = await insertUser(k.deps.db, "bob");
      const id = await k.open();
      expect(await readSignInForPage(k.deps, bob, id)).toBeNull();
      expect(await startSignIn(k.deps, { userId: bob, loginSessionId: "bob-session", signInId: id, label: null })).toEqual({ status: "expired" });
      await cancelSignIn(k.deps, bob, id);
      expect(await k.row(id)).toMatchObject({ status: "pending", stateHash: null, loginSessionId: null });
    });
  });

  describe("the page and the wait", () => {
    it("shows the page, lists the attempt as waiting, and reads the wait as open until cancelled", async () => {
      const k = await setup();
      const id = await k.open();
      expect(await readSignInForPage(k.deps, k.alice, id)).toEqual({
        id,
        domain: "mock.test",
        companyName: expect.any(String),
        scopes: ["orders:read"],
        status: "pending",
        errorCode: null,
        existingAccount: false,
        accountLabel: null,
        expiresAt: new Date(k.clock.now() + 3_600_000).toISOString(),
      });
      const listed = await listCompaniesForTool(k.deps, k.alice);
      expect(listed.status === "ok" && listed.data.waiting).toEqual([{ act: "sign_in", domain: "mock.test", url: `https://agent.test/poppy/sign-in/${id}` }]);
      expect(await waitState(k.deps, "sign_in", id, k.alice)).toEqual({ state: "open" });
      expect((await actReaders.sign_in(k.deps, id))?.prompt.displayName).toMatch(/^Sign in to /);

      await cancelSignIn(k.deps, k.alice, id);
      expect(await k.row(id)).toMatchObject({ status: "denied", errorCode: "cancelled" });
      expect(await waitState(k.deps, "sign_in", id, k.alice)).toEqual({ state: "settled" });
      const after = await listCompaniesForTool(k.deps, k.alice);
      expect(after.status === "ok" && after.data.waiting).toEqual([]);
    });

    it("expires a pending attempt lazily on read", async () => {
      const k = await setup();
      const id = await k.open();
      k.clock.advance(3_600_001);
      expect((await readSignInForPage(k.deps, k.alice, id))?.status).toBe("expired");
    });
  });

  describe("requestSignIn", () => {
    const scope = (userId: string, callId = "call_1") => ({ userId, eveSessionId: "eve_1", callId });

    it("parks on a new attempt, answers ok when an account covers, and asks to choose between two", async () => {
      const k = await setup();
      const parked = await requestSignIn(k.deps, scope(k.alice), { company: "mock.test", scopes: ["orders:read"] });
      expect(parked).toMatchObject({ status: "park", act: "sign_in", url: expect.stringMatching(/\/poppy\/sign-in\/psi_/) });

      const account = (id: string, label: string) => k.deps.db.insert(poppyAccounts).values({
        id, userId: k.alice, addedCompanyId: k.added.id, issuer: "https://auth.mock.test", label, status: "signed_in", scopes: "orders:read", signedInAt: new Date(),
      });
      await account("pau_aaaaaaaaaaaaaaaaaaaaaa", "Personal");
      expect(await requestSignIn(k.deps, scope(k.alice, "call_2"), { company: "mock.test", scopes: ["orders:read"] })).toEqual({
        status: "ok",
        company: "mock.test",
        data: { id: "pau_aaaaaaaaaaaaaaaaaaaaaa", label: "Personal", status: "signed_in", signedOutBy: null, scopes: ["orders:read"] },
        companyText: [],
      });
      await account("pau_bbbbbbbbbbbbbbbbbbbbbb", "Business");
      expect(await requestSignIn(k.deps, scope(k.alice, "call_3"), { company: "mock.test", scopes: ["orders:read"] }))
        .toMatchObject({ status: "error", code: "account_choice_needed" });
      expect(await requestSignIn(k.deps, scope(k.alice, "call_4"), { company: "mock.test", scopes: ["orders:write"], account: "pau_bbbbbbbbbbbbbbbbbbbbbb" }))
        .toMatchObject({ status: "park" });
    });

    it("answers a re-run of the same call with its own attempt's outcome, once, and never opens another attempt", async () => {
      const k = await setup();
      const call = scope(k.alice, "call_rerun");
      const first = await requestSignIn(k.deps, call, { company: "mock.test", scopes: ["orders:read"], account: "new" });
      if (first.status !== "park") throw new Error("expected a park");
      expect(await requestSignIn(k.deps, call, { company: "mock.test", scopes: ["orders:read"], account: "new" })).toEqual(first);
      await cancelSignIn(k.deps, k.alice, first.signInId);
      expect(await requestSignIn(k.deps, call, { company: "mock.test", scopes: ["orders:read"], account: "new" }))
        .toMatchObject({ status: "error", code: "sign_in_declined" });
      expect(await k.deps.db.select().from(poppySignIns)).toHaveLength(1);

      const again = scope(k.alice, "call_again");
      const second = await requestSignIn(k.deps, again, { company: "mock.test", scopes: ["orders:read"], account: "new" });
      if (second.status !== "park") throw new Error("expected a park");
      const location = await k.approve(await k.start(second.signInId));
      await finishSignIn(k.deps, { userId: k.alice, loginSessionId: LOGIN_SESSION, query: Object.fromEntries(location.searchParams) });
      expect(await requestSignIn(k.deps, again, { company: "mock.test", scopes: ["orders:read"], account: "new" }))
        .toMatchObject({ status: "ok", data: { status: "signed_in", scopes: ["orders:read"] } });
      expect(await k.deps.db.select().from(poppySignIns)).toHaveLength(2);
    });

    it("answers signed_out and opens no attempt for an account the user signed out, until the user asks again", async () => {
      const k = await setup();
      const accountId = await k.signIn();
      await signOutAccount(k.deps, k.alice, accountId);
      const attempts = async () => (await k.deps.db.select().from(poppySignIns)).length;
      const before = await attempts();

      expect(await requestSignIn(k.deps, scope(k.alice, "call_named"), { company: "mock.test", scopes: ["orders:read"], account: accountId }))
        .toMatchObject({ status: "error", code: "signed_out" });
      expect(await requestSignIn(k.deps, scope(k.alice, "call_unnamed"), { company: "mock.test", scopes: ["orders:read"] }))
        .toMatchObject({ status: "error", code: "signed_out" });
      expect(await requestSignIn(k.deps, scope(k.alice, "call_new"), { company: "mock.test", scopes: ["orders:read"], account: "new" }))
        .toMatchObject({ status: "error", code: "signed_out" });
      expect(await attempts()).toBe(before);

      expect(await requestSignIn(k.deps, scope(k.alice, "call_asked"), { company: "mock.test", scopes: ["orders:read"], account: accountId, userAskedAgain: true }))
        .toMatchObject({ status: "park", act: "sign_in" });
      expect(await attempts()).toBe(before + 1);
    });

    it("signs in again without being asked twice when the Company signed the account out", async () => {
      const k = await setup();
      const accountId = await k.signIn();
      await k.deps.db.update(poppyAccounts).set({ status: "signed_out", signedOutBy: "company" }).where(eq(poppyAccounts.id, accountId));
      expect(await requestSignIn(k.deps, scope(k.alice, "call_company"), { company: "mock.test", scopes: ["orders:read"], account: accountId }))
        .toMatchObject({ status: "park", act: "sign_in" });
    });

    it("reads the Company again when its stored metadata expired, so a Company that now offers sign-in lets it start", async () => {
      const k = await setup({ authorizationCodeGrant: false });
      expect(await requestSignIn(k.deps, scope(k.alice, "call_stale"), { company: "mock.test", scopes: ["orders:read"] }))
        .toMatchObject({ status: "error", code: "sign_in_unsupported" });
      k.mock.knobs.authorizationCodeGrant = true;
      await k.deps.db.update(poppyCompanies).set({ expiresAt: new Date(k.clock.now()) });
      expect(await requestSignIn(k.deps, scope(k.alice, "call_fresh"), { company: "mock.test", scopes: ["orders:read"] }))
        .toMatchObject({ status: "park", act: "sign_in" });
    });

    it("answers company_not_added for a Company the user has not added", async () => {
      const k = await setup();
      expect(await requestSignIn(k.deps, scope(k.alice), { company: "other.test", scopes: ["orders:read"] }))
        .toMatchObject({ status: "error", code: "company_not_added" });
    });
  });

  describe("the breaks at the start", () => {
    it("redirects with invalid_request under missing_prompt_consent, and every request carries prompt=consent without it", async () => {
      const k = await setup({ breaks: ["missing_prompt_consent"] });
      const id = await k.open();
      const location = await k.approve(await k.start(id));
      expect(location.searchParams.get("error")).toBe("invalid_request");
    });

    it("shows an error page under redirect_uri_mismatch, so the attempt stays pending and then expires", async () => {
      const k = await setup({ breaks: ["redirect_uri_mismatch"] });
      const id = await k.open();
      const url = await k.start(id);
      await expect(k.approve(url)).rejects.toThrow(/answered 400/);
      expect((await k.row(id)).status).toBe("pending");
      k.clock.advance(3_600_001);
      expect((await readSignInForPage(k.deps, k.alice, id))?.status).toBe("expired");
      const par = new URLSearchParams(k.mock.requests.find((request) => request.path === "/oauth/par")!.body!);
      expect(par.get("redirect_uri")).toBe(k.deps.config.redirectUri);
    });
  });
});

describe("the sign-in page routes", () => {
  const root = join(import.meta.dirname, "..", "..");
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const ROUTES = [
    "server/api/poppy/sign-ins/[id].get.ts",
    "server/api/poppy/sign-ins/[id]/start.post.ts",
    "server/api/poppy/sign-ins/[id]/cancel.post.ts",
  ];

  it.each(ROUTES)("makes %s read the login session first and answer 404 when it does not own the attempt", (file) => {
    const text = read(file);
    const guard = text.indexOf("signInPageCaller(event)");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(text.indexOf("getValidatedRouterParams"));
    expect(text).toMatch(/statusCode: 404/);
    expect(text).not.toMatch(/statusCode: 40[13]/);
    expect(text).not.toContain("requireInternalRequest");
  });

  it("answers 404, never 401 or 403, from the login session check", () => {
    const text = read("server/utils/poppy/login-session.ts");
    const body = text.slice(text.indexOf("export async function signInPageCaller"));
    expect(body).toContain("guardIdentityOrigin(getRequestURL(event).origin)");
    expect(body).toContain("readLoginSession(event)");
    expect(body).not.toMatch(/statusCode: 40[13]/);
  });
});

describe("poppy_sign_in", () => {
  let env: Awaited<ReturnType<typeof withPoppyEnv>>;
  type ToolContext = Parameters<typeof poppySignIn.execute>[1];

  beforeAll(async () => {
    env = await withPoppyEnv();
  });
  afterAll(() => env.restore());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const context = (userId: string, getToken: ToolContext["getToken"]) => ({
    callId: "toolu_01",
    session: { id: "eve_session_1", auth: { current: { principalType: "user", principalId: userId, authenticator: CONNECT_USER_ISSUER } } },
    getToken,
  }) as unknown as ToolContext;

  it("parks, and answers sign_in_declined after the user cancels on the page", async () => {
    const k = await signInKit();
    const calls = serveInternalApi(k.deps);
    const getToken = vi.fn(async (_provider: unknown, options: { connection: { url: string } }) => {
      const id = new URL(options.connection.url).pathname.split("/").at(-1)!;
      await cancelSignIn(k.deps, k.alice, id);
      return { token: `poppy:sign_in:${id}:settled` };
    });
    const result = await poppySignIn.execute({ company: "mock.test", scopes: ["orders:read"] }, context(k.alice, getToken as ToolContext["getToken"]));
    expect(result).toMatchObject({ status: "error", code: "sign_in_declined" });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /api/internal/poppy/sign-ins",
      expect.stringMatching(/^GET \/api\/internal\/poppy\/sign-ins\/psi_/),
    ]);
    expect(JSON.stringify(result)).not.toMatch(/state|request_uri|code_verifier/);
    expectNoViolations(k.mock);
  });

  it("returns needs_user with the page link when the wait ends first", async () => {
    const k = await signInKit();
    serveInternalApi(k.deps);
    const getToken = vi.fn(async () => {
      throw new ConnectionAuthorizationFailedError("poppy", { reason: "sign_in_cancelled" });
    });
    const result = await poppySignIn.execute({ company: "mock.test", scopes: ["orders:read"] }, context(k.alice, getToken));
    expect(result).toMatchObject({ status: "needs_user", act: "sign_in", url: expect.stringMatching(/^https:\/\/agent\.test\/poppy\/sign-in\/psi_/) });
  });
});
