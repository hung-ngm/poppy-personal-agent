import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { poppyAccounts, poppyAddedCompanies, poppyCompanies } from "../../server/db/schema/poppy";
import { settleBackground } from "../../server/utils/poppy/accounts";
import { callApi, searchApi } from "../../server/utils/poppy/api-call";
import { newCompanyUserId, newLocalId } from "../../server/utils/poppy/ids";
import { poppyMessage } from "../../server/utils/poppy/message";
import { expectNoViolations } from "./mock-company";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";
import { signInKit } from "./helpers/sign-in";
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

async function withBob() {
  kit = await signInKit();
  const aliceAccount = await kit.signIn();
  const bob = await insertUser(kit.deps.db, "bob");
  await markAdded(kit.deps, bob, "mock.test");
  await searchApi(kit.deps, { userId: bob, eveSessionId: "eve_bob", callId: "warm" }, { domain: "mock.test" });
  return { k: kit, aliceAccount, bob };
}

async function moveToAnotherCompany(k: SignInKit, accountId: string): Promise<void> {
  const [company] = await k.deps.db.select().from(poppyCompanies).where(eq(poppyCompanies.id, k.added.companyId!));
  const copyId = newLocalId("pco");
  await k.deps.db.insert(poppyCompanies).values({ ...company!, id: copyId, identifier: "https://other.test", domain: "other.test", requestedDomains: ["other.test"] });
  const [other] = await k.deps.db.insert(poppyAddedCompanies).values({
    id: newLocalId("pac"),
    userId: k.alice,
    requestedDomain: "other.test",
    companyId: copyId,
    status: "added",
    companyUserId: newCompanyUserId(),
  }).returning();
  await k.deps.db.update(poppyAccounts).set({ addedCompanyId: other!.id }).where(eq(poppyAccounts.id, accountId));
}

describe("an account id that is not the caller's account at the target Company", () => {
  it("refuses another app user's account in poppy_api_call and sends nothing", async () => {
    const { k, aliceAccount, bob } = await withBob();
    const before = k.mock.requests.length;
    const result = await callApi(k.deps, { userId: bob, eveSessionId: "eve_bob", callId: "call_1" }, {
      domain: "mock.test",
      operation: "listOrders",
      account: aliceAccount,
    });
    expect(result).toMatchObject({ status: "error", code: "account_unknown" });
    expect(k.mock.requests.slice(before)).toEqual([]);
  });

  it("refuses another app user's account in poppy_message and sends nothing", async () => {
    const { k, aliceAccount, bob } = await withBob();
    const before = k.mock.requests.length;
    const step = await poppyMessage(k.deps, {
      userId: bob,
      eveSessionId: "eve_bob",
      callId: "call_1",
      company: "mock.test",
      text: "What did I order?",
      conversation: null,
      readIndex: 0,
      deadline: k.clock.now() + 600_000,
      textBudget: 8_000,
      account: aliceAccount,
    });
    expect(step.result).toMatchObject({ status: "error", code: "account_unknown" });
    expect(k.mock.requests.slice(before)).toEqual([]);
  });

  it("refuses the same app user's account at another Company and sends nothing", async () => {
    kit = await signInKit();
    const k = kit;
    const accountId = await k.signIn();
    await moveToAnotherCompany(k, accountId);
    await searchApi(k.deps, { userId: k.alice, eveSessionId: "eve_1", callId: "warm" }, { domain: "mock.test" });
    const before = k.mock.requests.length;
    const result = await callApi(k.deps, { userId: k.alice, eveSessionId: "eve_1", callId: "call_1" }, {
      domain: "mock.test",
      operation: "listOrders",
      account: accountId,
    });
    expect(result).toMatchObject({ status: "error", code: "account_unknown" });
    expect(k.mock.requests.slice(before)).toEqual([]);
    expect(await k.account(accountId)).toMatchObject({ status: "signed_in" });
  });

  it("still sends with the caller's own account at the target Company", async () => {
    kit = await signInKit();
    const k = kit;
    const accountId = await k.signIn();
    const result = await callApi(k.deps, { userId: k.alice, eveSessionId: "eve_1", callId: "call_1" }, {
      domain: "mock.test",
      operation: "listOrders",
      account: accountId,
    });
    expect(result).toMatchObject({ status: "ok", data: { httpStatus: 200 } });
  });
});
