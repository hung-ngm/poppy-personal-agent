import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { poppySessions } from "../../server/db/schema/poppy";
import { newLocalId } from "../../server/utils/poppy/ids";
import { endSession, ensureSession } from "../../server/utils/poppy/sessions";
import type { SessionScope } from "../../server/utils/poppy/sessions";
import { createMockCompany, expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { resolveNoAgent, testDeps } from "./helpers/deps";
import { insertUser, markAdded } from "./helpers/fixtures";

let mock: MockCompany;

afterEach(() => expectNoViolations(mock));

async function setup() {
  mock = createMockCompany({ resolveAgent: resolveNoAgent });
  const deps = await testDeps(mock);
  const userId = await insertUser(deps.db, "alice");
  const added = await markAdded(deps, userId, "mock.test");
  const scope: SessionScope = { userId, addedCompanyId: added.id, eveSessionId: "eve_1", accountId: null };
  const sessions = () => deps.db.select().from(poppySessions).orderBy(poppySessions.startedAt);
  return { deps, scope, sessions };
}

describe("ensureSession", () => {
  it("gives two concurrent calls for one scope one Session", async () => {
    const { deps, scope, sessions } = await setup();
    const [one, two] = await Promise.all([ensureSession(deps, scope, "1.0"), ensureSession(deps, scope, "1.0")]);
    expect(one.id).toBe(two.id);
    expect(await sessions()).toHaveLength(1);
    expect(one).toMatchObject({ ...scope, poppyVersion: "1.0", poppyExtensions: "\"operations\";v=\"3\", \"links\";v=\"1\", \"disclosures\";v=\"1\"", endedAt: null });
    expect(one.sid).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("keeps the live Session for its scope and starts another for another Eve session", async () => {
    const { deps, scope } = await setup();
    const first = await ensureSession(deps, scope, "1.0");
    expect((await ensureSession(deps, scope, "1.0")).id).toBe(first.id);
    const other = await ensureSession(deps, { ...scope, eveSessionId: "eve_2" }, "1.0");
    expect(other.id).not.toBe(first.id);
    expect(other.sid).not.toBe(first.sid);
  });

  it("starts a new Session with a new sid after the live one ends", async () => {
    const { deps, scope, sessions } = await setup();
    const first = await ensureSession(deps, scope, "1.0");
    await endSession(deps, first.id, "session_ended");
    await endSession(deps, first.id, "identity_changed");
    const next = await ensureSession(deps, scope, "1.0");
    expect(next.sid).not.toBe(first.sid);
    expect((await sessions()).map((row) => [row.id, row.endReason])).toEqual([[first.id, "session_ended"], [next.id, null]]);
  });

  it("ends a live Session whose Poppy-Extensions value differs and starts one with the current value", async () => {
    const { deps, scope, sessions } = await setup();
    const staleId = newLocalId("pss");
    await deps.db.insert(poppySessions).values({
      id: staleId, ...scope, sid: "sid_stale_0123456789ab", poppyVersion: "1.0", poppyExtensions: "",
    });
    const current = await ensureSession(deps, scope, "1.0");
    expect(current.id).not.toBe(staleId);
    expect(current.poppyExtensions).toBe("\"operations\";v=\"3\", \"links\";v=\"1\", \"disclosures\";v=\"1\"");
    const [stale] = await deps.db.select().from(poppySessions).where(eq(poppySessions.id, staleId));
    expect(stale).toMatchObject({ endReason: "extensions_changed" });
    expect(stale!.endedAt).toBeInstanceOf(Date);
    expect(await sessions()).toHaveLength(2);
  });
});
