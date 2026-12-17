import { createHmac } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { poppyOperations, poppyWaits } from "../../server/db/schema/poppy";
import type { ApprovalHeader, ApprovalReference, CompanyIdString } from "../../server/utils/poppy/approval-header";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import { PoppySecretError } from "../../server/utils/poppy/errors";
import { deriveSubkey } from "../../server/utils/poppy/kek";
import type { OperationChallenge } from "../../server/utils/poppy/operation-challenge";
import { ATTEMPT_TIMEOUT_MS, LEASE_MARGIN_MS } from "../../server/utils/poppy/operation-send";
import { OperationConflictError } from "../../server/utils/poppy/operation-states";
import {
  applyOperationEvent, DIGEST_SUBKEY_INFO, EXPIRY_MARGIN_MS, findHold, headOf, listOperations, openOutcomeBody,
  openStoredRequest, openSummary, openTerms, readOperationForUser, recordOperationChallenge, requestDigest, resendHeaders,
  sweepOperations,
} from "../../server/utils/poppy/operations";
import type { OperationRow, RecordChallengeInput, StoredRequest } from "../../server/utils/poppy/operations";
import { fakeClock } from "./helpers/clock";
import type { FakeClock } from "./helpers/clock";
import { baseDeps } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { asLoginSessionUser, insertUser, proposeCompany } from "./helpers/fixtures";

let env: Awaited<ReturnType<typeof withPoppyEnv>>;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());

const URL_TEXT = "https://api.mock.test/shop/orders/ord_1/exchanges";

function storedRequest(body = "{\"item_id\":\"itm_ok\",\"replacement_sku\":\"stormline-insulated-m\"}"): StoredRequest {
  return {
    method: "POST",
    url: URL_TEXT,
    headers: [["accept", "application/json"], ["content-type", "application/json"]],
    body: new Uint8Array(Buffer.from(body)),
    companyUrl: { base: "https://api.mock.test/shop", path: "/orders/{order_id}/exchanges", params: { order_id: "ord_1" }, query: {} },
    apiOperation: { serverUrl: "https://api.mock.test/shop", pathTemplate: "/orders/{order_id}/exchanges" },
  };
}

type Kit = {
  deps: PoppyDeps;
  clock: FakeClock;
  input(overrides?: Partial<OperationChallenge>, request?: StoredRequest): RecordChallengeInput;
  record(overrides?: Partial<OperationChallenge>, request?: StoredRequest): Promise<OperationRow>;
  approval(row: OperationRow): ApprovalHeader;
};

async function kit(): Promise<Kit> {
  const clock = fakeClock();
  const deps = await baseDeps({ now: clock.now, sleep: clock.sleep });
  await insertUser(deps.db, "alice");
  const added = await proposeCompany(deps.db, "alice", "mock.test");
  const input: Kit["input"] = (overrides = {}, request = storedRequest()) => ({
    userId: "alice",
    addedCompanyId: added.id,
    accountId: null,
    sessionId: "pss_session",
    request,
    challenge: {
      operationId: "exc_1" as CompanyIdString,
      revision: "r1" as CompanyIdString,
      summary: "Exchange item itm_ok for $70.00 more.",
      terms: { order_id: "ord_1", price_difference: { amount: "70.00", currency: "USD" } },
      expiresAt: new Date(clock.now() + 15 * 60_000),
      ...overrides,
    },
  });
  return {
    deps,
    clock,
    input,
    async record(overrides, request) {
      const result = await recordOperationChallenge(deps, input(overrides, request));
      if (result.kind !== "awaiting") throw new Error(`expected awaiting, got ${result.kind}`);
      return result.row;
    },
    approval(row) {
      return {
        operationId: row.operationId as CompanyIdString,
        revision: row.revision as CompanyIdString,
        approver: "user",
        approvedAt: Math.floor(clock.now() / 1_000),
        inputType: "tap",
        reference: `apr_${row.id}` as ApprovalReference,
      };
    },
  };
}

const approve = (k: Kit, row: OperationRow) =>
  applyOperationEvent(k.deps, row.id, { kind: "user_approved", userId: asLoginSessionUser("alice"), approval: k.approval(row), idempotencyKey: `key_${row.id}` });

describe("sealing and the digest", () => {
  it("stores the request, terms and summary sealed and opens them back", async () => {
    const k = await kit();
    const row = await k.record();
    expect(row).toMatchObject({ state: "awaiting_approval", requestMethod: "POST", sessionId: "pss_session" });
    expect(row.requestBodySealed).not.toContain("itm_ok");
    expect(row.termsSealed).not.toContain("70.00");
    expect(openStoredRequest(row)).toEqual(storedRequest());
    expect(openTerms(row)).toEqual({ order_id: "ord_1", price_difference: { amount: "70.00", currency: "USD" } });
    expect(openSummary(row)).toBe("Exchange item itm_ok for $70.00 more.");
  });

  it("refuses to open a ciphertext moved to another row or column", async () => {
    const k = await kit();
    const one = await k.record();
    const two = await k.record({ operationId: "exc_2" as CompanyIdString });
    expect(() => openTerms({ ...two, termsSealed: one.termsSealed })).toThrow(PoppySecretError);
    expect(() => openStoredRequest({ ...one, requestBodySealed: one.requestHeadersSealed })).toThrow(PoppySecretError);
  });

  it("digests method, URL and body with the derived key and ignores headers", async () => {
    await kit();
    const request = storedRequest();
    const length = (part: Buffer) => {
      const prefix = Buffer.alloc(8);
      prefix.writeBigUInt64BE(BigInt(part.length));
      return Buffer.concat([prefix, part]);
    };
    const expected = createHmac("sha256", deriveSubkey(DIGEST_SUBKEY_INFO))
      .update(Buffer.concat([length(Buffer.from("POST")), length(Buffer.from(URL_TEXT)), length(Buffer.from(request.body!))]))
      .digest("base64url");
    expect(requestDigest(request)).toBe(expected);
    expect(requestDigest({ ...request, headers: [["accept-language", "fr"]] } as StoredRequest)).toBe(expected);
    expect(requestDigest(storedRequest("{\"item_id\":\"itm_ok\"}"))).not.toBe(expected);
    expect(requestDigest({ ...request, method: "PUT" })).not.toBe(expected);
  });

  it("keeps only the resend subset of headers", () => {
    expect(resendHeaders({
      Accept: "application/json",
      "Content-Type": "application/json",
      "Idempotency-Key": "k",
      "Poppy-Approval": "x",
      Authorization: "DPoP t",
      "X-Order-Note": "gift",
      "X-Other": "dropped",
      Cookie: "c",
    }, ["X-Order-Note", "Authorization"])).toEqual([
      ["accept", "application/json"],
      ["content-type", "application/json"],
      ["x-order-note", "gift"],
    ]);
  });
});

describe("applyOperationEvent", () => {
  it("writes the approval columns and the settled outcome", async () => {
    const k = await kit();
    const row = await k.record();
    const approved = await approve(k, row);
    expect(approved).toMatchObject({ state: "approved", lastEvent: "user_approved", approver: "user", inputType: "tap", reference: `apr_${row.id}` });
    const performed = await applyOperationEvent(k.deps, row.id, { kind: "company_performed", outcome: { status: 201, body: new Uint8Array(Buffer.from("{\"ok\":true}")) } });
    expect(performed).toMatchObject({ state: "performed", outcomeStatus: 201, lastEvent: "company_performed" });
    expect(performed.settledAt).toBeInstanceOf(Date);
    expect(Buffer.from(openOutcomeBody(performed)!).toString()).toBe("{\"ok\":true}");
  });

  it("throws OperationConflictError with the current state when the row is not in the event's from state", async () => {
    const k = await kit();
    const row = await k.record();
    await applyOperationEvent(k.deps, row.id, { kind: "user_declined", userId: asLoginSessionUser("alice") });
    await expect(approve(k, row)).rejects.toEqual(new OperationConflictError("declined"));
    await expect(approve(k, row)).rejects.toMatchObject({ current: "declined" });
  });

  it("refuses a user event for another User", async () => {
    const k = await kit();
    await insertUser(k.deps.db, "mallory");
    const row = await k.record();
    await expect(applyOperationEvent(k.deps, row.id, { kind: "user_declined", userId: asLoginSessionUser("mallory") }))
      .rejects.toBeInstanceOf(OperationConflictError);
  });

  it("lets exactly one of two parallel approvals win", async () => {
    const k = await kit();
    const row = await k.record();
    const results = await Promise.allSettled([approve(k, row), approve(k, row)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const [rejected] = results.filter((result) => result.status === "rejected");
    expect((rejected as PromiseRejectedResult).reason).toBeInstanceOf(OperationConflictError);
  });
});

describe("recordOperationChallenge", () => {
  it("returns the same row for the same revision and terms", async () => {
    const k = await kit();
    const row = await k.record();
    expect(await recordOperationChallenge(k.deps, k.input())).toEqual({ kind: "awaiting", row });
  });

  it("answers company_protocol_error for the same revision with other terms and creates nothing", async () => {
    const k = await kit();
    await k.record();
    expect(await recordOperationChallenge(k.deps, k.input({ terms: { order_id: "ord_2" } }))).toEqual({ kind: "invalid", code: "company_protocol_error" });
    expect(await k.deps.db.select().from(poppyOperations)).toHaveLength(1);
  });

  it("supersedes a waiting row on a new revision and moves its parked calls", async () => {
    const k = await kit();
    const old = await k.record();
    await k.deps.db.insert(poppyWaits).values({
      id: "pwt_wait", userId: "alice", act: "approval", rowId: old.id, eveSessionId: "eve_1", callId: "call_1",
      sealedCallbackUrl: "sealed", deadline: new Date(k.clock.now() + 60_000),
    });
    const next = await k.record({ revision: "r2" as CompanyIdString, terms: { price_difference: { amount: "75.00", currency: "USD" } } });
    expect(next.supersedesId).toBe(old.id);
    expect(await readOperationForUser(k.deps, "alice", old.id)).toMatchObject({ state: "expired", lastEvent: "superseded" });
    const [wait] = await k.deps.db.select().from(poppyWaits);
    expect(wait!.rowId).toBe(next.id);
    expect((await headOf(k.deps, old)).id).toBe(next.id);
  });

  it("answers in_flight for an approved row and held for an unknown row", async () => {
    const k = await kit();
    const row = await k.record();
    await approve(k, row);
    expect(await recordOperationChallenge(k.deps, k.input({ revision: "r2" as CompanyIdString }))).toMatchObject({ kind: "in_flight", row: { id: row.id } });
    await applyOperationEvent(k.deps, row.id, { kind: "outcome_lost", reason: "no_response" });
    expect(await recordOperationChallenge(k.deps, k.input())).toMatchObject({ kind: "held", unknownRow: { id: row.id, unknownReason: "no_response" } });
  });

  it("inserts a new row once the earlier Operation is final", async () => {
    const k = await kit();
    const row = await k.record();
    await applyOperationEvent(k.deps, row.id, { kind: "user_declined", userId: asLoginSessionUser("alice") });
    const fresh = await k.record();
    expect(fresh.id).not.toBe(row.id);
    expect(fresh.supersedesId).toBeNull();
  });

  it("keeps one live row under two concurrent challenges", async () => {
    const k = await kit();
    const results = await Promise.all([recordOperationChallenge(k.deps, k.input()), recordOperationChallenge(k.deps, k.input())]);
    expect(results.map((result) => result.kind)).toEqual(["awaiting", "awaiting"]);
    expect(await k.deps.db.select().from(poppyOperations)).toHaveLength(1);
  });
});

describe("findHold", () => {
  it("finds a live row for the same request digest, the unknown one first", async () => {
    const k = await kit();
    const digest = requestDigest(storedRequest());
    const hold = { userId: "alice", addedCompanyId: k.input().addedCompanyId, accountId: null, digest };
    expect(await findHold(k.deps, hold)).toBeNull();
    const waiting = await k.record();
    expect((await findHold(k.deps, hold))!.id).toBe(waiting.id);
    expect(await findHold(k.deps, { ...hold, accountId: "pau_other" })).toBeNull();
    expect(await findHold(k.deps, { ...hold, digest: requestDigest(storedRequest("{}")) })).toBeNull();
    await approve(k, waiting);
    await applyOperationEvent(k.deps, waiting.id, { kind: "outcome_lost", reason: "no_response" });
    const other = await k.record({ operationId: "exc_2" as CompanyIdString });
    expect((await findHold(k.deps, hold))!.id).toBe(waiting.id);
    await applyOperationEvent(k.deps, waiting.id, { kind: "lookup_performed" });
    expect((await findHold(k.deps, hold))!.id).toBe(other.id);
  });
});

describe("sweepOperations", () => {
  it("lapses a waiting row once expires_at minus the margin passes", async () => {
    const k = await kit();
    const row = await k.record({ expiresAt: new Date(k.clock.now() + 60_000) });
    k.clock.advance(60_000 - EXPIRY_MARGIN_MS - 1);
    await sweepOperations(k.deps, "alice");
    expect((await readOperationForUser(k.deps, "alice", row.id))!.state).toBe("awaiting_approval");
    k.clock.advance(1);
    await sweepOperations(k.deps, "alice");
    expect(await readOperationForUser(k.deps, "alice", row.id)).toMatchObject({ state: "expired", lastEvent: "lapsed" });
  });

  it("recovers an approval interrupted before its first attempt as unknown once one attempt's lease passes", async () => {
    const k = await kit();
    const row = await k.record();
    await approve(k, row);
    k.clock.advance(ATTEMPT_TIMEOUT_MS + LEASE_MARGIN_MS - 1);
    await sweepOperations(k.deps, "alice");
    expect((await readOperationForUser(k.deps, "alice", row.id))!.state).toBe("approved");
    k.clock.advance(1);
    await sweepOperations(k.deps, "alice");
    expect(await readOperationForUser(k.deps, "alice", row.id)).toMatchObject({ state: "unknown", unknownReason: "stale_lease" });
  });

  it("moves an approved row with a stale lease to unknown", async () => {
    const k = await kit();
    const row = await k.record();
    await approve(k, row);
    await sweepOperations(k.deps, "alice");
    expect((await readOperationForUser(k.deps, "alice", row.id))!.state).toBe("approved");
    await k.deps.db.update(poppyOperations).set({ leaseUntil: new Date(k.clock.now() + 1_000) }).where(eq(poppyOperations.id, row.id));
    await sweepOperations(k.deps, "alice");
    expect((await readOperationForUser(k.deps, "alice", row.id))!.state).toBe("approved");
    k.clock.advance(1_000);
    await sweepOperations(k.deps, "alice");
    expect(await readOperationForUser(k.deps, "alice", row.id)).toMatchObject({ state: "unknown", unknownReason: "stale_lease" });
  });
});

describe("readers", () => {
  it("reads only the owner's rows and lists newest first", async () => {
    const k = await kit();
    await insertUser(k.deps.db, "bob");
    const first = await k.record();
    const second = await k.record({ operationId: "exc_2" as CompanyIdString });
    await k.deps.db.execute(sql`update poppy_operations set updated_at = now() - interval '1 minute' where id = ${first.id}`);
    expect(await readOperationForUser(k.deps, "bob", first.id)).toBeNull();
    expect((await listOperations(k.deps, "alice")).map((row) => row.id)).toEqual([second.id, first.id]);
    expect(await listOperations(k.deps, "bob")).toEqual([]);
    expect((await listOperations(k.deps, "alice", { limit: 1 })).map((row) => row.id)).toEqual([second.id]);
  });
});
