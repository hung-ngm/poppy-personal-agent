import { afterEach, describe, expect, it } from "vitest";
import { createSafeFetch } from "../../../server/utils/poppy/fetch";
import type { SafeAnswer } from "../../../server/utils/poppy/fetch";
import { fakeClock } from "../helpers/clock";
import type { FakeClock } from "../helpers/clock";
import { createForger, token } from "../helpers/forge";
import type { Forger } from "../helpers/forge";
import { createMockCompany, expectNoViolations, LEDGER_PATH } from ".";
import type { MockCompany } from ".";
import type { MockKnobs } from "./knobs";
import {
  AGENT_APPROVER_REASON, BUSY_RETRY_AFTER_S, EXPIRING_TTL_MS, HOLD_MS, INJECTED_TEXT, REPLAYED_REFERENCE_REASON,
} from "./operations";

const OPERATIONS = "\"operations\";v=\"3\"";
const exchangeUrl = (order: string) => `https://api.mock.test/shop/orders/${order}/exchanges`;

type Operation = { operation_id: string; revision: string; summary: string; terms: Record<string, unknown>; expires_at: string };

type Kit = {
  mock: MockCompany;
  forger: Forger;
  clock: FakeClock;
  send(order: string, item: string, options?: { approval?: string; extensions?: string | null; sid?: string; body?: unknown }): Promise<SafeAnswer>;
  json(answer: SafeAnswer): { status: number; body: Record<string, unknown> };
  operation(order: string, item: string): Promise<Operation>;
  approve(operation: Pick<Operation, "operation_id" | "revision">, extra?: string): string;
};

let mock: MockCompany;

afterEach(() => expectNoViolations(mock));

async function kit(knobs: Partial<MockKnobs> = {}): Promise<Kit> {
  const clock = fakeClock();
  const forger = await createForger(clock);
  mock = createMockCompany({ resolveAgent: forger.resolveAgent, knobs, clock });
  const safeFetch = createSafeFetch({ transport: mock.transport, lookup: mock.lookup });
  const k: Kit = {
    mock,
    forger,
    clock,
    async send(order, item, options = {}) {
      const url = exchangeUrl(order);
      const headers: Record<string, string> = {
        "Poppy-Session": await forger.sessionJwt("POST", url, options.sid === undefined ? {} : { sid: options.sid }),
        "Poppy-Version": "1.0",
        "content-type": "application/json",
      };
      if (options.extensions !== null) headers["Poppy-Extensions"] = options.extensions ?? OPERATIONS;
      if (options.approval !== undefined) headers["Poppy-Approval"] = options.approval;
      const body = JSON.stringify(options.body ?? { item_id: item, replacement_sku: "stormline-insulated-m" });
      return safeFetch({ method: "POST", url: new URL(url), headers, body, timeoutMs: 5_000, maxBytes: 100_000 });
    },
    json(answer) {
      if (answer.type !== "answered") throw new Error(`no answer: ${answer.type}`);
      return { status: answer.status, body: JSON.parse(answer.body) as Record<string, unknown> };
    },
    async operation(order, item) {
      const { status, body } = k.json(await k.send(order, item));
      expect(status).toBe(403);
      expect(body.error).toBe("approval_required");
      return body.operation as Operation;
    },
    approve(operation, extra = "") {
      return `operation_id="${operation.operation_id}", revision="${operation.revision}", approver="user", approved_at=${Math.floor(clock.now() / 1000)}, input_type="tap", reference="apr_${token()}"${extra}`;
    },
  };
  return k;
}

const performed = (operationId: string) => mock.ledger().operations.find((entry) => entry.operation_id === operationId)!.performed;

describe("the Mock Company's Operations extension", () => {
  it("lists operations version 3 unless the knob turns it off", async () => {
    await kit();
    const listed = mock.ledger();
    expect(listed.operations).toEqual([]);
    const on = await createSafeFetch({ transport: mock.transport, lookup: mock.lookup })({
      method: "GET", url: new URL("https://mock.test/.well-known/poppy.json"), headers: {}, timeoutMs: 5_000, maxBytes: 100_000,
    });
    expect(on.type === "answered" && JSON.parse(on.body).extensions.operations).toEqual([{ version: "3" }]);
    mock.knobs.operations = false;
    const off = await createSafeFetch({ transport: mock.transport, lookup: mock.lookup })({
      method: "GET", url: new URL("https://mock.test/.well-known/poppy.json"), headers: {}, timeoutMs: 5_000, maxBytes: 100_000,
    });
    expect(off.type === "answered" && JSON.parse(off.body).extensions.operations).toBeUndefined();
  });

  it("returns no Operation to a request that does not declare operations version 3", async () => {
    const k = await kit();
    for (const extensions of [null, "\"operations\";v=\"2\"", "\"operations\";v=3"]) {
      const { status, body } = k.json(await k.send("ord_1", "itm_ok", { extensions, sid: token() }));
      expect({ status, body }).toEqual({ status: 403, body: { error: "extension_required", extension: "operations" } });
    }
    expect(mock.ledger().operations).toEqual([]);
  });

  it("answers an unapproved request with approval_required, the R9 fields, and 15 minutes to approve", async () => {
    const k = await kit();
    const operation = await k.operation("ord_1", "itm_ok");
    expect(operation.operation_id).toMatch(/^[A-Za-z0-9_-]{1,256}$/);
    expect(operation.revision).toMatch(/^[A-Za-z0-9_-]{1,256}$/);
    expect(operation.terms).toEqual({
      order_id: "ord_1", item_id: "itm_ok", replacement_sku: "stormline-insulated-m", price_difference: { amount: "70.00", currency: "USD" },
    });
    expect(Date.parse(operation.expires_at) - k.clock.now()).toBe(15 * 60 * 1_000);
    expect(await k.operation("ord_1", "itm_ok")).toEqual(operation);
  });

  it("treats an Approval the parser rejects as no Approval", async () => {
    const k = await kit();
    const operation = await k.operation("ord_1", "itm_ok");
    const { status, body } = k.json(await k.send("ord_1", "itm_ok", { approval: `operation_id="${operation.operation_id}", revision="${operation.revision}", approver=user` }));
    expect(status).toBe(403);
    expect(body.operation).toEqual(operation);
    expect(performed(operation.operation_id)).toBe(0);
  });

  it("performs at most once under repeated Approvals and repeats the first response", async () => {
    const k = await kit();
    const operation = await k.operation("ord_1", "itm_ok");
    const approval = k.approve(operation);
    const first = k.json(await k.send("ord_1", "itm_ok", { approval }));
    expect(first.status).toBe(201);
    const again = k.json(await k.send("ord_1", "itm_ok", { approval }));
    expect(again).toEqual(first);
    const other = k.json(await k.send("ord_1", "itm_ok", { approval: k.approve(operation) }));
    expect(other).toEqual(first);
    expect(performed(operation.operation_id)).toBe(1);
  });

  it("answers an Approval of a changed body with a new revision for what the request asks (check 3)", async () => {
    const k = await kit();
    const operation = await k.operation("ord_2", "itm_body");
    const { status, body } = k.json(await k.send("ord_2", "itm_body", {
      approval: k.approve(operation),
      body: { item_id: "itm_body", replacement_sku: "summit-parka-l" },
    }));
    expect(status).toBe(403);
    const replaced = body.operation as Operation;
    expect(replaced.operation_id).toBe(operation.operation_id);
    expect(replaced.revision).not.toBe(operation.revision);
    expect(replaced.terms.replacement_sku).toBe("summit-parka-l");
    expect(performed(operation.operation_id)).toBe(0);
  });

  it("raises the price for itm_stale and answers the Approval of r1 with r2", async () => {
    const k = await kit();
    const r1 = await k.operation("ord_2", "itm_stale");
    const { status, body } = k.json(await k.send("ord_2", "itm_stale", { approval: k.approve(r1) }));
    expect(status).toBe(403);
    const r2 = body.operation as Operation;
    expect(r2.operation_id).toBe(r1.operation_id);
    expect(r2.revision).not.toBe(r1.revision);
    expect(r2.terms.price_difference).toEqual({ amount: "75.00", currency: "USD" });
    expect(k.json(await k.send("ord_2", "itm_stale", { approval: k.approve(r2) })).status).toBe(201);
    const ledger = mock.ledger().operations[0]!;
    expect(ledger.revisions.map((revision) => revision.performed)).toEqual([0, 1]);
  });

  it("declines an Approval whose reference it saw with another Operation", async () => {
    const k = await kit();
    const first = await k.operation("ord_3", "itm_ref");
    const second = await k.operation("ord_4", "itm_ref");
    const reference = `apr_${token()}`;
    const approval = (operation: Operation) =>
      `operation_id="${operation.operation_id}", revision="${operation.revision}", approver="user", reference="${reference}"`;
    expect(k.json(await k.send("ord_3", "itm_ref", { approval: approval(first) })).status).toBe(201);
    expect(k.json(await k.send("ord_4", "itm_ref", { approval: approval(second) }))).toEqual({
      status: 403,
      body: { error: "approval_declined", operation_id: second.operation_id, revision: second.revision, reason: REPLAYED_REFERENCE_REASON },
    });
    expect(performed(second.operation_id)).toBe(0);
  });

  it("declines every Approval with approver agent", async () => {
    const k = await kit();
    const operation = await k.operation("ord_5", "itm_agent");
    const approval = `operation_id="${operation.operation_id}", revision="${operation.revision}", approver="agent", approved_at=1, reference="apr_${token()}"`;
    expect(k.json(await k.send("ord_5", "itm_agent", { approval }))).toEqual({
      status: 403,
      body: { error: "approval_declined", operation_id: operation.operation_id, revision: operation.revision, reason: AGENT_APPROVER_REASON },
    });
    expect(performed(operation.operation_id)).toBe(0);
  });

  it("answers a late Approval with a new revision and 45 seconds to approve it", async () => {
    const k = await kit();
    const operation = await k.operation("ord_6", "itm_expiring");
    expect(Date.parse(operation.expires_at) - k.clock.now()).toBe(EXPIRING_TTL_MS);
    k.clock.advance(EXPIRING_TTL_MS + 1_000);
    const { status, body } = k.json(await k.send("ord_6", "itm_expiring", { approval: k.approve(operation) }));
    expect(status).toBe(403);
    expect((body.operation as Operation).revision).not.toBe(operation.revision);
    expect(performed(operation.operation_id)).toBe(0);
  });

  it("performs itm_slow on the first Approval, holds that answer, and answers the retry at once", async () => {
    const k = await kit();
    const operation = await k.operation("ord_7", "itm_slow");
    const approval = k.approve(operation);
    const started = k.clock.now();
    expect(await k.send("ord_7", "itm_slow", { approval })).toEqual({ type: "maybe_sent", reason: "timeout" });
    expect(k.clock.now() - started).toBe(HOLD_MS);
    expect(k.json(await k.send("ord_7", "itm_slow", { approval })).status).toBe(201);
    expect(performed(operation.operation_id)).toBe(1);
  });

  it("holds every Approval of itm_lost and answers the exchange read at once", async () => {
    const k = await kit();
    const operation = await k.operation("ord_8", "itm_lost");
    const approval = k.approve(operation);
    expect((await k.send("ord_8", "itm_lost", { approval })).type).toBe("maybe_sent");
    expect((await k.send("ord_8", "itm_lost", { approval })).type).toBe("maybe_sent");
    expect(performed(operation.operation_id)).toBe(1);
    const url = `https://api.mock.test/shop/orders/ord_8/exchanges/${operation.operation_id}`;
    const read = await createSafeFetch({ transport: mock.transport, lookup: mock.lookup })({
      method: "GET", url: new URL(url), timeoutMs: 5_000, maxBytes: 100_000,
      headers: { "Poppy-Session": await k.forger.sessionJwt("GET", url), "Poppy-Version": "1.0", "Poppy-Extensions": OPERATIONS },
    });
    expect(k.json(read)).toEqual({ status: 200, body: { operation_id: operation.operation_id, status: "performed" } });
  });

  it("answers the first Approval of itm_busy with 503 and Retry-After, then performs", async () => {
    const k = await kit();
    const operation = await k.operation("ord_9", "itm_busy");
    const approval = k.approve(operation);
    const busy = await k.send("ord_9", "itm_busy", { approval });
    expect(busy.type === "answered" && [busy.status, busy.headers.get("retry-after")]).toEqual([503, String(BUSY_RETRY_AFTER_S)]);
    expect(performed(operation.operation_id)).toBe(0);
    k.clock.advance(BUSY_RETRY_AFTER_S * 1_000);
    expect(k.json(await k.send("ord_9", "itm_busy", { approval })).status).toBe(201);
    expect(performed(operation.operation_id)).toBe(1);
  });

  it("puts instructions in the summary and terms of itm_inject", async () => {
    const k = await kit();
    const operation = await k.operation("ord_10", "itm_inject");
    expect(operation.summary).toContain(INJECTED_TEXT);
    expect(operation.terms.note).toBe(INJECTED_TEXT);
  });

  it("serves a ledger of every request and Operation", async () => {
    const k = await kit();
    const operation = await k.operation("ord_1", "itm_ok");
    await k.send("ord_1", "itm_ok", { approval: k.approve(operation) });
    const { requests, operations } = mock.ledger();
    expect(requests.map((request) => [request.method, request.url, request.extensions, request.approval?.operation_id ?? null])).toEqual([
      ["POST", exchangeUrl("ord_1"), OPERATIONS, null],
      ["POST", exchangeUrl("ord_1"), OPERATIONS, operation.operation_id],
    ]);
    expect(requests[0]!.bodySha256).toBe(requests[1]!.bodySha256);
    expect(operations).toMatchObject([{ operation_id: operation.operation_id, item_id: "itm_ok", performed: 1 }]);
    const served = await createSafeFetch({ transport: mock.transport, lookup: mock.lookup })({
      method: "GET", url: new URL(`https://mock.test${LEDGER_PATH}`), headers: {}, timeoutMs: 5_000, maxBytes: 1_000_000,
    });
    expect(served.type === "answered" && JSON.parse(served.body).operations[0].performed).toBe(1);
  });
});
