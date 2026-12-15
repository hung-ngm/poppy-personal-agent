import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { OPERATION_EVENTS } from "../../server/utils/poppy/operation-states";
import type { PoppyDb } from "../../server/utils/poppy/deps";
import { OPERATION_STATES } from "../../shared/types/poppy";
import type { OperationState } from "../../shared/types/poppy";
import { createTestDb } from "./helpers/db";
import { insertUser, proposeCompany } from "./helpers/fixtures";

let db: PoppyDb;
let addedCompanyId: string;
let counter = 0;

beforeEach(async () => {
  db = await createTestDb();
  await insertUser(db, "alice");
  addedCompanyId = (await proposeCompany(db, "alice", "mock.test")).id;
});

const PATHS: Record<OperationState, OperationState[]> = {
  awaiting_approval: [],
  approved: ["approved"],
  performed: ["approved", "performed"],
  declined: ["declined"],
  expired: ["expired"],
  unknown: ["approved", "unknown"],
};

async function insertRow(operationId?: string): Promise<string> {
  const id = `opr_${++counter}`;
  operationId ??= `op_${counter}`;
  await db.execute(sql`
    insert into poppy_operations (id, user_id, added_company_id, operation_id, revision, expires_at, terms_sealed,
      request_method, request_url_sealed, request_headers_sealed, request_body_sealed, request_digest)
    values (${id}, 'alice', ${addedCompanyId}, ${operationId}, 'r1', now() + interval '15 minutes', 'terms',
      'POST', 'url', 'headers', 'body', 'digest')`);
  return id;
}

async function moveTo(id: string, state: OperationState): Promise<void> {
  if (state === "approved") {
    await db.execute(sql`
      update poppy_operations set state = 'approved', approver = 'user', approved_at = now(), input_type = 'tap',
        reference = ${`apr_${id}`}, idempotency_key = ${`key_${id}`} where id = ${id}`);
    return;
  }
  await db.execute(sql`update poppy_operations set state = ${state} where id = ${id}`);
}

async function rowIn(state: OperationState): Promise<string> {
  const id = await insertRow();
  for (const step of PATHS[state]) await moveTo(id, step);
  return id;
}

async function succeeds(run: () => Promise<unknown>): Promise<boolean> {
  try {
    await run();
    return true;
  }
  catch {
    return false;
  }
}

const EDGES = new Set(Object.values(OPERATION_EVENTS).map(({ from, to }) => `${from}->${to}`));
const PAIRS = OPERATION_STATES.flatMap((from) => OPERATION_STATES.map((to) => ({ from, to })));

describe("the poppy_operations guard", () => {
  it("covers all 36 state pairs", () => {
    expect(PAIRS).toHaveLength(36);
  });

  it.each(PAIRS.filter(({ from, to }) => from !== to))("lets $from become $to only along an edge of the table", async ({ from, to }) => {
    const id = await rowIn(from);
    expect(await succeeds(() => moveTo(id, to))).toBe(EDGES.has(`${from}->${to}`));
  });

  it.each(OPERATION_STATES.map((state) => ({ state })))("treats $state to $state as no change of state", async ({ state }) => {
    const id = await rowIn(state);
    expect(await succeeds(() => db.execute(sql`update poppy_operations set state = ${state}, attempts = attempts + 1 where id = ${id}`))).toBe(true);
  });

  it.each(["request_body_sealed", "terms_sealed", "request_url_sealed", "request_digest", "revision", "expires_at", "account_id"])(
    "refuses a raw update of %s",
    async (column) => {
      const id = await rowIn("approved");
      const value = column === "expires_at" ? sql`now()` : sql`'changed'`;
      expect(await succeeds(() => db.execute(sql`update poppy_operations set ${sql.identifier(column)} = ${value} where id = ${id}`))).toBe(false);
    },
  );

  it("refuses an insert in approved", async () => {
    expect(await succeeds(() => db.execute(sql`
      insert into poppy_operations (id, user_id, added_company_id, operation_id, revision, expires_at, terms_sealed,
        request_method, request_url_sealed, request_headers_sealed, request_digest, state, approver, approved_at, reference)
      values ('opr_approved', 'alice', ${addedCompanyId}, 'op_x', 'r1', now(), 't', 'POST', 'u', 'h', 'd',
        'approved', 'user', now(), 'apr_x')`))).toBe(false);
  });

  it("refuses an insert that carries an approval column", async () => {
    expect(await succeeds(() => db.execute(sql`
      insert into poppy_operations (id, user_id, added_company_id, operation_id, revision, expires_at, terms_sealed,
        request_method, request_url_sealed, request_headers_sealed, request_digest, idempotency_key)
      values ('opr_keyed', 'alice', ${addedCompanyId}, 'op_y', 'r1', now(), 't', 'POST', 'u', 'h', 'd', 'key')`))).toBe(false);
  });

  it("sets the approval columns once, in the move to approved", async () => {
    const id = await rowIn("approved");
    expect(await succeeds(() => db.execute(sql`update poppy_operations set reference = 'apr_other' where id = ${id}`))).toBe(false);
    expect(await succeeds(() => db.execute(sql`update poppy_operations set idempotency_key = 'other' where id = ${id}`))).toBe(false);
    const waiting = await rowIn("awaiting_approval");
    expect(await succeeds(() => db.execute(sql`update poppy_operations set idempotency_key = 'early' where id = ${waiting}`))).toBe(false);
    const declined = await rowIn("declined");
    expect(await succeeds(() => db.execute(sql`update poppy_operations set reference = 'apr_late' where id = ${declined}`))).toBe(false);
  });

  it("lets the send bookkeeping change on an approved row", async () => {
    const id = await rowIn("approved");
    expect(await succeeds(() => db.execute(sql`
      update poppy_operations set attempts = attempts + 1, last_attempt_at = now(), lease_until = now() where id = ${id}`))).toBe(true);
  });

  it("refuses a second live row for the same operation_id, unknown included", async () => {
    await insertRow("op_live");
    expect(await succeeds(() => insertRow("op_live"))).toBe(false);
    const unknown = await insertRow("op_unknown");
    await moveTo(unknown, "approved");
    await moveTo(unknown, "unknown");
    expect(await succeeds(() => insertRow("op_unknown"))).toBe(false);
    const done = await insertRow("op_done");
    await moveTo(done, "expired");
    expect(await succeeds(() => insertRow("op_done"))).toBe(true);
  });

  it("refuses one reference on two rows", async () => {
    const one = await insertRow();
    const two = await insertRow();
    await db.execute(sql`update poppy_operations set state = 'approved', approver = 'user', approved_at = now(), reference = 'apr_same' where id = ${one}`);
    expect(await succeeds(() => db.execute(sql`
      update poppy_operations set state = 'approved', approver = 'user', approved_at = now(), reference = 'apr_same' where id = ${two}`))).toBe(false);
  });

  it("still lets Forget delete the rows", async () => {
    await rowIn("unknown");
    await db.execute(sql`delete from poppy_added_companies where id = ${addedCompanyId}`);
    const left = await db.execute(sql`select count(*)::int as count from poppy_operations`);
    expect((left as unknown as { rows: { count: number }[] }).rows[0]!.count).toBe(0);
  });
});
