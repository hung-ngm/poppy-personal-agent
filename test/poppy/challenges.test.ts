import { eq } from "drizzle-orm";
import { ConnectionAuthorizationFailedError } from "eve/connections";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import poppyApiCall from "../../agent/tools/poppy_api_call";
import { poppyAccounts, poppyCompanies, poppySignIns } from "../../server/db/schema/poppy";
import { settleBackground } from "../../server/utils/poppy/accounts";
import { callApi } from "../../server/utils/poppy/api-call";
import { chooseAccount, parseChallenges } from "../../server/utils/poppy/challenges";
import { poppyMessage } from "../../server/utils/poppy/message";
import { cancelSignIn, finishSignIn } from "../../server/utils/poppy/sign-in";
import { CONNECT_USER_ISSUER } from "../../shared/connect";
import type { PoppyAccountSummary, PoppyApiCallInput, PoppyMessageRequest } from "../../shared/types/poppy";
import { expectNoViolations } from "./mock-company";
import type { MockAccount } from "./mock-company/authorization-server";
import type { MockKnobs } from "./mock-company/knobs";
import { CLOCK_START } from "./helpers/clock";
import { withPoppyEnv } from "./helpers/env";
import { serveInternalApi } from "./helpers/internal-api";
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
});

async function setup(knobs: Partial<MockKnobs> = {}) {
  kit = await signInKit(knobs);
  return kit;
}

describe("parseChallenges", () => {
  it("reads every challenge of a multi-challenge header, with both schemes", () => {
    expect(parseChallenges("Bearer scope=\"orders:read\", DPoP scope=\"orders:read orders:write\", algs=\"ES256\"")).toEqual([
      { scheme: "Bearer", error: null, scope: ["orders:read"] },
      { scheme: "DPoP", error: null, scope: ["orders:read", "orders:write"] },
    ]);
  });

  it("reads quoted values with commas and escapes, unquoted values, and skips other schemes", () => {
    expect(parseChallenges("Basic realm=\"a, b\", Bearer realm=\"x,y\", error=invalid_token, DPoP error=\"insufficient_scope\", scope=\"a \\\"b\\\" c\", algs=\"ES256\""))
      .toEqual([
        { scheme: "Bearer", error: "invalid_token", scope: null },
        { scheme: "DPoP", error: "insufficient_scope", scope: ["a", "\"b\"", "c"] },
      ]);
    expect(parseChallenges("Negotiate abc123==, bearer")).toEqual([{ scheme: "Bearer", error: null, scope: null }]);
    expect(parseChallenges(null)).toEqual([]);
    expect(parseChallenges("")).toEqual([]);
  });
});

describe("chooseAccount", () => {
  const account = (id: string, status: "signed_in" | "signed_out", scopes: string[]): PoppyAccountSummary =>
    ({ id, label: null, status, signedOutBy: status === "signed_out" ? "user" : null, scopes });
  const choose = (input: Partial<Parameters<typeof chooseAccount>[1]>) =>
    chooseAccount({} as never, { accounts: [], needed: ["orders:read"], sentWith: null, requested: null, ...input });
  const reader = account("pau_reader", "signed_in", ["orders:read"]);
  const writer = account("pau_writer", "signed_in", ["orders:read", "orders:write"]);
  const gone = account("pau_gone", "signed_out", ["orders:read"]);

  it("answers scope_unknown when needed is null", () => {
    expect(choose({ needed: null, accounts: [reader] })).toEqual({ kind: "error", code: "scope_unknown" });
  });

  it("sends with a requested signed-in account that covers needed", () => {
    expect(choose({ requested: "pau_reader", accounts: [reader, writer] })).toEqual({ kind: "send_with", accountId: "pau_reader" });
  });

  it("signs in a requested signed-in account that lacks a scope", () => {
    expect(choose({ requested: "pau_reader", needed: ["orders:write"], accounts: [reader, writer] }))
      .toEqual({ kind: "sign_in", target: { kind: "account", accountId: "pau_reader" } });
  });

  it("answers signed_out for a requested signed-out account", () => {
    expect(choose({ requested: "pau_gone", accounts: [gone, reader] })).toEqual({ kind: "error", code: "signed_out" });
  });

  it("steps up the account whose token the request carried", () => {
    expect(choose({ sentWith: "pau_writer", needed: ["orders:admin"], accounts: [reader, writer] }))
      .toEqual({ kind: "sign_in", target: { kind: "account", accountId: "pau_writer" } });
  });

  it("sends with the one signed-in account that covers needed when no token was sent", () => {
    expect(choose({ accounts: [reader, gone] })).toEqual({ kind: "send_with", accountId: "pau_reader" });
  });

  it("signs in the one signed-in account that lacks a scope when no token was sent", () => {
    expect(choose({ needed: ["orders:write"], accounts: [reader] })).toEqual({ kind: "sign_in", target: { kind: "account", accountId: "pau_reader" } });
  });

  it("asks to choose between two or more signed-in accounts", () => {
    expect(choose({ accounts: [reader, writer] })).toEqual({ kind: "error", code: "account_choice_needed" });
  });

  it("answers signed_out when only a signed-out account exists", () => {
    expect(choose({ accounts: [gone] })).toEqual({ kind: "error", code: "signed_out" });
  });

  it("signs in a new account when there are none", () => {
    expect(choose({ accounts: [] })).toEqual({ kind: "sign_in", target: { kind: "new" } });
  });
});

const scope = (k: SignInKit, callId = "call_1") => ({ userId: k.alice, eveSessionId: "eve_1", callId });
const ordersSent = (k: SignInKit) => k.mock.requests.filter((request) => request.host === k.mock.hosts.api && request.path === "/shop/orders");

async function complete(k: SignInKit, signInId: string, account: MockAccount = "personal", grant?: string[]) {
  const location = await k.approve(await k.start(signInId), account, grant);
  await finishSignIn(k.deps, { userId: k.alice, loginSessionId: LOGIN_SESSION, query: Object.fromEntries(location.searchParams) });
  expect((await k.row(signInId)).status).toBe("completed");
}

describe("poppy_api_call after a challenge", () => {
  const listOrders = (k: SignInKit, extra: Partial<PoppyApiCallInput> = {}, callId?: string) =>
    callApi(k.deps, scope(k, callId), { domain: "mock.test", operation: "listOrders", ...extra });

  it("parks on a new sign-in, then sends the request once more with the account's token: twice in total", async () => {
    const k = await setup();
    const parked = await listOrders(k);
    expect(parked).toMatchObject({ status: "park", act: "sign_in", signInId: expect.stringMatching(/^psi_/), url: expect.stringContaining("/poppy/sign-in/psi_") });
    if (parked.status !== "park" || parked.act !== "sign_in") throw new Error("expected a sign-in park");
    expect(await k.row(parked.signInId)).toMatchObject({ scopes: "orders:read", followUps: [{ tool: "poppy_api_call", sentAt: null }] });

    expect(await listOrders(k)).toEqual(parked);
    await complete(k, parked.signInId);
    const answered = await listOrders(k);
    expect(answered).toMatchObject({ status: "ok", data: { httpStatus: 200 } });
    if (answered.status !== "ok") throw new Error("expected ok");
    expect(answered.companyText[0]!.text).toContain("ord-1");
    expect(ordersSent(k)).toHaveLength(2);
    expect(ordersSent(k)[0]!.headers.authorization).toBeUndefined();
    expect(ordersSent(k)[1]!.headers.authorization).toMatch(/^DPoP mock_at_/);
    expect((await k.row(parked.signInId)).followUps[0]!.sentAt).toBe(new Date(CLOCK_START).toISOString());
  });

  it("returns scope_not_granted on a second challenge after sign-in and opens no other attempt", async () => {
    const k = await setup();
    const parked = await listOrders(k);
    if (parked.status !== "park" || parked.act !== "sign_in") throw new Error("expected a sign-in park");
    await complete(k, parked.signInId);
    k.intercept(async (request, send) => request.url.pathname === "/shop/orders"
      ? { type: "answered", status: 403, headers: new Headers({ "www-authenticate": "DPoP error=\"insufficient_scope\", scope=\"orders:admin\"" }), body: "{}" }
      : send(request));
    expect(await listOrders(k)).toMatchObject({ status: "error", code: "scope_not_granted" });
    expect(await k.deps.db.select().from(poppySignIns)).toHaveLength(1);
  });

  it("sends with the one signed-in account that covers the challenge, without asking", async () => {
    const k = await setup();
    await k.signIn();
    expect(await listOrders(k, {}, "call_2")).toMatchObject({ status: "ok", data: { httpStatus: 200, resent: 1 } });
    expect(ordersSent(k).map((request) => request.headers.authorization === undefined)).toEqual([true, false]);
  });

  it("reads the Company again when its stored metadata expired, so a challenge parks on a sign-in the Company now offers", async () => {
    const k = await setup({ authorizationCodeGrant: false });
    expect(await listOrders(k, {}, "call_stale")).toMatchObject({ status: "error", code: "sign_in_unsupported" });
    k.mock.knobs.authorizationCodeGrant = true;
    await k.deps.db.update(poppyCompanies).set({ expiresAt: new Date(k.clock.now()) });
    expect(await listOrders(k, {}, "call_fresh")).toMatchObject({ status: "park", act: "sign_in" });
  });

  it("answers signed_out after a sign-out and opens no sign-in attempt", async () => {
    const k = await setup();
    const accountId = await k.signIn();
    await k.deps.db.update(poppyAccounts).set({ status: "signed_out", signedOutBy: "user" }).where(eq(poppyAccounts.id, accountId));
    const before = await k.deps.db.select().from(poppySignIns);
    expect(await listOrders(k, {}, "call_2")).toMatchObject({ status: "error", code: "signed_out" });
    expect(await listOrders(k, { account: accountId }, "call_3")).toMatchObject({ status: "error", code: "signed_out" });
    expect(await k.deps.db.select().from(poppySignIns)).toEqual(before);
  });

  it("answers the declined sign-in once, then treats the next run as a fresh call", async () => {
    const k = await setup();
    const parked = await listOrders(k);
    if (parked.status !== "park" || parked.act !== "sign_in") throw new Error("expected a sign-in park");
    await cancelSignIn(k.deps, k.alice, parked.signInId);
    expect(await listOrders(k)).toMatchObject({ status: "error", code: "sign_in_declined" });
    expect((await k.row(parked.signInId)).followUps[0]!.sentAt).not.toBeNull();
    const again = await listOrders(k);
    expect(again).toMatchObject({ status: "park" });
    expect(ordersSent(k)).toHaveLength(2);
  });

  it("asks which account to use when two are signed in, and sends with the one the model names", async () => {
    const k = await setup();
    await k.signIn({ account: "personal" });
    const business = await k.signIn({ account: "business" });
    expect(await listOrders(k, {}, "call_2")).toMatchObject({ status: "error", code: "account_choice_needed" });
    const answered = await listOrders(k, { account: business }, "call_3");
    expect(answered).toMatchObject({ status: "ok", data: { httpStatus: 200 } });
    if (answered.status !== "ok") throw new Error("expected ok");
    expect(answered.companyText[0]!.text).toContain("ord-9");
  });
});

describe("poppy_message after an authorization event", () => {
  const message = (k: SignInKit, overrides: Partial<PoppyMessageRequest> = {}): PoppyMessageRequest => ({
    ...scope(k),
    company: "mock.test",
    text: "What did I order?",
    conversation: null,
    readIndex: 0,
    deadline: k.clock.now() + 600_000,
    textBudget: 8_000,
    ...overrides,
  });
  const posts = (k: SignInKit) => k.mock.requests.filter((request) =>
    request.method === "POST" && request.host === k.mock.hosts.api && request.path.startsWith("/poppy/conversations") && !request.path.endsWith("/close"));

  it("posts the message once, parks, then reads the answer with the account's token", async () => {
    const k = await setup({ authorizationEvent: true });
    const first = await poppyMessage(k.deps, message(k));
    expect(first.park).toMatchObject({ status: "park", act: "sign_in" });
    expect(first.result).toEqual({ status: "needs_user", act: "sign_in", url: first.park!.url });
    expect(posts(k)).toHaveLength(1);
    expect(await poppyMessage(k.deps, message(k))).toMatchObject({ park: first.park });
    expect(posts(k)).toHaveLength(1);

    await complete(k, first.park!.signInId);
    const after = await poppyMessage(k.deps, message(k));
    expect(after.park).toBeUndefined();
    expect(after.result).toMatchObject({ status: "ok", data: { signInRequested: false } });
    if (after.result.status !== "ok") throw new Error("expected ok");
    expect(after.result.companyText.map((item) => item.text).join(" ")).toContain("Your orders: ord-1");
    expect(posts(k)).toHaveLength(1);
    const reads = k.mock.requests.filter((request) => request.method === "GET" && request.path.endsWith("/events"));
    expect(reads.at(-1)!.headers.authorization).toMatch(/^DPoP mock_at_/);
  });

  it("keeps the Company's text and stops with sign_in when the Company offers no sign-in", async () => {
    const k = await setup({ authorizationEvent: true, issuer: false });
    const step = await poppyMessage(k.deps, message(k));
    expect(step.park).toBeUndefined();
    expect(step.result).toMatchObject({ status: "ok", data: { stoppedBecause: "sign_in", signInRequested: true } });
  });
});

describe("the poppy_api_call tool", () => {
  type ToolContext = Parameters<typeof poppyApiCall.execute>[1];
  const context = (userId: string, getToken: ToolContext["getToken"]) => ({
    callId: "toolu_01",
    session: { id: "eve_session_1", auth: { current: { principalType: "user", principalId: userId, authenticator: CONNECT_USER_ISSUER } } },
    getToken,
  }) as unknown as ToolContext;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("waits on the sign-in and returns the answer of the follow-up, without a second tool call", async () => {
    const k = await setup();
    serveInternalApi(k.deps);
    const getToken = vi.fn(async (_provider: unknown, options: { connection: { url: string } }) => {
      const id = new URL(options.connection.url).pathname.split("/").at(-1)!;
      await complete(k, id);
      return { token: `poppy:sign_in:${id}:settled` };
    });
    const result = await poppyApiCall.execute({ domain: "mock.test", operation: "listOrders" }, context(k.alice, getToken as ToolContext["getToken"]));
    expect(result).toMatchObject({ status: "ok", data: { httpStatus: 200 } });
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(ordersSent(k)).toHaveLength(2);
  });

  it("returns needs_user with the sign-in page when the wait ends first", async () => {
    const k = await setup();
    serveInternalApi(k.deps);
    const getToken = vi.fn(async () => {
      throw new ConnectionAuthorizationFailedError("poppy", { reason: "sign_in_cancelled" });
    });
    const result = await poppyApiCall.execute({ domain: "mock.test", operation: "listOrders" }, context(k.alice, getToken));
    expect(result).toMatchObject({ status: "needs_user", act: "sign_in", url: expect.stringContaining("/poppy/sign-in/psi_") });
  });
});
