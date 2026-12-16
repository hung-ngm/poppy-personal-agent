import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { callApi } from "../../server/utils/poppy/api-call";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import type { SafeAnswer, SafeRequest } from "../../server/utils/poppy/fetch";
import { approveOperation, readOperationRow } from "../../server/utils/poppy/operations";
import type { OperationRowId } from "../../server/utils/poppy/operations";
import { NOT_PERFORMED_GRACE_MS, resolveUnknown, statusLookupFor } from "../../server/utils/poppy/operation-lookups";
import { expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { fakeClock } from "./helpers/clock";
import { companyWithAgent } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { asLoginSessionUser, insertUser, markAdded } from "./helpers/fixtures";

let mock: MockCompany | undefined;
let env: Awaited<ReturnType<typeof withPoppyEnv>>;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => {
  if (mock) expectNoViolations(mock);
  mock = undefined;
});

const isApproval = (request: SafeRequest) => Object.keys(request.headers).some((name) => name.toLowerCase() === "poppy-approval");

async function setup() {
  const clock = fakeClock();
  const made = await companyWithAgent({ clock });
  mock = made.mock;
  const blocking = { approvals: false };
  const deps: PoppyDeps = {
    ...made.deps,
    fetch: async (request): Promise<SafeAnswer> =>
      blocking.approvals && isApproval(request) ? { type: "never_sent", reason: "connect" } : made.deps.fetch(request),
  };
  await insertUser(deps.db, "alice");
  await markAdded(deps, "alice", "mock.test");
  let calls = 0;
  const unknownRow = async (item: string, order: string): Promise<OperationRowId> => {
    const parked = await callApi(deps, { userId: "alice", eveSessionId: "eve_1", callId: `call_${++calls}` }, {
      domain: "mock.test", operation: "requestExchange", params: { order_id: order }, body: { item_id: item, replacement_sku: "stormline-insulated-m" },
    });
    if (parked.status !== "park" || parked.act !== "approval") throw new Error("expected an approval park");
    const id = parked.operationRowId as OperationRowId;
    await approveOperation(deps, asLoginSessionUser("alice"), id);
    return id;
  };
  const requests = (order: string) => made.mock.ledger().requests.filter((request) => new URL(request.url).pathname.startsWith(`/shop/orders/${order}/exchanges`));
  const performed = (item: string) => made.mock.ledger().operations.find((operation) => operation.item_id === item)?.performed;
  const state = async (id: string) => (await readOperationRow(deps, id))!.state;
  return { deps, clock, blocking, unknownRow, requests, performed, state };
}

describe("statusLookupFor", () => {
  it("registers the Mock Company only", () => {
    expect(statusLookupFor("mock.test")).not.toBeNull();
    expect(statusLookupFor("localhost:4010")).not.toBeNull();
    expect(statusLookupFor("cliffside.example")).toBeNull();
    expect(statusLookupFor("printwithpoppy.com")).toBeNull();
  });
});

describe("resolveUnknown", () => {
  it("ends a row whose send never reached the Company performed through the resend alone", async () => {
    const k = await setup();
    k.blocking.approvals = true;
    const id = await k.unknownRow("itm_ok", "ord_1");
    expect(await k.state(id)).toBe("unknown");
    expect(k.performed("itm_ok")).toBe(0);
    k.blocking.approvals = false;
    const resolved = await resolveUnknown(k.deps, id);
    expect(resolved).toMatchObject({ state: "performed", lastEvent: "resend_performed" });
    expect(k.performed("itm_ok")).toBe(1);
    expect(k.requests("ord_1").filter((request) => request.method === "GET")).toEqual([]);
  });

  it("ends itm_lost performed after the resend times out and the lookup answers", async () => {
    const k = await setup();
    const id = await k.unknownRow("itm_lost", "ord_6");
    expect(await k.state(id)).toBe("unknown");
    const approvalsBefore = k.requests("ord_6").filter((request) => request.approval !== null);
    const resolved = await resolveUnknown(k.deps, id);
    expect(resolved).toMatchObject({ state: "performed", lastEvent: "lookup_performed" });
    const all = k.requests("ord_6");
    const approvals = all.filter((request) => request.approval !== null);
    expect(approvals).toHaveLength(approvalsBefore.length + 1);
    expect(new Set(approvals.map((request) => `${request.bodySha256} ${request.idempotencyKey} ${request.approval?.reference}`)).size).toBe(1);
    const lookups = all.filter((request) => request.method === "GET");
    expect(lookups.length).toBeGreaterThan(0);
    for (const lookup of lookups) expect([lookup.approval, lookup.bodySha256]).toEqual([null, null]);
    expect(k.performed("itm_lost")).toBe(1);
  });

  it("keeps a never-performed Operation unknown until after its expiry, then expires it", async () => {
    const k = await setup();
    k.blocking.approvals = true;
    const id = await k.unknownRow("itm_ok", "ord_2");
    expect(await resolveUnknown(k.deps, id)).toMatchObject({ state: "unknown" });
    k.clock.advance(15 * 60_000);
    expect(await resolveUnknown(k.deps, id)).toMatchObject({ state: "unknown" });
    k.clock.advance(NOT_PERFORMED_GRACE_MS);
    expect(await resolveUnknown(k.deps, id)).toMatchObject({ state: "expired", lastEvent: "lookup_not_performed" });
    expect(k.performed("itm_ok")).toBe(0);
  });

  it("leaves a row unknown after expires_at at a Company without a lookup", async () => {
    const k = await setup();
    k.blocking.approvals = true;
    const id = await k.unknownRow("itm_ok", "ord_3");
    k.clock.advance(20 * 60_000);
    const before = k.requests("ord_3").length;
    expect(await resolveUnknown(k.deps, id, () => null)).toMatchObject({ state: "unknown" });
    expect(k.requests("ord_3")).toHaveLength(before);
  });
});
