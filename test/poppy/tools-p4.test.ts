import { ConnectionAuthorizationFailedError } from "eve/connections";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import poppyCompanies from "../../agent/tools/poppy_companies";
import poppyProposeCompany from "../../agent/tools/poppy_propose_company";
import { poppyAddedCompanies } from "../../server/db/schema/poppy";
import { confirmAdd } from "../../server/utils/poppy/added-companies";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import { CONNECT_USER_ISSUER } from "../../shared/connect";
import { createMockCompany, expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { resolveNoAgent, testDeps } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { asLoginSessionUser, insertUser } from "./helpers/fixtures";
import { serveInternalApi } from "./helpers/internal-api";

type ToolContext = Parameters<typeof poppyProposeCompany.execute>[1];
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

function context(auth: Auth, getToken: ToolContext["getToken"] = vi.fn()): ToolContext {
  return {
    callId: "toolu_01",
    session: { id: "eve_session_1", auth: { current: auth } },
    getToken,
  } as unknown as ToolContext;
}

const appUser = (userId: string): Auth => ({ principalType: "user", principalId: userId, authenticator: CONNECT_USER_ISSUER });

async function setup() {
  const company = createMockCompany({ resolveAgent: resolveNoAgent });
  mock = company;
  const deps = await testDeps(company);
  const alice = await insertUser(deps.db, "alice");
  return { deps, alice, calls: serveInternalApi(deps) };
}

function expectNothingSecret(result: unknown) {
  const json = JSON.stringify(result);
  expect(json).not.toContain("eyJ");
  expect(json).not.toContain("/eve/v1/");
  expect(json).not.toMatch(/usr_[A-Za-z0-9_-]{22}/);
}

function userDecidesInside(deps: PoppyDeps, userId: string) {
  return vi.fn(async (_provider: unknown, options: { connection: { url: string } }) => {
    const id = new URL(options.connection.url).pathname.split("/").at(-1)!;
    await confirmAdd(deps, asLoginSessionUser(userId), id);
    return { token: `poppy:add:${id}:settled` };
  });
}

describe("poppy_propose_company", () => {
  it("sends the app user id, the Eve session id and the call id from the context", async () => {
    const { deps, alice, calls } = await setup();
    const getToken = userDecidesInside(deps, alice);
    const result = await poppyProposeCompany.execute({ domain: "mock.test" }, context(appUser(alice), getToken as ToolContext["getToken"]));

    expect(calls[0]).toMatchObject({
      method: "POST",
      path: "/api/internal/poppy/companies/propose",
      body: { userId: alice, eveSessionId: "eve_session_1", callId: "toolu_01", domain: "mock.test" },
    });
    expect(result).toEqual({
      status: "ok",
      company: "mock.test",
      data: { domain: "mock.test", added: true },
      companyText: [{ source: "company", company: "mock.test", text: "Name: Mock Company", truncated: false }],
    });
    expectNothingSecret(result);
  });

  it("returns needs_user with the page link when the wait ends without a decision", async () => {
    const { deps, alice } = await setup();
    const cancelled = vi.fn(async () => {
      throw new ConnectionAuthorizationFailedError("poppy", { reason: "sign_in_cancelled" });
    });
    const result = await poppyProposeCompany.execute({ domain: "mock.test" }, context(appUser(alice), cancelled));
    const [row] = await deps.db.select().from(poppyAddedCompanies);
    expect(result).toEqual({ status: "needs_user", act: "add", url: `${deps.config.identityOrigin}/poppy/add/${row!.id}` });
    expectNothingSecret(result);
  });

  it("refuses a domain off the allowlist without waiting", async () => {
    const { alice } = await setup();
    const getToken = vi.fn();
    const result = await poppyProposeCompany.execute({ domain: "shop.example.com" }, context(appUser(alice), getToken));
    expect(result).toMatchObject({ status: "error", code: "company_not_allowed" });
    expect(getToken).not.toHaveBeenCalled();
  });

  it.each<[string, Auth]>([
    ["an eve principal", { principalType: "user", principalId: "eve:slack:U123", authenticator: CONNECT_USER_ISSUER }],
    ["another authenticator", { principalType: "user", principalId: "user_1", authenticator: "slack" }],
    ["the app itself", { principalType: "app", principalId: "app", authenticator: CONNECT_USER_ISSUER }],
    ["no caller", undefined],
  ])("answers not_linked to %s without a request", async (_name, auth) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const expected = { status: "error", code: "not_linked", message: "Link your account in Settings to use Poppy." };
    expect(await poppyProposeCompany.execute({ domain: "mock.test" }, context(auth))).toEqual(expected);
    expect(await poppyCompanies.execute({}, context(auth))).toEqual(expected);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("answers internal_unavailable when the app cannot be reached and poppy_not_configured when Poppy is off", async () => {
    vi.stubEnv("INTERNAL_API_SECRET", "secret");
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("fetch failed");
    }));
    expect(await poppyProposeCompany.execute({ domain: "mock.test" }, context(appUser("user_1"))))
      .toMatchObject({ status: "error", code: "internal_unavailable" });

    serveInternalApi(null);
    expect(await poppyProposeCompany.execute({ domain: "mock.test" }, context(appUser("user_1"))))
      .toMatchObject({ status: "error", code: "poppy_not_configured" });
    expect(await poppyCompanies.execute({}, context(appUser("user_1"))))
      .toMatchObject({ status: "error", code: "poppy_not_configured" });
  });
});

describe("poppy_companies", () => {
  it("lists the app user's Companies with no secret in the result", async () => {
    const { deps, alice, calls } = await setup();
    await poppyProposeCompany.execute({ domain: "mock.test" }, context(appUser(alice), userDecidesInside(deps, alice) as ToolContext["getToken"]));
    const result = await poppyCompanies.execute({}, context(appUser(alice)));

    expect(calls.at(-1)).toMatchObject({ method: "GET", path: "/api/internal/poppy/companies", query: { userId: alice } });
    expect(result).toMatchObject({ status: "ok", company: null, data: { added: [{ domain: "mock.test" }], waiting: [] } });
    expectNothingSecret(result);
  });
});
