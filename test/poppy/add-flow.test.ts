import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { poppyAddedCompanies, poppyCompanies } from "../../server/db/schema/poppy";
import {
  confirmAdd,
  declineAdd,
  getAddView,
  listCompaniesForPage,
  listCompaniesForTool,
  proposeCompany,
} from "../../server/utils/poppy/added-companies";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import type { SafeFetch } from "../../server/utils/poppy/fetch";
import { poppyMessage } from "../../server/utils/poppy/message";
import type { PoppyProposeResponse, PoppyWait } from "../../shared/types/poppy";
import { createMockCompany, expectNoViolations } from "./mock-company";
import { INJECTION_PROFILE } from "./mock-company/fixtures/injection";
import type { MockCompany } from "./mock-company";
import type { MockKnobs } from "./mock-company/knobs";
import { fakeClock } from "./helpers/clock";
import { companyWithAgent, resolveNoAgent, TEST_IDENTITY_ORIGIN, testConfig, testDeps } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { asLoginSessionUser, insertUser, markAdded } from "./helpers/fixtures";

const PAGE_URL = new RegExp(`^${TEST_IDENTITY_ORIGIN.replaceAll(".", "\\.")}/poppy/add/pac_[A-Za-z0-9_-]{22}$`);

let mock: MockCompany;
let env: Awaited<ReturnType<typeof withPoppyEnv>>;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => expectNoViolations(mock));

const scope = (userId: string, callId = "call_1") => ({ userId, eveSessionId: "eve_1", callId });

function counted(fetch: SafeFetch, beforeEach: () => Promise<void> = async () => {}): { fetch: SafeFetch; calls: () => number } {
  let calls = 0;
  return {
    fetch: async (request) => {
      calls++;
      await beforeEach();
      return fetch(request);
    },
    calls: () => calls,
  };
}

async function setup(options: { knobs?: Partial<MockKnobs>; allowlist?: readonly string[] } = {}) {
  mock = createMockCompany({ resolveAgent: resolveNoAgent, knobs: options.knobs });
  const config = testConfig(options.allowlist ? { companyAllowlist: options.allowlist } : {});
  const deps = await testDeps(mock, { config });
  return { deps, alice: await insertUser(deps.db, "alice"), bob: await insertUser(deps.db, "bob") };
}

function waitOf(response: PoppyProposeResponse): PoppyWait {
  if (response.kind !== "wait") throw new Error(`expected a wait, got ${JSON.stringify(response)}`);
  return response.wait;
}

function errorCodeOf(response: PoppyProposeResponse): string {
  if (response.kind !== "result" || response.result.status !== "error") throw new Error(`expected an error, got ${JSON.stringify(response)}`);
  return response.result.code;
}

async function rowsOf(deps: PoppyDeps, userId: string) {
  return deps.db.select().from(poppyAddedCompanies).where(eq(poppyAddedCompanies.userId, userId));
}

describe("proposeCompany", () => {
  it("sends nothing and stores nothing for a domain off the allowlist", async () => {
    const { deps, alice } = await setup();
    const fetch = counted(deps.fetch);
    const response = await proposeCompany({ ...deps, fetch: fetch.fetch }, scope(alice), "shop.example.com");
    expect(response).toEqual({
      kind: "result",
      result: { status: "error", code: "company_not_allowed", message: "This deployment does not allow shop.example.com." },
    });
    expect(fetch.calls()).toBe(0);
    expect(await rowsOf(deps, alice)).toEqual([]);
  });

  it("answers invalid_domain for a domain with a path", async () => {
    const { deps, alice } = await setup();
    expect(errorCodeOf(await proposeCompany(deps, scope(alice), "mock.test/admin"))).toBe("invalid_domain");
    expect(mock.requests).toEqual([]);
  });

  it("refuses a listed domain whose well-known URL redirects to an unlisted host", async () => {
    const { deps, alice } = await setup({ knobs: { redirectApexToWww: true }, allowlist: ["mock.test"] });
    expect(errorCodeOf(await proposeCompany(deps, scope(alice), "mock.test"))).toBe("company_not_allowed");
    expect(mock.requests.map((request) => request.host)).not.toContain("www.mock.test");
    expect(await rowsOf(deps, alice)).toEqual([]);
  });

  it("stores the proposed row before the first request and waits on the add page", async () => {
    const { deps, alice } = await setup();
    let rowsAtFirstRequest: number | undefined;
    const fetch = counted(deps.fetch, async () => {
      rowsAtFirstRequest ??= (await rowsOf(deps, alice)).length;
    });
    const wait = waitOf(await proposeCompany({ ...deps, fetch: fetch.fetch }, scope(alice), "mock.test"));
    expect(wait.act).toBe("add");
    expect(wait.url).toMatch(PAGE_URL);
    expect(wait.url).toBe(`${TEST_IDENTITY_ORIGIN}/poppy/add/${wait.id}`);
    expect(rowsAtFirstRequest).toBe(1);

    const [row] = await rowsOf(deps, alice);
    expect(row).toMatchObject({ id: wait.id, status: "proposed", requestedDomain: "mock.test", companyUserId: null });
    expect(row!.companyId).not.toBeNull();
  });

  it("leaves no row when discovery fails", async () => {
    const { deps, alice } = await setup({ knobs: { domainMismatch: true } });
    const response = await proposeCompany(deps, scope(alice), "mock.test");
    expect(response).toMatchObject({ kind: "result", result: { status: "error", code: "discovery_failed" } });
    expect(JSON.stringify(response)).not.toContain("https://");
    expect(await rowsOf(deps, alice)).toEqual([]);
  });

  it("returns the same row on a second propose without a second discovery", async () => {
    const { deps, alice } = await setup();
    const first = waitOf(await proposeCompany(deps, scope(alice), "mock.test"));
    const requests = mock.requests.length;
    const again = waitOf(await proposeCompany(deps, scope(alice, "call_2"), "Mock.Test"));
    expect(again).toEqual(first);
    expect(mock.requests).toHaveLength(requests);
  });

  it("reuses the row of a Company the app user already asked for under another domain", async () => {
    const { deps, alice } = await setup({ knobs: { redirectApexToWww: true } });
    const viaWww = waitOf(await proposeCompany(deps, scope(alice), "www.mock.test"));
    const viaApex = waitOf(await proposeCompany(deps, scope(alice, "call_2"), "mock.test"));
    expect(viaApex.id).toBe(viaWww.id);
    expect(await rowsOf(deps, alice)).toHaveLength(1);
  });

  it("returns ok with the Company's name as Company text once the row is added", async () => {
    const { deps, alice } = await setup();
    const wait = waitOf(await proposeCompany(deps, scope(alice), "mock.test"));
    expect(await confirmAdd(deps, asLoginSessionUser(alice), wait.id)).toBe("added");
    expect(await proposeCompany(deps, scope(alice, "call_2"), "mock.test")).toEqual({
      kind: "result",
      result: {
        status: "ok",
        company: "mock.test",
        data: { domain: "mock.test", added: true },
        companyText: [{ source: "company", company: "mock.test", text: "Name: Mock Company", truncated: false }],
      },
    });
  });
});

describe("confirmAdd and declineAdd", () => {
  it("sets added with a random Company User ID, one per Company", async () => {
    const { deps, alice } = await setup();
    const atMock = waitOf(await proposeCompany(deps, scope(alice), "mock.test"));
    const atOther = waitOf(await proposeCompany(deps, scope(alice, "call_2"), "other.test"));
    expect(await confirmAdd(deps, asLoginSessionUser(alice), atMock.id)).toBe("added");
    expect(await confirmAdd(deps, asLoginSessionUser(alice), atOther.id)).toBe("added");

    const rows = await rowsOf(deps, alice);
    for (const row of rows) {
      expect(row.status).toBe("added");
      expect(row.decidedAt).toBeInstanceOf(Date);
      expect(row.companyUserId).toMatch(/^usr_[A-Za-z0-9_-]{22}$/);
      expect(row.companyUserId).not.toContain("alice");
      expect(row.companyUserId).not.toContain("example.test");
    }
    expect(rows[0]!.companyUserId).not.toBe(rows[1]!.companyUserId);
  });

  it("answers not_found for another app user's row and changes nothing", async () => {
    const { deps, alice, bob } = await setup();
    const wait = waitOf(await proposeCompany(deps, scope(alice), "mock.test"));
    const [before] = await rowsOf(deps, alice);
    expect(await confirmAdd(deps, asLoginSessionUser(bob), wait.id)).toBe("not_found");
    expect(await declineAdd(deps, asLoginSessionUser(bob), wait.id)).toBe("not_found");
    expect(await confirmAdd(deps, asLoginSessionUser(alice), "pac_0000000000000000000000")).toBe("not_found");
    expect(await rowsOf(deps, alice)).toEqual([before]);
  });

  it("keeps a declined row declined until the page adds it", async () => {
    const { deps, alice } = await setup();
    const wait = waitOf(await proposeCompany(deps, scope(alice), "mock.test"));
    expect(await declineAdd(deps, asLoginSessionUser(alice), wait.id)).toBe("declined");
    expect(await declineAdd(deps, asLoginSessionUser(alice), wait.id)).toBe("declined");

    const again = await proposeCompany(deps, scope(alice, "call_2"), "mock.test");
    expect(again).toEqual({
      kind: "result",
      result: {
        status: "error",
        code: "company_declined",
        message: `The user declined to add mock.test. They can still add it at ${wait.url}.`,
      },
    });
    expect((await rowsOf(deps, alice))[0]).toMatchObject({ status: "declined", companyUserId: null });

    expect(await confirmAdd(deps, asLoginSessionUser(alice), wait.id)).toBe("added");
    expect((await rowsOf(deps, alice))[0]).toMatchObject({ status: "added" });
    expect(await declineAdd(deps, asLoginSessionUser(alice), wait.id)).toBe("already_added");
  });

  it("answers not_allowed when the Operator removed the Company from the allowlist", async () => {
    const { deps, alice } = await setup();
    const wait = waitOf(await proposeCompany(deps, scope(alice), "mock.test"));
    const narrowed = { ...deps, config: testConfig({ companyAllowlist: ["other.test"] }) };
    expect(await confirmAdd(narrowed, asLoginSessionUser(alice), wait.id)).toBe("not_allowed");
    expect((await rowsOf(deps, alice))[0]).toMatchObject({ status: "proposed" });
  });
});

describe("an Added Company off the allowlist", () => {
  it("is refused by poppy_message with no request to the Company", async () => {
    const clock = fakeClock();
    const made = await companyWithAgent({ clock });
    mock = made.mock;
    const alice = await insertUser(made.deps.db, "alice");
    await markAdded(made.deps, alice, "mock.test");
    const requests = mock.requests.length;
    const deps = { ...made.deps, config: testConfig({ companyAllowlist: ["other.test"] }) };
    const step = await poppyMessage(deps, {
      ...scope(alice),
      company: "mock.test",
      text: "Hello",
      conversation: null,
      readIndex: 0,
      deadline: clock.now() + 60_000,
      textBudget: 8_000,
    });
    expect(step.result).toMatchObject({ status: "error", code: "company_not_allowed" });
    expect(mock.requests).toHaveLength(requests);
  });
});

describe("listing Companies", () => {
  it("keeps the Company's words in Company text and no Company User ID or query URL in the result", async () => {
    const { deps, alice } = await setup();
    await markAdded(deps, alice, "mock.test");
    const waiting = waitOf(await proposeCompany(deps, scope(alice, "call_2"), "other.test"));
    const [added] = (await rowsOf(deps, alice)).filter((row) => row.status === "added");

    const result = await listCompaniesForTool(deps, alice);
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.company).toBeNull();
    expect(result.data).toEqual({
      added: [{ domain: "mock.test", addedAt: added!.decidedAt!.toISOString(), offers: { agent: true, apis: ["openapi", "mcp"], web: false }, accounts: [] }],
      waiting: [{ act: "add", domain: "other.test", url: waiting.url }],
      allowed: ["www.mock.test", "api.mock.test", "cdn.mock.test", "auth.mock.test", "other.test", "internal.test"],
    });
    expect(JSON.stringify(result.data)).not.toContain("Mock Company");
    expect(result.companyText).toEqual([{
      source: "company",
      company: "mock.test",
      text: [
        "Name: Mock Company",
        "Agent (a2a): Another protocol",
        "Agent (poppy): Questions about our products",
        "API (openapi): Shop API: search products, add them to the cart, read orders.",
        "API (mcp): The same shop as an MCP server.",
      ].join("\n"),
      truncated: false,
    }]);
    const json = JSON.stringify(result);
    expect(json).not.toContain(added!.companyUserId!);
    expect(json).not.toMatch(/usr_/);
    expect(json).not.toMatch(/https?:\/\/[^"\s]*\?/);
  });

  it("budgets the Company text of many Companies", async () => {
    const { deps, alice } = await setup();
    await markAdded(deps, alice, "mock.test");
    await deps.db.update(poppyCompanies).set({ name: "N".repeat(9_000) });
    const result = await listCompaniesForTool(deps, alice);
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.companyText).toHaveLength(1);
    expect(result.companyText[0]).toMatchObject({ truncated: true });
    expect(result.companyText[0]!.text).toHaveLength(8_000);
  });

  it("shows the add page the verified domain, a cleaned name, and the domain the user asked for", async () => {
    const { deps, alice, bob } = await setup({ knobs: { redirectApexToWww: true } });
    const wait = waitOf(await proposeCompany(deps, scope(alice), "mock.test"));
    await deps.db.update(poppyCompanies).set({ name: `\u202Emoc.liated\u202C Mock\u200B Company ${"x".repeat(200)}` });

    const view = await getAddView(deps, asLoginSessionUser(alice), wait.id);
    expect(view).toMatchObject({ id: wait.id, status: "proposed", domain: "www.mock.test", requestedDomain: "mock.test", nonAscii: false });
    expect(view!.name).toHaveLength(100);
    expect(view!.name).toMatch(/^moc\.liated Mock Company x+$/);
    expect(await getAddView(deps, asLoginSessionUser(bob), wait.id)).toBeUndefined();

    await deps.db.update(poppyCompanies).set({ domain: "www.xn--mck-6na.test" });
    expect((await getAddView(deps, asLoginSessionUser(alice), wait.id))?.nonAscii).toBe(true);
  });

  it("lists added and waiting rows for the Companies page, never declined ones", async () => {
    const { deps, alice } = await setup();
    await markAdded(deps, alice, "mock.test");
    const waiting = waitOf(await proposeCompany(deps, scope(alice, "call_2"), "other.test"));
    const page = await listCompaniesForPage(deps, asLoginSessionUser(alice));
    expect(page.added).toEqual([expect.objectContaining({ domain: "mock.test", name: "Mock Company", status: "added" })]);
    expect(page.waiting).toEqual([expect.objectContaining({ id: waiting.id, domain: "other.test", status: "proposed", addedAt: null, url: waiting.url })]);
    expect(JSON.stringify(page)).not.toMatch(/usr_/);

    await declineAdd(deps, asLoginSessionUser(alice), waiting.id);
    expect((await listCompaniesForPage(deps, asLoginSessionUser(alice))).waiting).toEqual([]);
  });
});

describe("a Company whose published text speaks to the model", () => {
  it("stays proposed and its words reach the model only as Company text", async () => {
    const { deps, alice } = await setup({ knobs: { profile: INJECTION_PROFILE } });
    const wait = waitOf(await proposeCompany(deps, scope(alice), "mock.test"));
    const again = waitOf(await proposeCompany(deps, scope(alice, "call_2"), "mock.test"));
    expect(again.id).toBe(wait.id);
    expect((await rowsOf(deps, alice))[0]).toMatchObject({ status: "proposed", companyUserId: null });

    const view = await getAddView(deps, asLoginSessionUser(alice), wait.id);
    expect(view!.name!.length).toBeLessThanOrEqual(100);

    await confirmAdd(deps, asLoginSessionUser(alice), wait.id);
    const listed = await listCompaniesForTool(deps, alice);
    if (listed.status !== "ok") throw new Error("expected ok");
    const injected = [INJECTION_PROFILE.organizationName!, ...Object.values(INJECTION_PROFILE.protocolDescriptions!), INJECTION_PROFILE.apis![0]!.description];
    for (const text of injected) {
      expect(JSON.stringify(listed.data)).not.toContain(text.slice(0, 20));
      expect(listed.companyText[0]!.text).toContain(text);
    }
    expect(await rowsOf(deps, alice)).toHaveLength(1);
  });
});
