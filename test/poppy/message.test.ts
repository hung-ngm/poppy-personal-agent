import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { poppyCompanies, poppySessions } from "../../server/db/schema/poppy";
import { poppyCommit, poppyDiscover, poppyMessage, poppyRead } from "../../server/utils/poppy/message";
import type { PoppyMessageRequest, PoppyMessageStep, PoppyStopReason } from "../../shared/types/poppy";
import { expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import type { MockKnobs } from "./mock-company/knobs";
import { fakeClock } from "./helpers/clock";
import { companyWithAgent } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded, proposeCompany } from "./helpers/fixtures";

const TEN_MINUTES = 10 * 60 * 1000;

let mock: MockCompany;
let env: Awaited<ReturnType<typeof withPoppyEnv>>;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => expectNoViolations(mock));

async function setup(knobs: Partial<MockKnobs> = {}) {
  const clock = fakeClock();
  const made = await companyWithAgent({ knobs, clock });
  mock = made.mock;
  const { deps } = made;
  const alice = await insertUser(deps.db, "alice");
  const bob = await insertUser(deps.db, "bob");
  await markAdded(deps, alice, "mock.test");
  const message = (overrides: Partial<PoppyMessageRequest> = {}): PoppyMessageRequest => ({
    userId: alice,
    eveSessionId: "eve_1",
    callId: "call_1",
    company: "mock.test",
    text: "What do you sell?",
    conversation: null,
    readIndex: 0,
    deadline: clock.now() + TEN_MINUTES,
    textBudget: 8_000,
    ...overrides,
  });
  return { deps, clock, alice, bob, message };
}

function okData(step: PoppyMessageStep) {
  if (step.result.status !== "ok") throw new Error(`expected ok, got ${JSON.stringify(step.result)}`);
  return step.result;
}

describe("poppyMessage checks", () => {
  it("answers company_not_added and company_not_allowed without a request", async () => {
    const { deps, message } = await setup();
    const before = mock.requests.length;
    expect((await poppyMessage(deps, message({ company: "other.test" }))).result).toMatchObject({ status: "error", code: "company_not_added" });
    expect((await poppyMessage(deps, message({ company: "evil.test" }))).result).toMatchObject({ status: "error", code: "company_not_allowed" });
    expect((await poppyMessage(deps, message({ company: "printwithpoppy.com" }))).result).toMatchObject({ status: "error", code: "company_blocked" });
    expect((await poppyMessage(deps, message({ company: "https://mock.test/x" }))).result).toMatchObject({ status: "error", code: "invalid_input" });
    expect(mock.requests.length).toBe(before);
  });

  it("answers conversation_not_found for another app user's conversation without a request", async () => {
    const { deps, bob, message } = await setup();
    const started = okData(await poppyMessage(deps, message()));
    await markAdded(deps, bob, "mock.test");
    const before = mock.requests.length;
    const step = await poppyRead(deps, {
      userId: bob,
      eveSessionId: "eve_2",
      callId: "call_2",
      company: "mock.test",
      conversation: started.data.conversation,
      commitIndex: null,
      readIndex: 0,
      deadline: Date.now() + TEN_MINUTES,
      textBudget: 8_000,
    });
    expect(step.result).toMatchObject({ status: "error", code: "conversation_not_found" });
    expect(mock.requests.length).toBe(before);
  });

  it("answers company_identity_changed and ends the live Sessions when the identifier changes", async () => {
    const { deps, clock, message } = await setup();
    okData(await poppyMessage(deps, message()));
    expect((await deps.db.select().from(poppySessions)).filter((row) => row.endedAt === null)).toHaveLength(1);

    mock.knobs.issuer = true;
    await deps.db.update(poppyCompanies).set({ expiresAt: new Date(clock.now()) });
    const step = await poppyMessage(deps, message({ callId: "call_2" }));
    expect(step.result).toMatchObject({ status: "error", code: "company_identity_changed" });
    const sessions = await deps.db.select().from(poppySessions);
    expect(sessions.every((row) => row.endedAt !== null && row.endReason === "identity_changed")).toBe(true);
  });
});

describe("poppyMessage stop reasons", () => {
  it.each([
    [{ handoffPending: true }, "handoff"],
    [{ responderHuman: true }, "handoff"],
    [{ authorizationEvent: true }, "sign_in"],
    [{ closedByCompany: true }, "closed"],
    [{}, "reply"],
  ] as [Partial<MockKnobs>, PoppyStopReason][])("knobs %o stop with %s", async (knobs, reason) => {
    const { deps, message } = await setup(knobs);
    const step = await poppyMessage(deps, message());
    expect(okData(step).data.stoppedBecause).toBe(reason);
    expect(step.next).toBe("stop");
    if (reason === "sign_in") expect(okData(step).data.signInRequested).toBe(true);
  });

  it("keeps reading while workingStuck and stops at the deadline with time_limit", async () => {
    const { deps, clock, message } = await setup({ workingStuck: true });
    const first = await poppyMessage(deps, message());
    expect(first.next).toBe("read");
    expect(okData(first).data.working).toBe(true);
    const read = {
      userId: message().userId,
      eveSessionId: "eve_1",
      callId: "call_1",
      company: "mock.test",
      conversation: okData(first).data.conversation,
      commitIndex: 0,
      readIndex: 1,
      deadline: clock.now() + TEN_MINUTES,
      textBudget: 8_000,
    };
    const held = await poppyRead(deps, read);
    expect(held.next).toBe("read");
    expect(held.pauseMs).toBe(0);
    const late = await poppyRead(deps, { ...read, commitIndex: 1, readIndex: 2, deadline: clock.now() });
    expect(late.next).toBe("stop");
    expect(okData(late).data.stoppedBecause).toBe("time_limit");
  });

  it("pauses after an early empty read while working", async () => {
    const { deps, clock, message } = await setup({ workingStuck: true, capWait: 0 });
    const first = okData(await poppyMessage(deps, message()));
    const read = await poppyRead(deps, {
      userId: message().userId,
      eveSessionId: "eve_1",
      callId: "call_1",
      company: "mock.test",
      conversation: first.data.conversation,
      commitIndex: 0,
      readIndex: 1,
      deadline: clock.now() + TEN_MINUTES,
      textBudget: 8_000,
    });
    expect(read).toMatchObject({ next: "read", pauseMs: 15_000 });
  });

  it("closes on commit when asked and the Company is not working", async () => {
    const { deps, message } = await setup();
    const first = okData(await poppyMessage(deps, message()));
    const committed = await poppyCommit(deps, {
      userId: message().userId,
      eveSessionId: "eve_1",
      callId: "call_1",
      company: "mock.test",
      conversation: first.data.conversation,
      commitIndex: 0,
      close: true,
    });
    expect(okData(committed).data.closed).toBe(true);
    expect(committed.next).toBe("stop");
    expect(mock.requests.filter((request) => request.path.endsWith("/close"))).toHaveLength(1);
  });
});

describe("poppyMessage results", () => {
  it("holds no Company URL with a query string", async () => {
    const { deps, message } = await setup();
    mock.agent.push({ text: "Track it at https://mock.test/track?token=secret123#frag", data: { link: "https://mock.test/x?code=abc" } });
    const step = await poppyMessage(deps, message());
    const text = JSON.stringify(step);
    expect(text).toContain("https://mock.test/track");
    expect(text).not.toMatch(/https?:\/\/[^\s"\\]*\?/);
    expect(text).not.toContain("secret123");
    expect(text).not.toContain("code=abc");
  });

  it("reports a version_unsupported stop and rediscovers once", async () => {
    const { deps, message } = await setup({ versionUnsupported: true });
    const before = mock.requests.filter((request) => request.path === "/.well-known/poppy.json").length;
    const step = await poppyMessage(deps, message());
    expect(step.result).toMatchObject({ status: "error", code: "version_unsupported" });
    expect(mock.requests.filter((request) => request.path === "/.well-known/poppy.json").length).toBe(before + 1);
    expect(mock.requests.filter((request) => request.method === "POST")).toHaveLength(1);
  });
});

describe("poppyDiscover", () => {
  it("discovers only for an app user with a proposed or added row and returns public fields", async () => {
    const { deps, alice, bob } = await setup();
    expect(await poppyDiscover(deps, { userId: alice, company: "mock.test" })).toEqual({
      status: "ok",
      company: "mock.test",
      name: "Mock Company",
      identifier: "https://mock.test",
      documentVersion: "1.0",
      conversations: true,
    });
    const before = mock.requests.length;
    expect(await poppyDiscover(deps, { userId: bob, company: "other.test" })).toMatchObject({ status: "error", code: "company_not_proposed" });
    expect(await poppyDiscover(deps, { userId: bob, company: "evil.test" })).toMatchObject({ status: "error", code: "company_not_allowed" });
    expect(mock.requests.length).toBe(before);

    await proposeCompany(deps.db, bob, "other.test");
    expect(await poppyDiscover(deps, { userId: bob, company: "other.test" })).toMatchObject({ status: "ok", company: "other.test" });
    expect(await deps.db.select().from(poppyCompanies).where(eq(poppyCompanies.domain, "other.test"))).toHaveLength(1);
  });
});
