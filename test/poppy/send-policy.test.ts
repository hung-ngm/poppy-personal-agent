import { describe, expect, it } from "vitest";
import type { HttpMethod } from "../../server/utils/poppy/fetch";
import { decideAfterSend, MAX_ATTEMPTS } from "../../server/utils/poppy/send-policy";
import type { SendOutcome } from "../../server/utils/poppy/send-policy";

const METHODS: HttpMethod[] = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"];
const WRITES: HttpMethod[] = ["POST", "PUT", "PATCH", "DELETE"];
const answered = (status: number, retryAfterMs: number | null = null): SendOutcome => ({ kind: "answered", status, retryAfterMs });

describe("decideAfterSend", () => {
  it.each(WRITES)("never sends a %s that got no answer again", (method) => {
    for (const attempt of [1, 2, 3]) expect(decideAfterSend(method, { kind: "no_answer" }, attempt, 0)).toEqual({ next: "unknown_outcome" });
  });

  it.each(METHODS)("sends a %s that never left again", (method) => {
    expect(decideAfterSend(method, { kind: "not_sent" }, 1, 0)).toMatchObject({ next: "resend" });
  });

  it.each(METHODS)("waits at least Retry-After after a 429 to a %s, and returns when the wait is too long", (method) => {
    const decision = decideAfterSend(method, answered(429, 2_000), 1, 0);
    expect(decision.next).toBe("resend");
    expect(decision.next === "resend" && decision.delayMs).toBeGreaterThanOrEqual(2_000);
    expect(decideAfterSend(method, answered(429, 60_000), 1, 0)).toEqual({ next: "return" });
  });

  it("sends nothing again at the last attempt", () => {
    const outcomes: SendOutcome[] = [{ kind: "not_sent" }, { kind: "no_answer" }, answered(429, 0), answered(502), answered(503), answered(504), answered(200)];
    for (const method of METHODS) {
      for (const outcome of outcomes) expect(decideAfterSend(method, outcome, MAX_ATTEMPTS, 0).next).not.toBe("resend");
    }
  });

  it.each(METHODS)("returns ordinary answers to a %s", (method) => {
    for (const status of [200, 201, 302, 400, 404]) expect(decideAfterSend(method, answered(status), 1, 0)).toEqual({ next: "return" });
  });
});
