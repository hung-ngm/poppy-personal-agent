import { desc, getTableColumns } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { poppyWireLog } from "../../server/db/schema/poppy";
import { companyRequest } from "../../server/utils/poppy/engine";
import type { SafeFetch } from "../../server/utils/poppy/fetch";
import { WIRE_LOG_KEPT_ROWS, writeWireRow } from "../../server/utils/poppy/wire-log";
import type { WireRow } from "../../server/utils/poppy/wire-log";
import { baseDeps } from "./helpers/deps";
import { insertUser } from "./helpers/fixtures";

function row(index: number, userId: string | null, company: string): WireRow {
  return {
    userId,
    company,
    step: "poppy_json",
    method: "GET",
    origin: `https://${company}`,
    path: "/.well-known/poppy.json",
    status: 200,
    outcome: "answered",
    attempt: 1,
    durationMs: index,
  };
}

describe("writeWireRow", () => {
  it("keeps exactly the newest 500 rows of the whole deployment", async () => {
    const deps = await baseDeps();
    const owners = [await insertUser(deps.db, "alice"), await insertUser(deps.db, "bob"), null];
    const companies = ["mock.test", "other.test"];
    for (let index = 0; index < 520; index++) {
      await writeWireRow(deps, row(index, owners[index % owners.length]!, companies[index % companies.length]!));
    }
    const kept = await deps.db.select().from(poppyWireLog).orderBy(desc(poppyWireLog.id));
    expect(kept).toHaveLength(WIRE_LOG_KEPT_ROWS);
    expect(kept.map((entry) => entry.durationMs)).toEqual(Array.from({ length: 500 }, (_, offset) => 519 - offset));
    expect(new Set(kept.map((entry) => entry.userId))).toEqual(new Set(["alice", "bob", null]));
    expect(new Set(kept.map((entry) => entry.company))).toEqual(new Set(companies));
  }, 30_000);

  it("deletes nothing below the cap", async () => {
    const deps = await baseDeps();
    for (let index = 0; index < 3; index++) await writeWireRow(deps, row(index, null, "mock.test"));
    expect(await deps.db.select().from(poppyWireLog)).toHaveLength(3);
  });

  it("has no column for a header, a body, a query, an id the Company sees, or message text", () => {
    expect(Object.keys(getTableColumns(poppyWireLog)).sort()).toEqual([
      "at", "attempt", "company", "durationMs", "errorCode", "id", "method", "origin", "outcome", "path", "sessionId",
      "status", "step", "userId",
    ]);
  });

  it("holds no request id, cursor, Company conversation id, query string, or message text after engine requests", async () => {
    const secrets = ["msg_REQUESTID0123456789ab", "cursor_SECRET_7", "conv_COMPANY_SECRET", "token=QUERY_SECRET", "Hello there, my message text"];
    const answers: Awaited<ReturnType<SafeFetch>>[] = [
      { type: "maybe_sent", reason: "reset" },
      { type: "answered", status: 409, headers: new Headers(), body: "{\"error\":\"request_id_conflict\",\"detail\":\"Hello there\"}" },
      { type: "answered", status: 200, headers: new Headers(), body: "{}" },
    ];
    const deps = await baseDeps({ fetch: async () => answers.shift()! });
    const alice = await insertUser(deps.db, "alice");
    await companyRequest(deps, {
      step: "conversation_message",
      method: "POST",
      url: {
        base: "https://api.mock.test/poppy/conversations?token=QUERY_SECRET",
        path: "/{conversation}/messages",
        params: { conversation: "conv_COMPANY_SECRET" },
        query: { wait: "20" },
      },
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "msg_REQUESTID0123456789ab", message: { author: { type: "agent" }, text: "Hello there, my message text" } }),
      resend: "safe",
      company: "mock.test",
      userId: alice,
    });
    await companyRequest(deps, {
      step: "conversation_events",
      method: "GET",
      url: { base: "https://api.mock.test/poppy/conversations", path: "/{conversation}/events", params: { conversation: "conv_COMPANY_SECRET" }, query: { cursor: "cursor_SECRET_7" } },
      resend: "safe",
      company: "mock.test",
      userId: alice,
    });
    const rows = await deps.db.select().from(poppyWireLog);
    expect(rows.map((entry) => entry.errorCode)).toEqual(["reset", "request_id_conflict", null]);
    const haystack = JSON.stringify(rows);
    for (const secret of [...secrets, "QUERY_SECRET", "?"]) expect(haystack).not.toContain(secret);
  });
});
