import { appendFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { accessFor, settleBackground } from "../../server/utils/poppy/accounts";
import { finishSignIn } from "../../server/utils/poppy/sign-in";
import { expectNoViolations } from "./mock-company";
import { withPoppyEnv } from "./helpers/env";
import { LOGIN_SESSION, signInKit } from "./helpers/sign-in";
import type { SignInKit } from "./helpers/sign-in";

const BUDGET = {
  sign_in_callback_ms: 800,
  refresh_contention_p95_ms: 700,
  token_requests_per_account_hour: 2,
} as const;
const SIGN_INS = 50;
const CONCURRENT_CALLERS = 20;
const TOKEN_DELAY_MS = 200;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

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

function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? Number.NaN;
}

function record(probe: keyof typeof BUDGET, value: number) {
  const out = process.env.POPPY_PERF_OUT;
  if (out) appendFileSync(out, `${probe} ${value.toFixed(1)}\n`);
}

describe("P6 perf probes", () => {
  it(`times the callback of ${SIGN_INS} sign-ins within the p95 budget`, async () => {
    kit = await signInKit();
    const k = kit;
    const timings: number[] = [];
    for (let index = 0; index < SIGN_INS; index++) {
      const signInId = await k.open(["orders:read"], { kind: "new" });
      const location = await k.approve(await k.start(signInId));
      const query = Object.fromEntries(location.searchParams);
      const started = performance.now();
      const answer = await finishSignIn(k.deps, { userId: k.alice, loginSessionId: LOGIN_SESSION, query });
      timings.push(performance.now() - started);
      expect(answer).toEqual({ kind: "page", signInId });
    }
    record("sign_in_callback_ms", p95(timings));
    expect(p95(timings)).toBeLessThanOrEqual(BUDGET.sign_in_callback_ms);
  }, 60_000);

  it(`gives ${CONCURRENT_CALLERS} concurrent callers one refresh within the p95 budget`, async () => {
    kit = await signInKit();
    const k = kit;
    const accountId = await k.signIn();
    k.intercept(async (request, send) => {
      if (request.url.pathname === "/oauth/token") await new Promise((resolve) => setTimeout(resolve, TOKEN_DELAY_MS));
      return send(request);
    });
    k.clock.advance(2 * HOUR);
    const before = k.mock.auth.counts().refresh;
    const timings = await Promise.all(Array.from({ length: CONCURRENT_CALLERS }, async () => {
      const started = performance.now();
      const access = await accessFor(k.deps, accountId);
      expect(access).toHaveProperty("accessToken");
      return performance.now() - started;
    }));
    expect(k.mock.auth.counts().refresh - before).toBe(1);
    record("refresh_contention_p95_ms", p95(timings));
    expect(p95(timings)).toBeLessThanOrEqual(BUDGET.refresh_contention_p95_ms);
  });

  it("refreshes at most twice in an hour of one request a minute", async () => {
    kit = await signInKit({ accessTokenTtlSeconds: 3_600 });
    const k = kit;
    const accountId = await k.signIn();
    const before = k.mock.auth.counts().refresh;
    for (let minute = 0; minute < 60; minute++) {
      expect(await k.orders(accountId)).toMatchObject({ type: "answered", status: 200 });
      k.clock.advance(MINUTE);
    }
    const refreshes = k.mock.auth.counts().refresh - before;
    record("token_requests_per_account_hour", refreshes);
    expect(refreshes).toBeLessThanOrEqual(BUDGET.token_requests_per_account_hour);
  });
});
