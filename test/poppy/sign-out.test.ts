import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { user } from "../../server/db/schema/auth";
import { poppyAccounts, poppyAddedCompanies, poppyKeys, poppySignIns, poppyWaits } from "../../server/db/schema/poppy";
import type { AccountRow } from "../../server/db/schema/poppy";
import { accountContext, settleBackground, signOutAccount } from "../../server/utils/poppy/accounts";
import { forgetAllCompanies, forgetCompany, listCompaniesForPage, listCompaniesForTool } from "../../server/utils/poppy/added-companies";
import type { PoppyDb, PoppyDeps } from "../../server/utils/poppy/deps";
import { newLocalId } from "../../server/utils/poppy/ids";
import { openSecret } from "../../server/utils/poppy/kek";
import { finishSignIn, openSignIn, startSignIn } from "../../server/utils/poppy/sign-in";
import { createMockCompany, expectNoViolations } from "./mock-company";
import type { MockCompany, RecordedRequest } from "./mock-company";
import { mockFetch, TEST_ALLOWLIST, testConfig } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { asLoginSessionUser, markAdded } from "./helpers/fixtures";
import { LOGIN_SESSION, signInKit } from "./helpers/sign-in";
import type { SignInKit } from "./helpers/sign-in";

const app = vi.hoisted(() => ({ db: undefined as PoppyDb | undefined, deps: null as PoppyDeps | null }));

vi.mock("@nuxthub/db", async () => {
  const auth = await import("../../server/db/schema/auth");
  const poppy = await import("../../server/db/schema/poppy");
  return {
    get db() {
      return app.db;
    },
    schema: { ...auth, ...poppy },
  };
});

vi.mock("../../server/utils/poppy/deps", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../server/utils/poppy/deps")>(),
  poppyDeps: async () => app.deps,
}));

const SECOND_DOMAIN = "second.test";

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
const mocks: MockCompany[] = [];

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(async () => {
  await settleBackground();
  for (const mock of mocks.splice(0)) expectNoViolations(mock);
  app.db = undefined;
  app.deps = null;
  vi.unstubAllEnvs();
});

async function setup() {
  const kit = await signInKit({}, undefined);
  mocks.push(kit.mock);
  return kit;
}

const refreshTokenOf = (row: AccountRow) => openSecret(row.refreshTokenCiphertext!, accountContext("refresh_token_ciphertext", row.id));
const revokes = (mock: MockCompany) => mock.requests.filter((request) => request.path.endsWith("/oauth/revoke"));
const form = (request: RecordedRequest) => new URLSearchParams(request.body ?? "");

async function withOtherCompany(kit: SignInKit) {
  const other = createMockCompany({ resolveAgent: kit.mock.resolveAgent, knobs: { issuer: true }, clock: kit.clock, origin: `https://${SECOND_DOMAIN}` });
  mocks.push(other);
  const toOther = mockFetch(other);
  kit.deps.config = testConfig({ companyAllowlist: [...TEST_ALLOWLIST, SECOND_DOMAIN] });
  kit.intercept(async (request, send) => (request.url.hostname === SECOND_DOMAIN ? toOther(request) : send(request)));
  const added = await markAdded(kit.deps, kit.alice, SECOND_DOMAIN);
  const opened = await openSignIn(kit.deps, { userId: kit.alice, addedCompanyId: added.id, scopes: ["orders:read"], target: { kind: "new" }, source: "poppy_sign_in" });
  if ("error" in opened) throw new Error(opened.error);
  const started = await startSignIn(kit.deps, { userId: kit.alice, loginSessionId: LOGIN_SESSION, signInId: opened.signInId, label: null });
  if (!("authorizationUrl" in started)) throw new Error("the sign-in did not start");
  const location = new URL(await other.auth.approve(started.authorizationUrl, { decision: "approve", account: "personal" }));
  await finishSignIn(kit.deps, { userId: kit.alice, loginSessionId: LOGIN_SESSION, query: Object.fromEntries(location.searchParams) });
  const [account] = await kit.deps.db.select().from(poppyAccounts).where(eq(poppyAccounts.addedCompanyId, added.id));
  return { other, added, accountId: account!.id };
}

describe("signOutAccount", () => {
  it("revokes the refresh token with the assertion and no proof, keeps the Company User ID, and sends no token after", async () => {
    const kit = await setup();
    const accountId = await kit.signIn();
    const before = await kit.account(accountId);
    const token = refreshTokenOf(before);
    expect(before.dpopKeyId).not.toBeNull();

    expect(await signOutAccount(kit.deps, kit.alice, accountId)).toEqual({ confirmed: true });

    const [revoke] = revokes(kit.mock);
    expect(revokes(kit.mock)).toHaveLength(1);
    expect(form(revoke!).get("token_type_hint")).toBe("refresh_token");
    expect(form(revoke!).get("client_assertion_type")).toBe("urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
    expect(form(revoke!).get("client_assertion")).toMatch(/^eyJ/);
    expect(revoke!.headers.dpop).toBeUndefined();
    expect(kit.mock.auth.isRevoked(token)).toBe(true);

    const after = await kit.account(accountId);
    expect(after).toMatchObject({
      status: "signed_out",
      signedOutBy: "user",
      refreshTokenCiphertext: null,
      retiredRefreshTokensCiphertext: null,
      accessTokenCiphertext: null,
      dpopKeyId: null,
      refreshGeneration: before.refreshGeneration + 1,
    });
    expect(await kit.deps.db.select().from(poppyKeys).where(eq(poppyKeys.id, before.dpopKeyId!))).toEqual([]);
    const [added] = await kit.deps.db.select().from(poppyAddedCompanies).where(eq(poppyAddedCompanies.id, kit.added.id));
    expect(added!.companyUserId).toBe(kit.added.companyUserId);

    const sent = kit.mock.requests.length;
    expect(await kit.orders(accountId)).toEqual({ type: "signed_out", by: "user" });
    expect(kit.mock.requests).toHaveLength(sent);
    await kit.orders();
    expect(kit.mock.requests.slice(sent).every((request) => request.headers.authorization === undefined)).toBe(true);
  });

  it("signs out here when the revoke endpoint is down, keeps the token retired, and confirms on a second sign-out", async () => {
    const kit = await setup();
    const accountId = await kit.signIn();
    const token = refreshTokenOf(await kit.account(accountId));
    kit.mock.knobs.revokeDown = true;

    expect(await signOutAccount(kit.deps, kit.alice, accountId)).toEqual({ confirmed: false });
    const signedOut = await kit.account(accountId);
    expect(signedOut).toMatchObject({ status: "signed_out", signedOutBy: "user", refreshTokenCiphertext: null });
    expect(signedOut.retiredRefreshTokensCiphertext).not.toBeNull();
    expect(kit.mock.auth.isRevoked(token)).toBe(false);
    const [row] = (await listCompaniesForPage(kit.deps, asLoginSessionUser(kit.alice))).added;
    expect(row!.accounts).toEqual([expect.objectContaining({ id: accountId, name: "Account 1", status: "signed_out", signOutUnconfirmed: true })]);

    kit.mock.knobs.revokeDown = false;
    expect(await signOutAccount(kit.deps, kit.alice, accountId)).toEqual({ confirmed: true });
    expect(kit.mock.auth.isRevoked(token)).toBe(true);
    expect((await kit.account(accountId)).retiredRefreshTokensCiphertext).toBeNull();
    expect(revokes(kit.mock).map((request) => request.status)).toEqual([503, 200]);
  });

  it("revokes the refresh token a step-up replaced, without waiting for it", async () => {
    const kit = await setup();
    const accountId = await kit.signIn();
    const replaced = refreshTokenOf(await kit.account(accountId));
    const stepUp = await kit.open(["orders:write"], { kind: "account", accountId });
    const location = await kit.approve(await kit.start(stepUp));
    await finishSignIn(kit.deps, { userId: kit.alice, loginSessionId: LOGIN_SESSION, query: Object.fromEntries(location.searchParams) });
    await settleBackground();
    const after = await kit.account(accountId);
    expect(after.scopes).toBe("orders:read orders:write");
    expect(refreshTokenOf(after)).not.toBe(replaced);
    expect(kit.mock.auth.isRevoked(replaced)).toBe(true);
    expect(after.retiredRefreshTokensCiphertext).toBeNull();
    expect(form(revokes(kit.mock)[0]!).get("token_type_hint")).toBe("refresh_token");
  });

  it("answers null for an account the app user does not own and changes nothing", async () => {
    const kit = await setup();
    const accountId = await kit.signIn();
    const before = await kit.account(accountId);
    expect(await signOutAccount(kit.deps, "bob", accountId)).toBeNull();
    expect(await signOutAccount(kit.deps, kit.alice, "pau_0000000000000000000000")).toBeNull();
    expect(await kit.account(accountId)).toEqual(before);
    expect(revokes(kit.mock)).toHaveLength(0);
  });

  it("lists accounts by label or by sign-in order, for the page and for poppy_companies", async () => {
    const kit = await setup();
    const first = await kit.signIn({ account: "personal", scopes: ["orders:read", "orders:write"] });
    kit.clock.advance(1_000);
    const second = await kit.signIn({ account: "business", label: "Work" });
    const page = await listCompaniesForPage(kit.deps, asLoginSessionUser(kit.alice));
    expect(page.added[0]!.accounts.map((account) => [account.id, account.name, account.scopes])).toEqual([
      [first, "Account 1", ["orders:read", "orders:write"]],
      [second, "Work", ["orders:read"]],
    ]);
    const tool = await listCompaniesForTool(kit.deps, kit.alice);
    expect(tool.status === "ok" && tool.data.added[0]!.accounts).toEqual([
      { id: first, label: null, status: "signed_in", signedOutBy: null, scopes: ["orders:read", "orders:write"] },
      { id: second, label: "Work", status: "signed_in", signedOutBy: null, scopes: ["orders:read"] },
    ]);
    expect(JSON.stringify([page, tool])).not.toMatch(/mock_(at|rt)_|eyJ/);
  });
});

describe("forgetCompany", () => {
  it("signs out first, then removes every account, sign-in, wait and key even when the revoke endpoint is down", async () => {
    const kit = await setup();
    const accountId = await kit.signIn();
    const pending = await kit.open(["orders:write"]);
    await kit.start(pending);
    await kit.deps.db.insert(poppyWaits).values({
      id: newLocalId("pwt"),
      userId: kit.alice,
      act: "sign_in",
      rowId: pending,
      eveSessionId: "eve_1",
      callId: "call_parked",
      sealedCallbackUrl: "sealed",
      deadline: new Date(kit.clock.now() + 60_000),
    });
    const keyIds = [(await kit.account(accountId)).dpopKeyId!, (await kit.row(pending)).dpopKeyId!];
    kit.mock.knobs.revokeDown = true;

    expect(await forgetCompany(kit.deps, asLoginSessionUser(kit.alice), kit.added.id)).toEqual({ signOutConfirmed: false });
    expect(revokes(kit.mock)).toHaveLength(1);
    expect(await kit.deps.db.select().from(poppyAccounts)).toEqual([]);
    expect(await kit.deps.db.select().from(poppySignIns)).toEqual([]);
    expect(await kit.deps.db.select().from(poppyWaits)).toEqual([]);
    expect(await kit.deps.db.select().from(poppyAddedCompanies)).toEqual([]);
    for (const id of keyIds) expect(await kit.deps.db.select().from(poppyKeys).where(eq(poppyKeys.id, id))).toEqual([]);
  });

  it("confirms the sign-out when the Company revokes every account", async () => {
    const kit = await setup();
    const personal = refreshTokenOf(await kit.account(await kit.signIn({ account: "personal" })));
    const business = refreshTokenOf(await kit.account(await kit.signIn({ account: "business" })));
    expect(await forgetCompany(kit.deps, asLoginSessionUser(kit.alice), kit.added.id)).toEqual({ signOutConfirmed: true });
    expect([kit.mock.auth.isRevoked(personal), kit.mock.auth.isRevoked(business)]).toEqual([true, true]);
  });
});

describe("account deletion", () => {
  async function authFor(db: PoppyDb) {
    vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-for-the-account-deletion-hook-0123456789");
    app.db = db;
    vi.resetModules();
    const { auth } = await import("../../server/utils/auth");
    return auth;
  }

  it("revokes every account at both Companies before the rows vanish", async () => {
    const kit = await setup();
    const mockAccount = await kit.signIn();
    const { other, accountId: otherAccount } = await withOtherCompany(kit);
    const tokens = [refreshTokenOf(await kit.account(mockAccount)), refreshTokenOf(await kit.account(otherAccount))];
    const seenAtRevoke: number[] = [];
    const route = kit.deps.fetch;
    kit.deps.fetch = async (request) => {
      if (request.url.pathname.endsWith("/oauth/revoke")) {
        seenAtRevoke.push((await kit.deps.db.select().from(poppyAccounts)).length);
      }
      return route(request);
    };
    app.deps = kit.deps;

    const auth = await authFor(kit.deps.db);
    await (await auth.$context).internalAdapter.deleteUser(kit.alice);

    expect(seenAtRevoke).toEqual([2, 2]);
    expect([kit.mock.auth.isRevoked(tokens[0]!), other.auth.isRevoked(tokens[1]!)]).toEqual([true, true]);
    expect(await kit.deps.db.select().from(user).where(eq(user.id, kit.alice))).toEqual([]);
    expect(await kit.deps.db.select().from(poppyAccounts)).toEqual([]);
    expect(await kit.deps.db.select().from(poppyAddedCompanies)).toEqual([]);
  });

  it("deletes the user through the cascade without revoking when Poppy is off", async () => {
    const kit = await setup();
    const token = refreshTokenOf(await kit.account(await kit.signIn()));
    app.deps = null;
    await forgetAllCompanies(kit.alice);
    const auth = await authFor(kit.deps.db);
    await (await auth.$context).internalAdapter.deleteUser(kit.alice);
    expect(kit.mock.auth.isRevoked(token)).toBe(false);
    expect(revokes(kit.mock)).toHaveLength(0);
    expect(await kit.deps.db.select().from(poppyAccounts)).toEqual([]);
    expect(await kit.deps.db.select().from(user)).toEqual([]);
  });
});
