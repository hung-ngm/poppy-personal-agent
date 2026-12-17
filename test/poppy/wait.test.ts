import { eq } from "drizzle-orm";
import { ConnectionAuthorizationFailedError, ConnectionAuthorizationRequiredError } from "eve/connections";
import type { ToolContext } from "eve/tools";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { awaitUser, POPPY_WAIT_CAP_MS, poppyWait, waitAuthKey } from "../../agent/lib/poppy-wait";
import { poppyAddedCompanies, poppyWaits } from "../../server/db/schema/poppy";
import { confirmAdd, declineAdd, proposeCompany } from "../../server/utils/poppy/added-companies";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import { openSecret } from "../../server/utils/poppy/kek";
import { actPageUrl, isPoppyCallbackUrl, storeCallbackUrl, waitState, wake, WAIT_CAP_MS } from "../../server/utils/poppy/waits";
import { createMockCompany, expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { fakeClock } from "./helpers/clock";
import { resolveNoAgent, TEST_IDENTITY_ORIGIN, testConfig, testDeps } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { asLoginSessionUser, insertUser } from "./helpers/fixtures";
import { serveInternalApi } from "./helpers/internal-api";

let mock: MockCompany | undefined;
let env: Awaited<ReturnType<typeof withPoppyEnv>>;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => {
  if (mock) expectNoViolations(mock);
  mock = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const callbackUrl = (attempt: string, origin = TEST_IDENTITY_ORIGIN) => `${origin}/eve/v1/connections/poppy.add.x/callback/${attempt}/tok_${attempt}`;

async function proposed() {
  const company = createMockCompany({ resolveAgent: resolveNoAgent });
  mock = company;
  const clock = fakeClock();
  const deps = await testDeps(company, { now: clock.now, sleep: clock.sleep });
  const alice = await insertUser(deps.db, "alice");
  const bob = await insertUser(deps.db, "bob");
  const response = await proposeCompany(deps, { userId: alice, eveSessionId: "eve_1", callId: "call_1" }, "mock.test");
  if (response.kind !== "wait") throw new Error("expected a wait");
  return { deps, clock, alice, bob, id: response.wait.id };
}

function park(deps: PoppyDeps, alice: string, id: string, callId: string, url = callbackUrl(callId)) {
  return storeCallbackUrl(deps, { userId: alice, eveSessionId: "eve_1", callId, act: "add", id, callbackUrl: url });
}

function recordGets() {
  const urls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    expect(init).toMatchObject({ method: "GET", redirect: "manual" });
    urls.push(url);
    return new Response(null, { status: 200 });
  }));
  return urls;
}

describe("the Nuxt half of the wait", () => {
  it("maps each act to its page on the identity origin", () => {
    const config = testConfig();
    expect(actPageUrl(config, "add", "pac_1")).toBe(`${TEST_IDENTITY_ORIGIN}/poppy/add/pac_1`);
    expect(actPageUrl(config, "sign_in", "psi_1")).toBe(`${TEST_IDENTITY_ORIGIN}/poppy/sign-in/psi_1`);
    expect(actPageUrl(config, "approval", "pop_1")).toBe(`${TEST_IDENTITY_ORIGIN}/poppy/approve/pop_1`);
  });

  it("reads the state of the app user's own row only", async () => {
    const { deps, alice, bob, id } = await proposed();
    expect(await waitState(deps, "add", id, alice)).toEqual({ state: "open" });
    expect(await waitState(deps, "add", id, bob)).toBeUndefined();
    expect(await waitState(deps, "sign_in", id, alice)).toBeUndefined();
    await declineAdd(deps, asLoginSessionUser(alice), id);
    expect(await waitState(deps, "add", id, alice)).toEqual({ state: "settled" });
  });

  it("stores only an Eve callback URL on the identity origin or the production host", async () => {
    const { deps, alice, id } = await proposed();
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "agent-prod.vercel.app");
    for (const url of [
      "https://evil.test/eve/v1/connections/x/callback/a/b",
      `${callbackUrl("a")}?code=1`,
      `${callbackUrl("a")}#frag`,
      `${TEST_IDENTITY_ORIGIN}/eve/v1/connections/x/callback/a`,
      `${TEST_IDENTITY_ORIGIN}/eve/v1/connections/x/callback/a/../b`,
      "not a url",
    ]) {
      expect(await park(deps, alice, id, "call_1", url), url).toBeUndefined();
    }
    expect(await deps.db.select().from(poppyWaits)).toEqual([]);
    expect(await park(deps, alice, id, "call_1", callbackUrl("a", "https://agent-prod.vercel.app"))).toBeDefined();
  });

  it("accepts the loopback host eve dev mints its callbacks on only while the identity origin is local", () => {
    const devCallback = "http://127.0.0.1:59850/eve/v1/connections/poppy.add.x/callback/a/b";
    expect(isPoppyCallbackUrl(testConfig({ identityOrigin: "http://localhost:3000" }), devCallback)).toBe(true);
    expect(isPoppyCallbackUrl(testConfig(), devCallback)).toBe(false);
    expect(isPoppyCallbackUrl(testConfig({ identityOrigin: "http://localhost:3000" }), "http://10.0.0.1:59850/eve/v1/connections/x/callback/a/b")).toBe(false);
  });

  it("refuses a missing row, another app user's row, and a settled row", async () => {
    const { deps, alice, bob, id } = await proposed();
    expect(await park(deps, bob, id, "call_1")).toBeUndefined();
    expect(await park(deps, alice, "pac_0000000000000000000000", "call_1")).toBeUndefined();
    await confirmAdd(deps, asLoginSessionUser(alice), id);
    expect(await park(deps, alice, id, "call_1")).toBeUndefined();
    expect(await deps.db.select().from(poppyWaits)).toEqual([]);
  });

  it("seals the callback URL to its row and keeps one row per call", async () => {
    const { deps, clock, alice, id } = await proposed();
    expect(await park(deps, alice, id, "call_1", callbackUrl("first"))).toEqual({
      displayName: "Add mock.test",
      instructions: "Open this page while signed in to add or decline this Company.",
    });
    await park(deps, alice, id, "call_1", callbackUrl("second"));
    const rows = await deps.db.select().from(poppyWaits);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({ userId: alice, act: "add", rowId: id, eveSessionId: "eve_1", callId: "call_1" });
    expect(row!.id).toMatch(/^pwt_[A-Za-z0-9_-]{22}$/);
    expect(row!.deadline.getTime()).toBe(clock.now() + WAIT_CAP_MS);
    expect(row!.sealedCallbackUrl).not.toContain("/eve/v1/");
    expect(openSecret(row!.sealedCallbackUrl, `poppy_waits.sealed_callback_url:${row!.id}`)).toBe(callbackUrl("second"));
    expect(() => openSecret(row!.sealedCallbackUrl, "poppy_waits.sealed_callback_url:pwt_other")).toThrow();
  });

  it("wakes every call parked on the row once, then has nothing left to wake", async () => {
    const { deps, alice, id } = await proposed();
    await park(deps, alice, id, "call_1");
    await park(deps, alice, id, "call_2");
    const urls = recordGets();

    expect(await confirmAdd(deps, asLoginSessionUser(alice), id)).toBe("added");
    expect(urls.sort()).toEqual([callbackUrl("call_1"), callbackUrl("call_2")]);
    expect(await deps.db.select().from(poppyWaits).where(eq(poppyWaits.rowId, id))).toEqual([]);

    await wake(deps, "add", id);
    expect(urls).toHaveLength(2);
  });

  it("drops a wait past its deadline without a GET, and swallows a failed GET", async () => {
    const { deps, clock, alice, id } = await proposed();
    await park(deps, alice, id, "call_1");
    clock.advance(WAIT_CAP_MS + 1);
    await park(deps, alice, id, "call_2");
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(url);
      throw new TypeError("fetch failed");
    }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await wake(deps, "add", id);
    expect(urls).toEqual([callbackUrl("call_2")]);
    expect(errors).toHaveBeenCalledOnce();
    expect(String(errors.mock.calls[0]![0])).not.toContain("/eve/v1/");
    expect(await deps.db.select().from(poppyWaits)).toEqual([]);
    errors.mockRestore();
  });
});

type AwaitContext = Pick<ToolContext, "getToken" | "callId" | "session">;

const user = (id: string) => ({ type: "user" as const, id });
const connectionFor = (pageUrl: string, callId = "call:1/x") =>
  ({ url: `${pageUrl}#session=${encodeURIComponent("eve 1")}&call=${encodeURIComponent(callId)}` });

function awaitContext(getToken: AwaitContext["getToken"], callId = "call:1/x"): AwaitContext {
  return { getToken, callId, session: { id: "eve 1" } as AwaitContext["session"] };
}

describe("the Eve half of the wait", () => {
  it("asks for the page while the row is open and returns the marker once it settles", async () => {
    const { deps, alice, id } = await proposed();
    serveInternalApi(deps);
    const connection = connectionFor(actPageUrl(deps.config, "add", id));
    await expect(poppyWait.getToken({ principal: user(alice), connection })).rejects.toBeInstanceOf(ConnectionAuthorizationRequiredError);
    await declineAdd(deps, asLoginSessionUser(alice), id);
    expect(await poppyWait.getToken({ principal: user(alice), connection })).toEqual({ token: `poppy:add:${id}:settled` });
  });

  it("fails without a grant for a missing row or another app user's row", async () => {
    const { deps, bob, id } = await proposed();
    serveInternalApi(deps);
    const connection = connectionFor(actPageUrl(deps.config, "add", id));
    const missing = poppyWait.getToken({ principal: user(bob), connection });
    await expect(missing).rejects.toBeInstanceOf(ConnectionAuthorizationFailedError);
    await expect(missing).rejects.toMatchObject({ reason: "poppy_row_missing" });
  });

  it("ends the wait on a forged callback without changing the row", async () => {
    const { deps, alice, id } = await proposed();
    serveInternalApi(deps);
    const connection = connectionFor(actPageUrl(deps.config, "add", id));
    const token = await poppyWait.completeAuthorization({
      principal: user(alice),
      connection,
      callbackUrl: callbackUrl("forged"),
      callback: { method: "POST", params: { status: "added" }, body: "status=added" },
    });
    expect(token).toEqual({ token: `poppy:add:${id}:settled` });
    const [row] = await deps.db.select().from(poppyAddedCompanies).where(eq(poppyAddedCompanies.id, id));
    expect(row).toMatchObject({ status: "proposed", companyUserId: null });
  });

  it("parks with the ids from the fragment and shows the page without them, for one hour", async () => {
    const { deps, alice, id } = await proposed();
    serveInternalApi(deps);
    const pageUrl = actPageUrl(deps.config, "add", id);
    const started = Date.now();
    const { challenge } = await poppyWait.startAuthorization({
      principal: user(alice),
      connection: connectionFor(pageUrl),
      callbackUrl: callbackUrl("att"),
    });
    expect(challenge).toMatchObject({
      url: pageUrl,
      displayName: "Add mock.test",
      instructions: "Open this page while signed in to add or decline this Company.",
    });
    expect(Math.abs(Date.parse(challenge.expiresAt!) - (started + POPPY_WAIT_CAP_MS))).toBeLessThan(5_000);
    const [row] = await deps.db.select().from(poppyWaits);
    expect(row).toMatchObject({ userId: alice, act: "add", rowId: id, eveSessionId: "eve 1", callId: "call:1/x" });
    expect(openSecret(row!.sealedCallbackUrl, `poppy_waits.sealed_callback_url:${row!.id}`)).toBe(callbackUrl("att"));
  });

  it("rethrows the required error so that Eve parks the call", async () => {
    const wait = { act: "add" as const, id: "pac_AAAAAAAAAAAAAAAAAAAAAA", url: `${TEST_IDENTITY_ORIGIN}/poppy/add/pac_AAAAAAAAAAAAAAAAAAAAAA` };
    const required = new ConnectionAuthorizationRequiredError("poppy");
    await expect(awaitUser(awaitContext(async () => {
      throw required;
    }), wait)).rejects.toBe(required);
  });

  it("turns a cancelled sign-in into needs_user with the page URL", async () => {
    const wait = { act: "add" as const, id: "pac_AAAAAAAAAAAAAAAAAAAAAA", url: `${TEST_IDENTITY_ORIGIN}/poppy/add/pac_AAAAAAAAAAAAAAAAAAAAAA` };
    const cancelled = async () => {
      throw new ConnectionAuthorizationFailedError("poppy", { reason: "sign_in_cancelled", retryable: false });
    };
    expect(await awaitUser(awaitContext(cancelled), wait)).toEqual({ status: "needs_user", act: "add", url: wait.url });
  });

  it("passes a per-call auth key and the page URL with the call's ids to Eve", async () => {
    const wait = { act: "add" as const, id: "pac_AAAAAAAAAAAAAAAAAAAAAA", url: `${TEST_IDENTITY_ORIGIN}/poppy/add/pac_AAAAAAAAAAAAAAAAAAAAAA` };
    const getToken = vi.fn(async () => ({ token: "poppy:add:settled" }));
    expect(await awaitUser(awaitContext(getToken, "toolu_01:ABC/def?ghi"), wait)).toBe("settled");
    expect(getToken).toHaveBeenCalledWith(poppyWait, {
      authKey: waitAuthKey(wait, "toolu_01:ABC/def?ghi"),
      connection: { url: `${wait.url}#session=eve%201&call=toolu_01%3AABC%2Fdef%3Fghi` },
    });
    const authKey = waitAuthKey(wait, "toolu_01:ABC/def?ghi");
    expect(authKey).toBe("poppy.add.pac_AAAAAAAAAAAAAAAAAAAAAA.toolu_01ABCdefghi");
    expect(authKey).toMatch(/^[A-Za-z0-9_.:-]+$/);
    expect(waitAuthKey(wait, "x".repeat(100))).toBe(`poppy.add.${wait.id}.${"x".repeat(40)}`);
  });
});
