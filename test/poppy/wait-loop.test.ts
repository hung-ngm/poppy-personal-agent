import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { MAX_READS, RESULT_TEXT_LIMIT, waitForReply, WAIT_LIMIT_MS } from "../../agent/lib/poppy-internal";
import type { WaitIo } from "../../agent/lib/poppy-internal";
import { poppyCommit, poppyMessage, poppyRead } from "../../server/utils/poppy/message";
import type { PoppyMessageData, PoppyMessageStep, PoppyStopReason } from "../../shared/types/poppy";
import { expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { fakeClock } from "./helpers/clock";
import { companyWithAgent } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";

const CONVERSATION = "pcv_AAAAAAAAAAAAAAAAAAAAAA";

const baseData: PoppyMessageData = {
  conversation: CONVERSATION,
  working: true,
  handoff: "none",
  responder: "agent",
  closed: false,
  stoppedBecause: "time_limit",
  signInRequested: false,
  directRequested: false,
  missedEvents: false,
};

function step(options: { stop?: PoppyStopReason; pauseMs?: number; text?: string[]; data?: Partial<PoppyMessageData> } = {}): PoppyMessageStep {
  return {
    result: {
      status: "ok",
      company: "mock.test",
      data: { ...baseData, ...(options.stop ? { stoppedBecause: options.stop, working: options.stop !== "reply" } : {}), ...options.data },
      companyText: (options.text ?? []).map((text) => ({ source: "company", company: "mock.test", text, truncated: false })),
    },
    next: options.stop ? "stop" : "read",
    pauseMs: options.pauseMs ?? 0,
  };
}

function scripted(steps: PoppyMessageStep[], options: { abortAfter?: number; pause?: "elapsed" | "stopped"; commit?: PoppyMessageStep } = {}) {
  const calls: string[] = [];
  let stepCalls = 0;
  const next = () => {
    stepCalls++;
    const value = steps.shift();
    if (!value) throw new Error("no scripted step left");
    return value;
  };
  const io: WaitIo = {
    now: async () => {
      calls.push("now");
      return 1_000;
    },
    send: async (readIndex, textBudget, deadline) => {
      calls.push(`send ${readIndex} ${textBudget} ${deadline}`);
      return next();
    },
    read: async (commitIndex, readIndex, textBudget) => {
      calls.push(`read ${commitIndex} ${readIndex} ${textBudget}`);
      return next();
    },
    commit: async (commitIndex, close) => {
      calls.push(`commit ${commitIndex} ${close}`);
      return options.commit ?? step({ stop: "reply" });
    },
    pause: async (ms) => {
      calls.push(`pause ${ms}`);
      return options.pause ?? "elapsed";
    },
    aborted: () => options.abortAfter !== undefined && stepCalls >= options.abortAfter,
  };
  return { io, calls };
}

describe("waitForReply", () => {
  it.each(["reply", "handoff", "sign_in", "closed", "text_limit"] as const)("stops when a step stops with %s", async (reason) => {
    const { io, calls } = scripted([step(), step({ stop: reason })]);
    const result = await waitForReply(io, { hasText: true, close: false });
    expect(result).toMatchObject({ status: "ok", data: { stoppedBecause: reason } });
    expect(calls.filter((call) => call.startsWith("read"))).toHaveLength(1);
  });

  it("passes the deadline, a falling text budget, and merges Company text in order", async () => {
    const { io, calls } = scripted([step({ text: ["Company agent: one"] }), step({ text: ["Company agent: two", "Company agent: three"] }), step({ stop: "reply", text: ["Company agent: four"] })]);
    const result = await waitForReply(io, { hasText: true, close: true });
    expect(calls).toEqual([
      "now",
      `send 0 ${RESULT_TEXT_LIMIT} ${1_000 + WAIT_LIMIT_MS}`,
      `read 0 1 ${RESULT_TEXT_LIMIT - 18}`,
      `read 1 2 ${RESULT_TEXT_LIMIT - 18 - 18 - 20}`,
      "commit 2 true",
    ]);
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.companyText.map((item) => item.text)).toEqual(["Company agent: one", "Company agent: two", "Company agent: three", "Company agent: four"]);
  });

  it("starts with a read when there is no text", async () => {
    const { io, calls } = scripted([step({ stop: "reply" })]);
    await waitForReply(io, { hasText: false, close: false });
    expect(calls).toEqual(["now", `read null 0 ${RESULT_TEXT_LIMIT}`, "commit 0 false"]);
  });

  it("pauses only when pauseMs is above 0", async () => {
    const { io, calls } = scripted([step({ pauseMs: 15_000 }), step(), step({ stop: "reply" })]);
    await waitForReply(io, { hasText: true, close: false });
    expect(calls.filter((call) => call.startsWith("pause"))).toEqual(["pause 15000"]);
    expect(calls.indexOf("pause 15000")).toBe(2);
  });

  it("stops at MAX_READS with time_limit and commits the last read index once", async () => {
    const { io, calls } = scripted(Array.from({ length: MAX_READS + 1 }, () => step()));
    const result = await waitForReply(io, { hasText: true, close: true });
    expect(result).toMatchObject({ status: "ok", data: { stoppedBecause: "time_limit" } });
    expect(calls.filter((call) => call.startsWith("read"))).toHaveLength(MAX_READS);
    expect(calls.filter((call) => call.startsWith("commit"))).toEqual([`commit ${MAX_READS} true`]);
  });

  it("stops with interrupted on an abort or a stopped pause", async () => {
    const aborted = scripted([step(), step()], { abortAfter: 2 });
    expect(await waitForReply(aborted.io, { hasText: true, close: false })).toMatchObject({ data: { stoppedBecause: "interrupted" } });
    expect(aborted.calls.at(-1)).toBe("commit 1 false");

    const paused = scripted([step({ pauseMs: 15_000 })], { pause: "stopped" });
    expect(await waitForReply(paused.io, { hasText: true, close: false })).toMatchObject({ data: { stoppedBecause: "interrupted" } });
    expect(paused.calls.at(-1)).toBe("commit 0 false");
  });

  it("returns an error result as it is, after the commit", async () => {
    const error: PoppyMessageStep = { result: { status: "error", code: "company_rejected", message: "The Company rejected the request." }, next: "stop", pauseMs: 0 };
    const { io, calls } = scripted([step(), error]);
    expect(await waitForReply(io, { hasText: true, close: true })).toEqual(error.result);
    expect(calls.at(-1)).toBe("commit 1 true");
  });

  it("takes closed from the commit", async () => {
    const { io } = scripted([step({ stop: "reply" })], { commit: step({ stop: "reply", data: { closed: true } }) });
    expect(await waitForReply(io, { hasText: true, close: true })).toMatchObject({ data: { closed: true, stoppedBecause: "reply" } });
  });
});

describe("waitForReply against the Mock Company", () => {
  let mock: MockCompany;
  let env: Awaited<ReturnType<typeof withPoppyEnv>>;

  beforeAll(async () => {
    env = await withPoppyEnv();
  });
  afterAll(() => env.restore());
  afterEach(() => expectNoViolations(mock));

  async function engineIo(knobs: Parameters<typeof companyWithAgent>[0]["knobs"]) {
    const clock = fakeClock();
    const made = await companyWithAgent({ knobs, clock });
    mock = made.mock;
    const { deps } = made;
    const userId = await insertUser(deps.db, "alice");
    await markAdded(deps, userId, "mock.test");
    const scope = { userId, eveSessionId: "eve_1", callId: "call_1", company: "mock.test" };
    let conversation: string | null = null;
    const remember = (value: PoppyMessageStep) => {
      if (value.result.status === "ok") conversation = value.result.data.conversation;
      return value;
    };
    const counts = { steps: 0, pauses: 0 };
    const io: WaitIo = {
      now: async () => {
        counts.steps++;
        return clock.now();
      },
      send: async (readIndex, textBudget, deadline) => {
        counts.steps++;
        return remember(await poppyMessage(deps, { ...scope, text: "What do you sell?", conversation, readIndex, deadline, textBudget }));
      },
      read: async (commitIndex, readIndex, textBudget, deadline) => {
        counts.steps++;
        return remember(await poppyRead(deps, { ...scope, conversation: conversation!, commitIndex, readIndex, deadline, textBudget }));
      },
      commit: async (commitIndex, close) => {
        counts.steps++;
        return poppyCommit(deps, { ...scope, conversation: conversation!, commitIndex, close });
      },
      pause: async (ms) => {
        counts.pauses++;
        clock.advance(ms);
        return "elapsed";
      },
      aborted: () => false,
    };
    return { io, counts };
  }

  it("answers, reads, and closes a conversation", async () => {
    const { io } = await engineIo({});
    const result = await waitForReply(io, { hasText: true, close: true });
    expect(result).toMatchObject({ status: "ok", data: { stoppedBecause: "reply", closed: true, working: false } });
    expect(mock.requests.filter((request) => request.path.endsWith("/close"))).toHaveLength(1);
  });

  it("keeps replay growth within 83 step calls and pauses for the full limit with workingStuck", async () => {
    const { io, counts } = await engineIo({ workingStuck: true, capWait: 0 });
    const result = await waitForReply(io, { hasText: true, close: true });
    expect(result).toMatchObject({ status: "ok", data: { stoppedBecause: "time_limit", working: true, closed: false } });
    expect(counts.steps + counts.pauses).toBeLessThanOrEqual(83);
    expect(mock.requests.filter((request) => request.path.endsWith("/close"))).toHaveLength(0);
  });
});
