import { afterAll, beforeAll, bench, describe } from "vitest";
import { callApi } from "../../server/utils/poppy/api-call";
import type { CompanyIdString } from "../../server/utils/poppy/approval-header";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import { approveOperation, listOperations, openStoredRequest, readOperationRow, recordOperationChallenge, sweepOperations } from "../../server/utils/poppy/operations";
import type { OperationRow } from "../../server/utils/poppy/operations";
import { buildApprovalPageView } from "../../server/utils/poppy/operation-view";
import { fakeClock } from "./helpers/clock";
import { companyWithAgent } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { asLoginSessionUser, insertUser, markAdded } from "./helpers/fixtures";

const RUNS = 50;
const PARKED_FOR_APPROVE = 120;
const LISTED_ROWS = 1_000;
const STALE_ROWS = 10;
const BIG_TERMS_BYTES = 2_048;

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
let deps: PoppyDeps;
let bigRow: OperationRow;
const waiting: string[] = [];
const alice = asLoginSessionUser("alice");

async function park(order: string, user = "alice"): Promise<string> {
  const result = await callApi(deps, { userId: user, eveSessionId: "eve_bench", callId: `call_${order}` }, {
    domain: "mock.test", operation: "requestExchange", params: { order_id: order }, body: { item_id: "itm_ok", replacement_sku: "stormline-insulated-m" },
  });
  if (result.status !== "park" || result.act !== "approval") throw new Error(`expected a park, got ${JSON.stringify(result)}`);
  return result.operationRowId;
}

async function copies(template: OperationRow, user: string, count: number, expiresAt: Date, prefix: string): Promise<void> {
  const request = openStoredRequest(template);
  for (let index = 0; index < count; index++) {
    await recordOperationChallenge(deps, {
      userId: user,
      addedCompanyId: template.addedCompanyId,
      accountId: template.accountId,
      sessionId: template.sessionId ?? "",
      request: { ...request, body: new TextEncoder().encode(`{"n":${index},"p":"${prefix}"}`) },
      challenge: {
        operationId: `${prefix}_${index}` as CompanyIdString,
        revision: "r1" as CompanyIdString,
        summary: `Bench Operation ${index}`,
        terms: { order_id: `ord_${index}`, price_difference: { amount: "70.00", currency: "USD" } },
        expiresAt,
      },
    });
  }
}

beforeAll(async () => {
  env = await withPoppyEnv();
  const clock = fakeClock();
  deps = (await companyWithAgent({ clock })).deps;
  await insertUser(deps.db, "alice");
  await insertUser(deps.db, "bob");
  await markAdded(deps, "alice", "mock.test");
  await markAdded(deps, "bob", "mock.test");
  for (let index = 0; index < PARKED_FOR_APPROVE; index++) waiting.push(await park(`ord_a${index}`));

  const template = (await readOperationRow(deps, await park("ord_template", "bob")))!;
  const result = await recordOperationChallenge(deps, {
    userId: "bob",
    addedCompanyId: template.addedCompanyId,
    accountId: template.accountId,
    sessionId: template.sessionId ?? "",
    request: { ...openStoredRequest(template), body: new TextEncoder().encode("{\"big\":true}") },
    challenge: {
      operationId: "exc_big" as CompanyIdString,
      revision: "r1" as CompanyIdString,
      summary: "Exchange with long terms",
      terms: { order_id: "ord_big", note: "x".repeat(BIG_TERMS_BYTES - 64), price_difference: { amount: "70.00", currency: "USD" } },
      expiresAt: new Date(clock.now() + 15 * 60_000),
    },
  });
  if (result.kind !== "awaiting") throw new Error("expected an awaiting row");
  bigRow = result.row;

  await copies(template, "bob", LISTED_ROWS - STALE_ROWS, new Date(clock.now() + 15 * 60_000), "exc_live");
  await copies(template, "bob", STALE_ROWS, new Date(clock.now() + 5_000), "exc_stale");
}, 600_000);
afterAll(() => env.restore());

describe("operations", () => {
  bench("approve-ok", async () => {
    const id = waiting.shift() ?? await park(`ord_extra_${Date.now()}_${Math.random()}`);
    await approveOperation(deps, alice, id);
  }, { iterations: RUNS, time: 0, warmupIterations: 2, warmupTime: 0 });

  bench("page-view", async () => {
    await buildApprovalPageView(deps, bigRow);
  }, { iterations: RUNS, time: 0, warmupIterations: 2, warmupTime: 0 });

  bench("list-1000", async () => {
    await listOperations(deps, "bob", { limit: 50 });
  }, { iterations: RUNS, time: 0, warmupIterations: 2, warmupTime: 0 });

  bench("sweep-1000", async () => {
    await sweepOperations(deps, "bob");
  }, { iterations: RUNS, time: 0, warmupIterations: 0, warmupTime: 0 });
});
