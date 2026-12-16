import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { poppyOperations } from "../../server/db/schema/poppy";
import { CONVERSATION_OPERATION_NOTE } from "../../server/utils/poppy/conversations";
import { poppyMessage } from "../../server/utils/poppy/message";
import type { PoppyMessageRequest } from "../../shared/types/poppy";
import { expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import type { MockKnobs } from "./mock-company/knobs";
import { fakeClock } from "./helpers/clock";
import { companyWithAgent } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";

let mock: MockCompany;
let env: Awaited<ReturnType<typeof withPoppyEnv>>;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => expectNoViolations(mock));

const OPERATION = {
  operations: {
    operation: {
      operation_id: "exc_chat_1",
      revision: "r1",
      summary: "Exchange an item from chat",
      terms: { order_id: "ord_1" },
      expires_at: "2099-01-01T00:00:00Z",
    },
  },
};

async function setup(knobs: Partial<MockKnobs> = {}) {
  const clock = fakeClock();
  const made = await companyWithAgent({ knobs, clock });
  mock = made.mock;
  const { deps } = made;
  const alice = await insertUser(deps.db, "alice");
  await markAdded(deps, alice, "mock.test");
  const message: PoppyMessageRequest = {
    userId: alice,
    eveSessionId: "eve_1",
    callId: "call_1",
    company: "mock.test",
    text: "Exchange my jacket",
    conversation: null,
    readIndex: 0,
    deadline: clock.now() + 600_000,
    textBudget: 8_000,
  };
  return { deps, message };
}

describe("an Operation inside a conversation", () => {
  it("adds the engine note to the poppy_message result and creates no row", async () => {
    const { deps, message } = await setup();
    mock.agent.push({ text: "Please approve this exchange.", extensions: OPERATION });
    const step = await poppyMessage(deps, message);
    expect(step.result).toMatchObject({ status: "ok", data: { operationNote: CONVERSATION_OPERATION_NOTE } });
    if (step.result.status !== "ok") throw new Error("expected ok");
    expect(step.result.companyText.map((item) => item.text).join("\n")).not.toContain(CONVERSATION_OPERATION_NOTE);
    expect(await deps.db.select().from(poppyOperations)).toEqual([]);
  });

  it("adds no note to a message without an Operation", async () => {
    const { deps, message } = await setup();
    mock.agent.push({ text: "We sell jackets." });
    const step = await poppyMessage(deps, message);
    expect(step.result.status).toBe("ok");
    if (step.result.status !== "ok") throw new Error("expected ok");
    expect(step.result.data.operationNote).toBeUndefined();
  });

  it("adds no note when the Company does not list operations", async () => {
    const { deps, message } = await setup({ operations: false });
    mock.agent.push({ text: "Please approve this exchange.", extensions: OPERATION });
    const step = await poppyMessage(deps, message);
    if (step.result.status !== "ok") throw new Error("expected ok");
    expect(step.result.data.operationNote).toBeUndefined();
    expect(await deps.db.select().from(poppyOperations)).toEqual([]);
  });
});
