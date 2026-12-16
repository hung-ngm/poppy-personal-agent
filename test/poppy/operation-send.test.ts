import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { poppyOperations } from "../../server/db/schema/poppy";
import { callApi } from "../../server/utils/poppy/api-call";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import { approveOperation, declineOperation, OperationActError, openStoredRequest, readOperationRow } from "../../server/utils/poppy/operations";
import type { OperationRow, OperationRowId } from "../../server/utils/poppy/operations";
import { classifyApprovedResponse } from "../../server/utils/poppy/operation-send";
import type { AttemptResponse } from "../../server/utils/poppy/operation-send";
import { expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { BUSY_RETRY_AFTER_S, EXPIRING_TTL_MS } from "./mock-company/operations";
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

const alice = asLoginSessionUser("alice");

async function setup() {
  const clock = fakeClock();
  const made = await companyWithAgent({ clock });
  mock = made.mock;
  const sentAt: number[] = [];
  const deps: PoppyDeps = {
    ...made.deps,
    fetch: async (request) => {
      if (request.headers["Poppy-Approval"] ?? request.headers["poppy-approval"]) sentAt.push(clock.now());
      return made.deps.fetch(request);
    },
  };
  await insertUser(deps.db, "alice");
  await markAdded(deps, "alice", "mock.test");
  let calls = 0;
  const park = async (item: string, order: string): Promise<OperationRowId> => {
    const result = await callApi(deps, { userId: "alice", eveSessionId: "eve_1", callId: `call_${++calls}` }, {
      domain: "mock.test", operation: "requestExchange", params: { order_id: order }, body: { item_id: item, replacement_sku: "stormline-insulated-m" },
    });
    if (result.status !== "park" || result.act !== "approval") throw new Error(`expected an approval park, got ${JSON.stringify(result)}`);
    return result.operationRowId as OperationRowId;
  };
  const exchanges = (order: string) =>
    made.mock.ledger().requests.filter((request) => new URL(request.url).pathname === `/shop/orders/${order}/exchanges`);
  const approvals = (order: string) => exchanges(order).filter((request) => request.approval !== null);
  const ledgerOf = (item: string) => made.mock.ledger().operations.filter((operation) => operation.item_id === item);
  const row = async (id: string) => (await readOperationRow(deps, id))!;
  return { deps, clock, park, exchanges, approvals, ledgerOf, row, sentAt };
}

describe("approveOperation and the approved send", () => {
  it("performs itm_ok once with a fresh Idempotency-Key and a user Approval", async () => {
    const k = await setup();
    const id = await k.park("itm_ok", "ord_1");
    const result = await approveOperation(k.deps, alice, id);
    expect(result).toMatchObject({ settled: true, view: { state: "performed", outcome: { kind: "performed" } } });
    expect(await k.row(id)).toMatchObject({ state: "performed", lastEvent: "company_performed", outcomeStatus: 201, attempts: 1 });
    expect(k.ledgerOf("itm_ok")[0]!.performed).toBe(1);
    const [first, approved] = k.exchanges("ord_1");
    expect(approved!.approval).toMatchObject({ approver: "user", input_type: "tap", reference: expect.stringMatching(/^apr_[A-Za-z0-9_-]{22}$/) });
    expect(approved!.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(approved!.idempotencyKey).not.toBe(first!.idempotencyKey);
    expect([approved!.method, approved!.url, approved!.bodySha256]).toEqual([first!.method, first!.url, first!.bodySha256]);
    const stored = openStoredRequest(await k.row(id));
    expect(createHash("sha256").update(stored.body!).digest("hex")).toBe(approved!.bodySha256);
  });

  it("replaces r1 with r2 on itm_stale, asks again, and performs r2 only", async () => {
    const k = await setup();
    const r1 = await k.park("itm_stale", "ord_2");
    const first = await approveOperation(k.deps, alice, r1);
    expect(first.settled).toBe(false);
    expect(await k.row(r1)).toMatchObject({ state: "expired", lastEvent: "company_replaced" });
    const [r2] = await k.deps.db.select().from(poppyOperations).where(eq(poppyOperations.supersedesId, r1)) as OperationRow[];
    expect(r2).toMatchObject({ state: "awaiting_approval" });
    expect(first.view.replacedBy).toBe(r2!.id);
    const second = await approveOperation(k.deps, alice, r2!.id);
    expect(second.view.changes).toContainEqual({ path: "price_difference.amount", label: "Price difference amount", before: "70.00", after: "75.00" });
    expect(second).toMatchObject({ settled: true, view: { state: "performed" } });
    expect(k.ledgerOf("itm_stale")[0]!.revisions.map((revision) => revision.performed)).toEqual([0, 1]);
  });

  it("refuses an itm_expiring Approval after the expiry margin and sends nothing", async () => {
    const k = await setup();
    const id = await k.park("itm_expiring", "ord_4");
    k.clock.advance(EXPIRING_TTL_MS - 10_000);
    await expect(approveOperation(k.deps, alice, id)).rejects.toMatchObject({ statusCode: 409, code: "operation_expired" });
    expect(await k.row(id)).toMatchObject({ state: "expired", lastEvent: "lapsed" });
    expect(k.approvals("ord_4")).toEqual([]);
  });

  it("retries itm_slow with the same bytes, Approval and Idempotency-Key and performs once", async () => {
    const k = await setup();
    const id = await k.park("itm_slow", "ord_5");
    const result = await approveOperation(k.deps, alice, id);
    expect(result.view.state).toBe("performed");
    const sent = k.approvals("ord_5");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.bodySha256).toBe(sent[0]!.bodySha256);
    expect(sent[1]!.approval).toEqual(sent[0]!.approval);
    expect(sent[1]!.idempotencyKey).toBe(sent[0]!.idempotencyKey);
    expect(k.ledgerOf("itm_slow")[0]!.performed).toBe(1);
  });

  it("ends itm_lost unknown after the attempts are spent", async () => {
    const k = await setup();
    const id = await k.park("itm_lost", "ord_6");
    const result = await approveOperation(k.deps, alice, id);
    expect(result.view).toMatchObject({ state: "unknown", outcome: { kind: "unknown" } });
    expect(await k.row(id)).toMatchObject({ state: "unknown", unknownReason: "attempts_spent", attempts: 3 });
    const sent = k.approvals("ord_6");
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((request) => `${request.bodySha256} ${request.idempotencyKey} ${request.approval?.reference}`)).size).toBe(1);
    expect(k.ledgerOf("itm_lost")[0]!.performed).toBe(1);
  });

  it("waits out Retry-After on itm_busy and performs on the retry", async () => {
    const k = await setup();
    const id = await k.park("itm_busy", "ord_7");
    const result = await approveOperation(k.deps, alice, id);
    expect(result.view.state).toBe("performed");
    expect(k.sentAt).toHaveLength(2);
    expect(k.sentAt[1]! - k.sentAt[0]!).toBeGreaterThanOrEqual(BUSY_RETRY_AFTER_S * 1_000);
    expect(k.ledgerOf("itm_busy")[0]!.performed).toBe(1);
  });

  it("answers 409 to a second approval and 404 to another User", async () => {
    const k = await setup();
    await insertUser(k.deps.db, "bob");
    const id = await k.park("itm_ok", "ord_8");
    await expect(approveOperation(k.deps, asLoginSessionUser("bob"), id)).rejects.toMatchObject({ statusCode: 404 });
    await approveOperation(k.deps, alice, id);
    const second = approveOperation(k.deps, alice, id);
    await expect(second).rejects.toBeInstanceOf(OperationActError);
    await expect(approveOperation(k.deps, alice, id)).rejects.toMatchObject({ statusCode: 409, code: "operation_not_waiting", view: { state: "performed" } });
    expect(k.approvals("ord_8")).toHaveLength(1);
  });

  it("declines without contacting the Company", async () => {
    const k = await setup();
    const id = await k.park("itm_ok", "ord_3");
    const before = k.exchanges("ord_3").length;
    expect(await declineOperation(k.deps, alice, id)).toMatchObject({ settled: true, view: { state: "declined", outcome: { kind: "declined_by_user" } } });
    expect(k.exchanges("ord_3")).toHaveLength(before);
    await expect(approveOperation(k.deps, alice, id)).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("classifyApprovedResponse", () => {
  const row = { operationId: "exc_1", revision: "r1" } as OperationRow;
  const response = (status: number, body: unknown = {}, retryAfterMs: number | null = null): AttemptResponse =>
    ({ kind: "response", status, retryAfterMs, body: new Uint8Array(Buffer.from(JSON.stringify(body))) });
  const challenge = (revision: string, operationId = "exc_1") =>
    ({ error: "approval_required", operation: { operation_id: operationId, revision, terms: {}, expires_at: "2099-01-01T00:00:00Z" } });

  it("classifies every row of the table", () => {
    expect(classifyApprovedResponse(response(201), row, 1).kind).toBe("performed");
    expect(classifyApprovedResponse(response(200), row, 2).kind).toBe("performed");
    expect(classifyApprovedResponse(response(403, { error: "approval_declined", operation_id: "exc_1", revision: "r1", reason: "No" }), row, 1).kind).toBe("declined");
    expect(classifyApprovedResponse(response(403, challenge("r2")), row, 1)).toMatchObject({ kind: "replaced", challenge: { revision: "r2" } });
    expect(classifyApprovedResponse(response(403, challenge("r2")), row, 2)).toEqual({ kind: "unknown_now", reason: "retry_got_new_revision" });
    expect(classifyApprovedResponse(response(403, challenge("r1")), row, 1)).toEqual({ kind: "unknown_now", reason: "named_revision_returned" });
    expect(classifyApprovedResponse(response(403, { error: "approval_declined", operation_id: "exc_9", revision: "r1" }), row, 1))
      .toEqual({ kind: "unknown_now", reason: "unclear_status" });
    expect(classifyApprovedResponse(response(202), row, 1)).toEqual({ kind: "unclear", attempt: { kind: "status", status: 202, retryAfterMs: null, error: null } });
    expect(classifyApprovedResponse(response(429, { error: "rate_limited" }, 3_000), row, 1))
      .toEqual({ kind: "unclear", attempt: { kind: "status", status: 429, retryAfterMs: 3_000, error: "rate_limited" } });
    expect(classifyApprovedResponse(response(503, {}, 2_000), row, 1)).toMatchObject({ kind: "unclear", attempt: { status: 503, retryAfterMs: 2_000 } });
    expect(classifyApprovedResponse({ kind: "no_response" }, row, 1)).toEqual({ kind: "unclear", attempt: { kind: "no_response" } });
    expect(classifyApprovedResponse({ kind: "not_sent" }, row, 1)).toEqual({ kind: "unclear", attempt: { kind: "not_sent" } });
  });
});
