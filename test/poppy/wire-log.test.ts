import { desc, getTableColumns } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { poppyWireLog } from "../../server/db/schema/poppy";
import { findAddedCompany } from "../../server/utils/poppy/added-companies";
import { companyRequest } from "../../server/utils/poppy/engine";
import type { CompanyRequest } from "../../server/utils/poppy/engine";
import type { SafeFetch } from "../../server/utils/poppy/fetch";
import { WIRE_LOG_KEPT_ROWS, writeWireRow } from "../../server/utils/poppy/wire-log";
import type { WireRow } from "../../server/utils/poppy/wire-log";
import { expectNoViolations } from "./mock-company";
import { fakeClock } from "./helpers/clock";
import { baseDeps, companyWithAgent } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";
import { collectSecrets, expectNothingLeaked } from "./helpers/leaks";

let env: Awaited<ReturnType<typeof withPoppyEnv>>;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());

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

  it("holds no Session JWT, sid, jti, Company User ID, request id, cursor, conversation id, or message text after Session requests", async () => {
    const { mock, deps } = await companyWithAgent({ knobs: { sessionEnded: "once" }, clock: fakeClock() });
    const alice = await insertUser(deps.db, "alice");
    await markAdded(deps, alice, "mock.test");
    const found = (await findAddedCompany(deps, alice, "mock.test"))!;
    const base = {
      company: "mock.test",
      userId: alice,
      resend: "safe" as const,
      target: { scope: { userId: alice, addedCompanyId: found.added.id, eveSessionId: "eve_session_1", accountId: null }, company: found.company, companyUserId: found.added.companyUserId! },
    };
    const endpoint = "https://api.mock.test/poppy/conversations";
    const send = (request: Omit<CompanyRequest, keyof typeof base>) => companyRequest(deps, { ...base, ...request });
    const started = await send({
      step: "conversation_start",
      method: "POST",
      url: { base: endpoint },
      body: JSON.stringify({ id: "msg_STARTREQUEST0123456789", message: { author: { type: "agent" }, text: "A private question about my order" } }),
    });
    const conversation = started.type === "answered" ? JSON.parse(started.body).conversation_id as string : "";
    const read = await send({ step: "conversation_events", method: "GET", url: { base: endpoint, path: "/{conversation}/events", params: { conversation } } });
    const cursor = read.type === "answered" ? JSON.parse(read.body).cursor as string : "";
    await send({ step: "conversation_events", method: "GET", url: { base: endpoint, path: "/{conversation}/events", params: { conversation }, query: { cursor, wait: "0" } } });
    await send({ step: "conversation_close", method: "POST", url: { base: endpoint, path: "/{conversation}/close", params: { conversation } }, body: JSON.stringify({ id: "cls_CLOSEREQUEST0123456789" }) });
    expectNoViolations(mock);

    const secrets = await collectSecrets(deps, mock);
    const sessionRequests = mock.requests.filter((request) => request.headers["poppy-session"]);
    expect(sessionRequests).toHaveLength(5);
    expect(secrets).toEqual(expect.arrayContaining([
      sessionRequests[0]!.headers["poppy-session"],
      found.added.companyUserId,
      conversation,
      cursor,
      "msg_STARTREQUEST0123456789",
      "A private question about my order",
    ]));
    const rows = await deps.db.select().from(poppyWireLog);
    expect(rows.filter((entry) => entry.sessionId !== null)).toHaveLength(5);
    expectNothingLeaked(JSON.stringify(rows), secrets);
    expect(JSON.stringify(rows)).not.toContain("?");
  });
});
