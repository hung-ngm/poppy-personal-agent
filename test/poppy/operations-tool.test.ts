import { ConnectionAuthorizationFailedError } from "eve/connections";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import poppyApiCall from "../../agent/tools/poppy_api_call";
import poppyOperations from "../../agent/tools/poppy_operations";
import { callApi } from "../../server/utils/poppy/api-call";
import { COMPANY_TEXT_LIMIT } from "../../server/utils/poppy/company-text";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import { approveOperation, declineOperation, openStoredRequest, readOperationRow } from "../../server/utils/poppy/operations";
import { CONNECT_USER_ISSUER } from "../../shared/connect";
import type { OperationModelView, PoppyToolResult } from "../../shared/types/poppy";
import { expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { fakeClock } from "./helpers/clock";
import { companyWithAgent } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { asLoginSessionUser, insertUser, markAdded } from "./helpers/fixtures";
import { serveInternalApi } from "./helpers/internal-api";

type ApiContext = Parameters<typeof poppyApiCall.execute>[1];
type OperationsContext = Parameters<typeof poppyOperations.execute>[1];

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
let mock: MockCompany | undefined;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (mock) expectNoViolations(mock);
  mock = undefined;
});

const alice = asLoginSessionUser("alice");

function context<T>(getToken: unknown = vi.fn()): T {
  return {
    callId: "toolu_01",
    session: { id: "eve_session_1", auth: { current: { principalType: "user", principalId: "alice", authenticator: CONNECT_USER_ISSUER } } },
    getToken,
  } as unknown as T;
}

async function setup() {
  const made = await companyWithAgent({ clock: fakeClock() });
  mock = made.mock;
  const deps: PoppyDeps = made.deps;
  await insertUser(deps.db, "alice");
  await markAdded(deps, "alice", "mock.test");
  serveInternalApi(deps);
  return { deps, mock: made.mock };
}

const exchange = (item: string, order: string) => ({
  domain: "mock.test", operation: "requestExchange", params: { order_id: order }, body: { item_id: item, replacement_sku: "stormline-insulated-m" },
});

const listTool = async (input: Parameters<typeof poppyOperations.execute>[0]) =>
  await poppyOperations.execute(input, context<OperationsContext>()) as PoppyToolResult<{ operations: OperationModelView[] }>;

const rowIdOf = (options: { connection: { url: string } }) => new URL(options.connection.url).pathname.split("/").at(-1)!;

describe("poppy_api_call on an Operation", () => {
  it("waits on the Approval and returns the Company's answer once the approve route runs", async () => {
    const k = await setup();
    const getToken = vi.fn(async (_provider: unknown, options: { connection: { url: string } }) => {
      expect(options.connection.url).toContain("/poppy/approve/opr_");
      await approveOperation(k.deps, alice, rowIdOf(options));
      return { token: "settled" };
    });
    const result = await poppyApiCall.execute(exchange("itm_ok", "ord_1"), context<ApiContext>(getToken));
    expect(result).toMatchObject({ status: "ok", company: "mock.test", data: { httpStatus: 201 } });
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it("answers a replayed call from its own Operation without a second request to the Company", async () => {
    const k = await setup();
    const scope = { userId: "alice", eveSessionId: "eve_session_1", callId: "toolu_01" };
    const parked = await callApi(k.deps, scope, exchange("itm_ok", "ord_7"));
    if (parked.status !== "park" || parked.act !== "approval") throw new Error("expected a park");
    await approveOperation(k.deps, alice, parked.operationRowId);
    const sent = k.mock.ledger().requests.length;
    const getToken = vi.fn(async () => ({ token: "settled" }));
    expect(await poppyApiCall.execute(exchange("itm_ok", "ord_7"), context<ApiContext>(getToken)))
      .toMatchObject({ status: "ok", data: { httpStatus: 201 } });
    expect(k.mock.ledger().requests).toHaveLength(sent);
    expect(await callApi(k.deps, { ...scope, callId: "toolu_02" }, exchange("itm_ok", "ord_7"))).toMatchObject({ status: "park", act: "approval" });
    expect(k.mock.ledger().requests.length).toBeGreaterThan(sent);
  });

  it("returns operation_declined_by_user after a decline", async () => {
    const k = await setup();
    const getToken = vi.fn(async (_provider: unknown, options: { connection: { url: string } }) => {
      await declineOperation(k.deps, alice, rowIdOf(options));
      return { token: "settled" };
    });
    expect(await poppyApiCall.execute(exchange("itm_ok", "ord_3"), context<ApiContext>(getToken)))
      .toMatchObject({ status: "error", code: "operation_declined_by_user" });
  });

  it("returns unknown_outcome with the row id when the send ends unknown", async () => {
    const k = await setup();
    let rowId = "";
    const getToken = vi.fn(async (_provider: unknown, options: { connection: { url: string } }) => {
      rowId = rowIdOf(options);
      await approveOperation(k.deps, alice, rowId);
      return { token: "settled" };
    });
    expect(await poppyApiCall.execute(exchange("itm_lost", "ord_6"), context<ApiContext>(getToken)))
      .toEqual({ status: "unknown_outcome", reference: rowId });
    expect(await poppyApiCall.execute(exchange("itm_lost", "ord_6"), context<ApiContext>(vi.fn())))
      .toEqual({ status: "unknown_outcome", reference: rowId });
  });

  it("returns needs_user with the Approval page when the wait ends first", async () => {
    await setup();
    const getToken = vi.fn(async () => {
      throw new ConnectionAuthorizationFailedError("poppy", { reason: "cancelled" });
    });
    expect(await poppyApiCall.execute(exchange("itm_ok", "ord_2"), context<ApiContext>(getToken)))
      .toMatchObject({ status: "needs_user", act: "approval", url: expect.stringContaining("/poppy/approve/opr_") });
  });
});

describe("poppy_operations", () => {
  it("returns every model view field and keeps summaries and terms in companyText", async () => {
    const k = await setup();
    const parked = await callApi(k.deps, { userId: "alice", eveSessionId: "eve_1", callId: "c1" }, exchange("itm_ok", "ord_1"));
    if (parked.status !== "park" || parked.act !== "approval") throw new Error("expected a park");
    const result = await listTool({ limit: 20 });
    if (result.status !== "ok") throw new Error(JSON.stringify(result));
    expect(result.company).toBeNull();
    expect(result.data.operations).toEqual([{
      id: parked.operationRowId,
      company: "mock.test",
      state: "awaiting_approval",
      expiresAt: expect.any(String),
      approvedAt: null,
      approvalUrl: parked.url,
      replacedBy: null,
      outcome: null,
    }]);
    expect(result.companyText).toEqual([expect.objectContaining({ source: "company", company: "mock.test" })]);
    expect(result.companyText[0]!.text).toContain("ord_1");
    expect(JSON.stringify(result.data)).not.toContain("ord_1");
  });

  it("never returns a Poppy header value, a token, a stored URL, an Idempotency-Key or a reference", async () => {
    const k = await setup();
    const getToken = vi.fn(async (_provider: unknown, options: { connection: { url: string } }) => {
      await approveOperation(k.deps, alice, rowIdOf(options));
      return { token: "settled" };
    });
    await poppyApiCall.execute(exchange("itm_ok", "ord_1"), context<ApiContext>(getToken));
    const result = await listTool({ company: "mock.test", state: "performed", limit: 20 });
    if (result.status !== "ok") throw new Error(JSON.stringify(result));
    expect(result.data.operations).toMatchObject([{ state: "performed", outcome: "performed", approvalUrl: null }]);
    const row = (await readOperationRow(k.deps, result.data.operations[0]!.id))!;
    const stored = openStoredRequest(row);
    const text = JSON.stringify(result);
    for (const secret of [row.reference!, row.idempotencyKey!, stored.url, ...k.mock.ledger().requests.flatMap((request) => [request.idempotencyKey ?? ""]).filter(Boolean)]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(/poppy-(approval|session|extensions)/i);
    expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/);
  });

  it("caps companyText at the Company text limit", async () => {
    const k = await setup();
    for (let index = 0; index < 30; index++) {
      await callApi(k.deps, { userId: "alice", eveSessionId: "eve_1", callId: `c${index}` }, exchange("itm_ok", `ord_${100 + index}`));
    }
    const result = await listTool({ limit: 50 });
    if (result.status !== "ok") throw new Error(JSON.stringify(result));
    expect(result.data.operations).toHaveLength(30);
    const total = result.companyText.reduce((sum, item) => sum + item.text.length, 0);
    expect(total).toBeLessThanOrEqual(COMPANY_TEXT_LIMIT);
    expect(result.companyText.length).toBeLessThan(30);
  });

  it("answers company_not_added for a Company the User has not added", async () => {
    await setup();
    expect(await listTool({ company: "other.test", limit: 20 }))
      .toMatchObject({ status: "error", code: "company_not_added" });
  });
});
