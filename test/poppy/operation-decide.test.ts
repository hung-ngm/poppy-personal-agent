import { describe, expect, it } from "vitest";
import { decideAfterUnclearAttempt, MAX_ATTEMPTS, SEND_WINDOW_MS } from "../../server/utils/poppy/operation-send";
import type { AttemptBudget, UnclearAttempt } from "../../server/utils/poppy/operation-send";

const ATTEMPTS: UnclearAttempt[] = [
  { kind: "not_sent" },
  { kind: "no_response" },
  ...[202, 400, 408, 409, 422, 429, 500, 502, 503, 504].flatMap((status) => [
    { kind: "status" as const, status, retryAfterMs: null, error: null },
    { kind: "status" as const, status, retryAfterMs: 2_000, error: null },
    { kind: "status" as const, status, retryAfterMs: 90_000, error: "unavailable" },
  ]),
];

const BUDGETS: AttemptBudget[] = [1, 2, 3].flatMap((attemptsMade) =>
  [0, 500, 1_999, 2_000, 60_000, SEND_WINDOW_MS].map((msLeft) => ({ attemptsMade, maxAttempts: MAX_ATTEMPTS, msLeft })));

const CASES = ATTEMPTS.flatMap((attempt) => BUDGETS.map((budget) => ({ attempt, budget })));

describe("decideAfterUnclearAttempt", () => {
  it("never retries before Retry-After", () => {
    for (const { attempt, budget } of CASES) {
      const decision = decideAfterUnclearAttempt(attempt, budget);
      if (decision !== "unknown" && attempt.kind === "status" && attempt.retryAfterMs !== null) {
        expect(decision.retryInMs).toBeGreaterThanOrEqual(attempt.retryAfterMs);
      }
    }
  });

  it("never waits past the time left, and answers unknown when it would", () => {
    for (const { attempt, budget } of CASES) {
      const decision = decideAfterUnclearAttempt(attempt, budget);
      if (decision !== "unknown") expect(decision.retryInMs).toBeLessThanOrEqual(budget.msLeft);
    }
    expect(decideAfterUnclearAttempt({ kind: "status", status: 503, retryAfterMs: 90_000, error: null }, { attemptsMade: 1, maxAttempts: 3, msLeft: 60_000 })).toBe("unknown");
  });

  it("answers unknown once the attempts are spent", () => {
    for (const attempt of ATTEMPTS) {
      expect(decideAfterUnclearAttempt(attempt, { attemptsMade: MAX_ATTEMPTS, maxAttempts: MAX_ATTEMPTS, msLeft: SEND_WINDOW_MS })).toBe("unknown");
    }
  });

  it("never gives up on a first attempt with no response while time is left", () => {
    for (const msLeft of [1, 1_000, SEND_WINDOW_MS]) {
      expect(decideAfterUnclearAttempt({ kind: "no_response" }, { attemptsMade: 1, maxAttempts: MAX_ATTEMPTS, msLeft })).not.toBe("unknown");
    }
  });
});
