import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  poppyAddedCompanies, poppyCompanies, poppyConversations, poppyKeys, poppySessions, poppyWaits, poppyWireLog,
} from "../../server/db/schema/poppy";
import { confirmAdd, forgetCompany, proposeCompany } from "../../server/utils/poppy/added-companies";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import { newLocalId } from "../../server/utils/poppy/ids";
import { poppyMessage } from "../../server/utils/poppy/message";
import { expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { fakeClock } from "./helpers/clock";
import { companyWithAgent } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { asLoginSessionUser, insertUser, markAdded } from "./helpers/fixtures";

let mock: MockCompany;
let env: Awaited<ReturnType<typeof withPoppyEnv>>;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => expectNoViolations(mock));

async function converse(deps: PoppyDeps, userId: string, now: number) {
  const step = await poppyMessage(deps, {
    userId,
    eveSessionId: "eve_1",
    callId: `call_${userId}`,
    company: "mock.test",
    text: "What do you sell?",
    conversation: null,
    readIndex: 0,
    deadline: now + 60_000,
    textBudget: 8_000,
  });
  expect(step.result.status).toBe("ok");
}

async function holdings(deps: PoppyDeps, userId: string) {
  const [conversations, sessions, keys, wireLog, waits, added] = await Promise.all([
    deps.db.select().from(poppyConversations).where(eq(poppyConversations.userId, userId)),
    deps.db.select().from(poppySessions).where(eq(poppySessions.userId, userId)),
    deps.db.select().from(poppyKeys).where(eq(poppyKeys.userId, userId)),
    deps.db.select().from(poppyWireLog).where(eq(poppyWireLog.userId, userId)),
    deps.db.select().from(poppyWaits).where(eq(poppyWaits.userId, userId)),
    deps.db.select().from(poppyAddedCompanies).where(eq(poppyAddedCompanies.userId, userId)),
  ]);
  return { conversations, sessions, keys, wireLog, waits, added };
}

async function setup() {
  const clock = fakeClock();
  const made = await companyWithAgent({ clock });
  mock = made.mock;
  const { deps } = made;
  const alice = await insertUser(deps.db, "alice");
  const bob = await insertUser(deps.db, "bob");
  mock.agent.push({ text: "We sell widgets." }, { text: "We sell widgets." });
  const added = await markAdded(deps, alice, "mock.test");
  await markAdded(deps, bob, "mock.test");
  await converse(deps, alice, clock.now());
  await converse(deps, bob, clock.now());
  await deps.db.insert(poppyWaits).values({
    id: newLocalId("pwt"),
    userId: alice,
    act: "add",
    rowId: added.id,
    eveSessionId: "eve_1",
    callId: "call_parked",
    sealedCallbackUrl: "sealed",
    deadline: new Date(clock.now() + 60_000),
  });
  return { deps, alice, bob, added };
}

describe("forgetCompany", () => {
  it("removes everything held for the app user at the Company and nothing else", async () => {
    const { deps, alice, bob, added } = await setup();
    const before = await holdings(deps, alice);
    for (const rows of Object.values(before)) expect(rows.length).toBeGreaterThan(0);
    const bobBefore = await holdings(deps, bob);

    expect(await forgetCompany(deps, asLoginSessionUser(alice), added.id)).toEqual({ signOutConfirmed: true });

    expect(await holdings(deps, alice)).toEqual({ conversations: [], sessions: [], keys: [], wireLog: [], waits: [], added: [] });
    const bobAfter = await holdings(deps, bob);
    expect(bobAfter.conversations.map((row) => row.id)).toEqual(bobBefore.conversations.map((row) => row.id));
    expect(bobAfter.sessions.map((row) => row.id)).toEqual(bobBefore.sessions.map((row) => row.id));
    expect(bobAfter.keys.map((row) => row.id)).toEqual(bobBefore.keys.map((row) => row.id));
    expect(bobAfter.wireLog.map((row) => row.id)).toEqual(bobBefore.wireLog.map((row) => row.id));
    expect(bobAfter.added).toEqual(bobBefore.added);
    expect(await deps.db.select().from(poppyCompanies).where(eq(poppyCompanies.domain, "mock.test"))).toHaveLength(1);
  });

  it("gives a new Company User ID when the Company is added again", async () => {
    const { deps, alice, added } = await setup();
    await forgetCompany(deps, asLoginSessionUser(alice), added.id);
    const again = await proposeCompany(deps, { userId: alice, eveSessionId: "eve_2", callId: "call_again" }, "mock.test");
    if (again.kind !== "wait") throw new Error("expected a new wait");
    expect(again.wait.id).not.toBe(added.id);
    expect(await confirmAdd(deps, asLoginSessionUser(alice), again.wait.id)).toBe("added");
    const [row] = await deps.db.select().from(poppyAddedCompanies)
      .where(and(eq(poppyAddedCompanies.userId, alice), eq(poppyAddedCompanies.id, again.wait.id)));
    expect(row!.companyUserId).toMatch(/^usr_[A-Za-z0-9_-]{22}$/);
    expect(row!.companyUserId).not.toBe(added.companyUserId);
  });

  it("answers not_found for another app user's row and deletes nothing", async () => {
    const { deps, alice, bob, added } = await setup();
    const before = await holdings(deps, alice);
    expect(await forgetCompany(deps, asLoginSessionUser(bob), added.id)).toBe("not_found");
    expect(await forgetCompany(deps, asLoginSessionUser(alice), "pac_0000000000000000000000")).toBe("not_found");
    expect(await holdings(deps, alice)).toEqual(before);
  });
});
