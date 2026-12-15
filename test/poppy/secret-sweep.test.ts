import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { poppyWireLog } from "../../server/db/schema/poppy";
import { settleBackground, signOutAccount } from "../../server/utils/poppy/accounts";
import { listCompaniesForPage, listCompaniesForTool } from "../../server/utils/poppy/added-companies";
import { callApi } from "../../server/utils/poppy/api-call";
import { finishSignIn, readSignInForPage, readSignInState, requestSignIn } from "../../server/utils/poppy/sign-in";
import type { PoppyInternalAnswer } from "../../shared/types/poppy";
import { expectNoViolations } from "./mock-company";
import { TOKEN_PREFIXES } from "./mock-company/authorization-server";
import { withPoppyEnv } from "./helpers/env";
import { asLoginSessionUser } from "./helpers/fixtures";
import { LOGIN_SESSION, signInKit } from "./helpers/sign-in";
import type { SignInKit } from "./helpers/sign-in";

const HOUR = 3_600_000;
const COMPANY_URL_WITH_QUERY = /https?:\/\/[a-z0-9.-]*mock\.test[^\s"'\\]*\?/i;

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
let kit: SignInKit | undefined;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => {
  vi.restoreAllMocks();
  if (kit) expectNoViolations(kit.mock);
  kit = undefined;
});

function captureConsole(): string[] {
  const lines: string[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg) ?? String(arg))).join(" "));
    });
  }
  return lines;
}

function parked<T>(answer: PoppyInternalAnswer<T>) {
  if (answer.status !== "park") throw new Error(`expected a park, got ${JSON.stringify(answer)}`);
  return answer;
}

describe("secret sweep", () => {
  it("keeps every token, code, JWT and Company query string out of results, answers, the Wire log and the console", async () => {
    kit = await signInKit({ rotateRefreshTokens: true, dpop: "nonce" });
    const k = kit;
    const lines = captureConsole();
    const seen: unknown[] = [];
    const keep = <T>(value: T): T => {
      seen.push(value);
      return value;
    };
    const scope = (callId: string) => ({ userId: k.alice, eveSessionId: "eve_1", callId });
    const finish = async (signInId: string, grant?: string[]) => {
      const location = await k.approve(await k.start(signInId), "personal", grant);
      keep(await finishSignIn(k.deps, { userId: k.alice, loginSessionId: LOGIN_SESSION, query: Object.fromEntries(location.searchParams) }));
      keep(await readSignInState(k.deps, k.alice, signInId));
      keep(await readSignInForPage(k.deps, k.alice, signInId));
    };

    const first = parked(keep(await requestSignIn(k.deps, scope("call_sign_in"), { company: "mock.test", scopes: ["orders:read"] })));
    keep(await readSignInForPage(k.deps, k.alice, first.signInId));
    await finish(first.signInId);
    const accountId = (await readSignInState(k.deps, k.alice, first.signInId))!.account!.id;

    for (let index = 0; index < 3; index++) {
      k.clock.advance(HOUR);
      expect(keep(await callApi(k.deps, scope(`call_orders_${index}`), { domain: "mock.test", operation: "listOrders", account: accountId })))
        .toMatchObject({ status: "ok", data: { httpStatus: 200 } });
    }
    expect(k.mock.auth.counts().refresh).toBe(3);

    const stepUp = parked(keep(await requestSignIn(k.deps, scope("call_step_up"), { company: "mock.test", scopes: ["orders:write"], account: accountId })));
    await finish(stepUp.signInId);
    await settleBackground();
    keep(await listCompaniesForTool(k.deps, k.alice));
    keep(await listCompaniesForPage(k.deps, asLoginSessionUser(k.alice)));

    expect(keep(await signOutAccount(k.deps, k.alice, accountId))).toEqual({ confirmed: true });
    expect(keep(await callApi(k.deps, scope("call_after"), { domain: "mock.test", operation: "listOrders", account: accountId })))
      .toMatchObject({ status: "error", code: "signed_out" });
    const wireLog = keep(await k.deps.db.select().from(poppyWireLog));
    expect(wireLog.length).toBeGreaterThan(10);

    const swept = [JSON.stringify(seen), ...lines];
    expect(k.mock.requests.some((request) => request.body?.includes(TOKEN_PREFIXES.code))).toBe(true);
    for (const text of swept) {
      for (const prefix of Object.values(TOKEN_PREFIXES)) expect(text).not.toContain(prefix);
      expect(text).not.toContain("eyJ");
      expect(text).not.toMatch(COMPANY_URL_WITH_QUERY);
    }
    expect(lines.some((line) => line.includes("poppy.sign_in.completed"))).toBe(true);
    expect(lines.some((line) => line.includes("poppy.account.signed_out"))).toBe(true);
  });
});
