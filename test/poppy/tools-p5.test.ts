import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import poppyApiCall from "../../agent/tools/poppy_api_call";
import poppyApiSearch from "../../agent/tools/poppy_api_search";
import { CONNECT_USER_ISSUER } from "../../shared/connect";
import { expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { fakeClock } from "./helpers/clock";
import { companyWithAgent } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";
import { serveInternalApi } from "./helpers/internal-api";

type ToolContext = Parameters<typeof poppyApiCall.execute>[1];
type Auth = { principalType: string; principalId: string; authenticator: string } | undefined;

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

function context(auth: Auth): ToolContext {
  return { callId: "toolu_01", session: { id: "eve_session_1", auth: { current: auth } } } as unknown as ToolContext;
}

const appUser = (userId: string): Auth => ({ principalType: "user", principalId: userId, authenticator: CONNECT_USER_ISSUER });

async function setup() {
  const made = await companyWithAgent({ clock: fakeClock() });
  mock = made.mock;
  const { deps } = made;
  const alice = await insertUser(deps.db, "alice");
  await markAdded(deps, alice, "mock.test");
  return { alice, calls: serveInternalApi(deps) };
}

describe("poppy_api_call input", () => {
  it("refuses a string body", () => {
    const schema = poppyApiCall.inputSchema as unknown as { safeParse(value: unknown): { success: boolean } };
    expect(schema.safeParse({ domain: "mock.test", operation: "addToCart", body: "{\"sku\":\"sku-1\"}" }).success).toBe(false);
    expect(schema.safeParse({ domain: "mock.test", operation: "addToCart", body: { sku: "sku-1", quantity: 1 } }).success).toBe(true);
  });
});

describe("the API tools", () => {
  it.each([
    ["no caller", undefined],
    ["an Eve principal", { principalType: "user", principalId: "eve:agent", authenticator: CONNECT_USER_ISSUER }],
    ["another issuer", { principalType: "user", principalId: "usr_1", authenticator: "https://other.test" }],
  ])("return not_linked and call nothing for %s", async (_case, auth) => {
    const { calls } = await setup();
    const notLinked = { status: "error", code: "not_linked", message: "Link your account in Settings to use Poppy." };
    expect(await poppyApiSearch.execute({ domain: "mock.test" }, context(auth))).toEqual(notLinked);
    expect(await poppyApiCall.execute({ domain: "mock.test", operation: "listProducts" }, context(auth))).toEqual(notLinked);
    expect(calls).toEqual([]);
  });

  it("send the app user id, the Eve session id and the call id", async () => {
    const { alice, calls } = await setup();
    const search = await poppyApiSearch.execute({ domain: "mock.test", query: "product" }, context(appUser(alice)));
    const call = await poppyApiCall.execute({ domain: "mock.test", operation: "getProduct", params: { id: "sku-1" } }, context(appUser(alice)));

    expect(calls.map(({ method, path, body }) => ({ method, path, body }))).toEqual([
      {
        method: "POST",
        path: "/api/internal/poppy/api/search",
        body: { userId: alice, eveSessionId: "eve_session_1", callId: "toolu_01", domain: "mock.test", query: "product" },
      },
      {
        method: "POST",
        path: "/api/internal/poppy/api/call",
        body: { userId: alice, eveSessionId: "eve_session_1", callId: "toolu_01", domain: "mock.test", operation: "getProduct", params: { id: "sku-1" } },
      },
    ]);
    expect(search).toMatchObject({ status: "ok", company: "mock.test", data: { detail: false } });
    expect(call).toMatchObject({ status: "ok", company: "mock.test", data: { httpStatus: 200 } });
  });

  it("tell the model not to repeat a call the internal API could not answer", async () => {
    const { alice } = await setup();
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("fetch failed");
    }));
    expect(await poppyApiCall.execute({ domain: "mock.test", operation: "addToCart", body: { sku: "sku-1", quantity: 1 } }, context(appUser(alice))))
      .toEqual({ status: "error", code: "internal_unavailable", message: "The request may or may not have reached the Company. Do not repeat it." });
  });
});
