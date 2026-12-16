import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { poppyOperations } from "../../server/db/schema/poppy";
import { callApi } from "../../server/utils/poppy/api-call";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import type { SafeAnswer, SafeRequest } from "../../server/utils/poppy/fetch";
import { parseApprovalDeclined, parseApprovalRequired, SUMMARY_LIMIT_CHARS, TERMS_LIMIT_BYTES } from "../../server/utils/poppy/operation-challenge";
import { applyOperationEvent, openStoredRequest } from "../../server/utils/poppy/operations";
import type { OperationRow, OperationRowId } from "../../server/utils/poppy/operations";
import { listCompaniesForTool } from "../../server/utils/poppy/added-companies";
import { actReaders } from "../../server/utils/poppy/waits";
import type { ApprovalReference, CompanyIdString } from "../../server/utils/poppy/approval-header";
import { expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import type { MockKnobs } from "./mock-company/knobs";
import { fakeClock } from "./helpers/clock";
import { companyWithAgent, TEST_IDENTITY_ORIGIN } from "./helpers/deps";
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

const EXCHANGE = { item_id: "itm_ok", replacement_sku: "stormline-insulated-m" };
const exchangePath = "/shop/orders/ord_1/exchanges";

async function setup(knobs: Partial<MockKnobs> = {}, rewrite?: (request: SafeRequest, answer: SafeAnswer) => SafeAnswer) {
  const clock = fakeClock();
  const made = await companyWithAgent({ knobs, clock });
  mock = made.mock;
  const deps: PoppyDeps = rewrite
    ? { ...made.deps, fetch: async (request) => rewrite(request, await made.deps.fetch(request)) }
    : made.deps;
  await insertUser(deps.db, "alice");
  await markAdded(deps, "alice", "mock.test");
  let calls = 0;
  const call = (body: Record<string, unknown> = EXCHANGE) =>
    callApi(deps, { userId: "alice", eveSessionId: "eve_1", callId: `call_${++calls}` }, {
      domain: "mock.test", operation: "requestExchange", params: { order_id: "ord_1" }, body,
    });
  const exchanges = () => made.mock.ledger().requests.filter((request) => new URL(request.url).pathname === exchangePath);
  const rows = async () => (await deps.db.select().from(poppyOperations)) as OperationRow[];
  return { deps, clock, call, exchanges, rows, mock: made.mock };
}

describe("callApi challenge intake", () => {
  it("parks on approval_required with one waiting row whose stored body is the bytes sent", async () => {
    const { call, exchanges, rows } = await setup();
    const parked = await call();
    const [row] = await rows();
    expect(parked).toEqual({ status: "park", act: "approval", operationRowId: row!.id, url: `${TEST_IDENTITY_ORIGIN}/poppy/approve/${row!.id}` });
    expect(row).toMatchObject({ state: "awaiting_approval", requestMethod: "POST", accountId: null });
    const [sent] = exchanges();
    const stored = openStoredRequest(row!);
    expect(createHash("sha256").update(stored.body!).digest("hex")).toBe(sent!.bodySha256);
    expect(stored.url).toBe(sent!.url);
    expect(stored.headers.map(([name]) => name)).toEqual(["accept", "content-type"]);
  });

  it("answers a second identical call with the same page and sends nothing", async () => {
    const { call, exchanges } = await setup();
    const first = await call();
    const before = exchanges().length;
    expect(await call()).toEqual(first);
    expect(exchanges()).toHaveLength(before);
  });

  it("answers unknown_outcome with the row id and sends nothing while the same request is unknown", async () => {
    const { deps, call, exchanges, rows } = await setup();
    await call();
    const [row] = await rows();
    await applyOperationEvent(deps, row!.id, {
      kind: "user_approved",
      userId: asLoginSessionUser("alice"),
      approval: { operationId: row!.operationId as CompanyIdString, revision: row!.revision as CompanyIdString, approver: "user", approvedAt: 1, inputType: "tap", reference: "apr_test" as ApprovalReference },
      idempotencyKey: "key",
    });
    await applyOperationEvent(deps, row!.id, { kind: "outcome_lost", reason: "no_response" });
    const before = exchanges().length;
    expect(await call()).toEqual({ status: "unknown_outcome", reference: row!.id });
    expect(exchanges()).toHaveLength(before);
  });

  it("starts a separate Operation for a different body", async () => {
    const { call, rows } = await setup();
    await call();
    const other = await call({ item_id: "itm_body", replacement_sku: "stormline-insulated-m" });
    expect(other).toMatchObject({ status: "park", act: "approval" });
    expect(await rows()).toHaveLength(2);
  });

  it("answers company_protocol_error and records nothing for approval_required in a Session without operations", async () => {
    const forged = JSON.stringify({ error: "approval_required", operation: { operation_id: "exc_1", revision: "r1", terms: {}, expires_at: "2099-01-01T00:00:00Z" } });
    const { call, rows } = await setup({ operations: false }, (request, answer) =>
      request.url.pathname === exchangePath ? { type: "answered", status: 403, headers: new Headers({ "content-type": "application/json" }), body: forged } : answer);
    expect(await call()).toMatchObject({ status: "error", code: "company_protocol_error" });
    expect(await rows()).toEqual([]);
  });

  it("answers company_operation_invalid for an Operation it cannot read", async () => {
    const forged = JSON.stringify({ error: "approval_required", operation: { operation_id: "exc 1", revision: "r1", terms: {}, expires_at: "2099-01-01T00:00:00Z" } });
    const { call, rows } = await setup({}, (request, answer) =>
      request.url.pathname === exchangePath ? { type: "answered", status: 403, headers: new Headers({ "content-type": "application/json" }), body: forged } : answer);
    expect(await call()).toMatchObject({ status: "error", code: "company_operation_invalid" });
    expect(await rows()).toEqual([]);
  });

  it("opens the approval act while the head waits and lists it as waiting for the User", async () => {
    const { deps, call, rows } = await setup();
    await call();
    const [row] = await rows();
    expect(await actReaders.approval(deps, row!.id)).toEqual({
      userId: "alice",
      open: true,
      prompt: { displayName: expect.stringMatching(/^Approve at /), instructions: "Open this page while signed in to approve or decline." },
    });
    const listed = await listCompaniesForTool(deps, "alice");
    expect(listed.status === "ok" && listed.data.waiting).toContainEqual({ act: "approval", domain: "mock.test", url: `${TEST_IDENTITY_ORIGIN}/poppy/approve/${row!.id}` });
    await applyOperationEvent(deps, row!.id as OperationRowId, { kind: "user_declined", userId: asLoginSessionUser("alice") });
    expect(await actReaders.approval(deps, row!.id)).toMatchObject({ open: false });
  });
});

describe("parseApprovalRequired", () => {
  const operation = { operation_id: "exc_1", revision: "r1", summary: "Exchange", terms: { a: 1 }, expires_at: "2026-12-16T10:00:00.5+01:00" };
  const body = (patch: Record<string, unknown> = {}) => ({ error: "approval_required", message: "x", extra: true, operation: { ...operation, ...patch } });

  it("reads the R9 fields and ignores other members", () => {
    expect(parseApprovalRequired(403, body({ other: 1 }))).toEqual({
      operationId: "exc_1", revision: "r1", summary: "Exchange", terms: { a: 1 }, expiresAt: new Date("2026-12-16T09:00:00.500Z"),
    });
    expect(parseApprovalRequired(403, body({ summary: undefined }))).toMatchObject({ summary: null });
  });

  it("answers not_a_challenge for another status or error", () => {
    expect(parseApprovalRequired(400, body())).toBe("not_a_challenge");
    expect(parseApprovalRequired(403, { error: "forbidden" })).toBe("not_a_challenge");
    expect(parseApprovalRequired(403, "approval_required")).toBe("not_a_challenge");
  });

  it.each([
    ["a missing revision", { revision: undefined }],
    ["an id with a space", { operation_id: "exc 1" }],
    ["an id of 257 characters", { revision: "a".repeat(257) }],
    ["terms that are an array", { terms: [1] }],
    ["an expires_at without a zone", { expires_at: "2026-12-16T10:00:00" }],
    ["an empty summary", { summary: "" }],
    ["a summary past the cap", { summary: "s".repeat(SUMMARY_LIMIT_CHARS + 1) }],
    ["terms past the cap", { terms: { big: "x".repeat(TERMS_LIMIT_BYTES) } }],
  ])("answers invalid for %s", (_case, patch) => {
    expect(parseApprovalRequired(403, body(patch))).toBe("invalid");
  });
});

describe("parseApprovalDeclined", () => {
  it("reads a 403 approval_declined and nothing else", () => {
    expect(parseApprovalDeclined(403, { error: "approval_declined", operation_id: "exc_1", revision: "r1", reason: "No", alternative: { a: 1 }, x: 1 }))
      .toEqual({ operationId: "exc_1", revision: "r1", reason: "No", alternative: { a: 1 } });
    expect(parseApprovalDeclined(403, { error: "approval_declined", operation_id: "exc_1", revision: "r1" }))
      .toEqual({ operationId: "exc_1", revision: "r1", reason: null, alternative: null });
    expect(parseApprovalDeclined(400, { error: "approval_declined", operation_id: "exc_1", revision: "r1" })).toBeNull();
    expect(parseApprovalDeclined(403, { error: "approval_declined", operation_id: "exc_1" })).toBeNull();
    expect(parseApprovalDeclined(403, { error: "approval_required", operation_id: "exc_1", revision: "r1" })).toBeNull();
  });
});
