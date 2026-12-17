import { afterEach, describe, expect, it } from "vitest";
import { findAddedCompany } from "../../server/utils/poppy/added-companies";
import { createMockCompany, expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { resolveNoAgent, testDeps } from "./helpers/deps";
import { insertUser, markAdded, proposeCompany } from "./helpers/fixtures";

let mock: MockCompany;

afterEach(() => expectNoViolations(mock));

async function setup() {
  mock = createMockCompany({ resolveAgent: resolveNoAgent });
  const deps = await testDeps(mock);
  return { deps, alice: await insertUser(deps.db, "alice"), bob: await insertUser(deps.db, "bob") };
}

describe("setAddedCompany", () => {
  it("gives two app users two Company User IDs at one Company", async () => {
    const { deps, alice, bob } = await setup();
    const forAlice = await markAdded(deps, alice, "mock.test");
    const forBob = await markAdded(deps, bob, "mock.test");
    expect(forAlice).toMatchObject({ status: "added", requestedDomain: "mock.test" });
    expect(forAlice.companyUserId).toMatch(/^usr_[A-Za-z0-9_-]{22}$/);
    expect(forBob.companyUserId).toMatch(/^usr_[A-Za-z0-9_-]{22}$/);
    expect(forAlice.companyUserId).not.toBe(forBob.companyUserId);
    expect(forAlice.companyId).toBe(forBob.companyId);
    expect(forAlice.decidedAt).toBeInstanceOf(Date);
  });

  it("gives one app user two Company User IDs at two Companies", async () => {
    const { deps, alice } = await setup();
    const atMock = await markAdded(deps, alice, "mock.test");
    const atOther = await markAdded(deps, alice, "other.test");
    expect(atMock.companyUserId).not.toBe(atOther.companyUserId);
    expect(atMock.companyId).not.toBe(atOther.companyId);
  });

  it("keeps the Company User ID when the Company is added again", async () => {
    const { deps, alice } = await setup();
    const first = await markAdded(deps, alice, "mock.test");
    const again = await markAdded(deps, alice, "Mock.Test.");
    expect(again.id).toBe(first.id);
    expect(again.companyUserId).toBe(first.companyUserId);
  });

  it("refuses a domain that discovery refuses and contacts nothing", async () => {
    const { deps, alice } = await setup();
    await expect(markAdded(deps, alice, "evil.test")).rejects.toThrow(/not_allowed/);
    expect(mock.requests).toEqual([]);
  });
});

describe("findAddedCompany", () => {
  it("finds only an added row of this app user, by the Company's domain or a requested domain", async () => {
    const { deps, alice, bob } = await setup();
    await proposeCompany(deps.db, bob, "other.test");
    const added = await markAdded(deps, alice, "mock.test");
    const requestsAfterAdd = mock.requests.length;

    const found = await findAddedCompany(deps, alice, "mock.test");
    expect(found?.added.id).toBe(added.id);
    expect(found?.company).toMatchObject({ identifier: "https://mock.test", domain: "mock.test" });
    expect(await findAddedCompany(deps, alice, "MOCK.test")).not.toBeNull();
    expect(await findAddedCompany(deps, bob, "mock.test")).toBeNull();
    expect(await findAddedCompany(deps, bob, "other.test")).toBeNull();
    expect(await findAddedCompany(deps, alice, "other.test")).toBeNull();
    expect(mock.requests).toHaveLength(requestsAfterAdd);
  });

  it("finds a Company by the apex domain the User asked for after a redirect to www", async () => {
    mock = createMockCompany({ resolveAgent: resolveNoAgent, knobs: { redirectApexToWww: true } });
    const deps = await testDeps(mock);
    const alice = await insertUser(deps.db, "alice");
    await markAdded(deps, alice, "mock.test");
    expect((await findAddedCompany(deps, alice, "mock.test"))?.company.domain).toBe("www.mock.test");
    expect(await findAddedCompany(deps, alice, "www.mock.test")).not.toBeNull();
  });
});
