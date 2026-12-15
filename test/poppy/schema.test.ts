import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { user } from "../../server/db/schema/auth";
import {
  poppyAddedCompanies, poppyCompanies, poppyConversations, poppyKeys, poppySessions, poppyWireLog,
} from "../../server/db/schema/poppy";
import type { PoppyDb } from "../../server/utils/poppy/deps";
import { createTestDb } from "./helpers/db";
import { insertUser } from "./helpers/fixtures";

const PUBLIC_JWK = { kty: "EC", crv: "P-256", x: "x", y: "y" } as const;

let db: PoppyDb;

beforeEach(async () => {
  db = await createTestDb();
});

function constraintOf(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    if ("constraint" in current && typeof current.constraint === "string") return current.constraint;
    current = current.cause;
  }
  return undefined;
}

async function expectConstraint(write: Promise<unknown>, constraint: string) {
  const error = await write.then(() => undefined, (caught: unknown) => caught);
  expect(error, `expected ${constraint} to reject the write`).toBeInstanceOf(Error);
  expect(constraintOf(error)).toBe(constraint);
}

async function insertCompany(id = "pco_1", identifier = "https://mock.test") {
  await db.insert(poppyCompanies).values({
    id,
    identifier,
    domain: "mock.test",
    name: "Mock",
    document: {},
    fetchedAt: new Date(),
    expiresAt: new Date(),
  });
  return id;
}

async function insertAdded(userId: string, id = "pac_1", companyUserId = "usr_1") {
  await db.insert(poppyAddedCompanies).values({
    id,
    userId,
    requestedDomain: "mock.test",
    companyId: "pco_1",
    status: "added",
    companyUserId,
  });
  return id;
}

function keyRow(userId: string, id: string, thumbprint: string) {
  return {
    id,
    userId,
    addedCompanyId: "pac_1",
    companyUserId: "usr_1",
    kind: "delegated" as const,
    sealedPrivateJwk: "sealed",
    publicJwk: PUBLIC_JWK,
    thumbprint,
  };
}

function sessionRow(userId: string, id: string, sid: string) {
  return { id, userId, addedCompanyId: "pac_1", eveSessionId: "eve_1", sid, poppyVersion: "1.0" };
}

describe("Poppy tables", () => {
  it("applies the migrations and creates the six P3 tables empty", async () => {
    for (const table of [poppyCompanies, poppyAddedCompanies, poppyKeys, poppySessions, poppyConversations, poppyWireLog]) {
      expect(await db.select().from(table)).toEqual([]);
    }
  });

  it("removes every Poppy row of an app user when the user row is deleted", async () => {
    const alice = await insertUser(db, "alice");
    const bob = await insertUser(db, "bob");
    await insertCompany();
    await insertAdded(alice);
    await insertAdded(bob, "pac_2", "usr_2");
    await db.insert(poppyKeys).values(keyRow(alice, "pky_1", "thumb_1"));
    await db.insert(poppySessions).values(sessionRow(alice, "pss_1", "sid_1"));
    await db.insert(poppyConversations).values({
      id: "pcv_1",
      userId: alice,
      addedCompanyId: "pac_1",
      startRequestId: "msg_1",
      endpoint: "https://api.mock.test/poppy/conversations",
      protocolVersion: "1.0",
      startedInEveSessionId: "eve_1",
    });
    const wireRow = {
      company: "mock.test",
      step: "poppy_json",
      method: "GET",
      origin: "https://mock.test",
      path: "/.well-known/poppy.json",
      outcome: "answered" as const,
      attempt: 1,
      durationMs: 3,
    };
    await db.insert(poppyWireLog).values([
      { ...wireRow, userId: alice, sessionId: "pss_1" },
      { ...wireRow, userId: bob },
      { ...wireRow, userId: null },
    ]);

    await db.delete(user).where(eq(user.id, alice));

    for (const table of [poppyAddedCompanies, poppyKeys, poppySessions, poppyConversations, poppyWireLog]) {
      expect(await db.select().from(table).where(eq(table.userId, alice))).toEqual([]);
    }
    expect(await db.select().from(poppyAddedCompanies)).toHaveLength(1);
    expect(await db.select().from(poppyWireLog)).toHaveLength(2);
    expect(await db.select().from(poppyCompanies)).toHaveLength(1);
  });

  it("rejects an added row without a Company User ID", async () => {
    const alice = await insertUser(db, "alice");
    await insertCompany();
    await expectConstraint(
      db.insert(poppyAddedCompanies).values({
        id: "pac_1", userId: alice, requestedDomain: "mock.test", companyId: "pco_1", status: "added",
      }),
      "poppy_added_companies_id_only_when_added",
    );
  });

  it("rejects a proposed row with a Company User ID", async () => {
    const alice = await insertUser(db, "alice");
    await expectConstraint(
      db.insert(poppyAddedCompanies).values({
        id: "pac_1", userId: alice, requestedDomain: "mock.test", status: "proposed", companyUserId: "usr_1",
      }),
      "poppy_added_companies_id_only_when_added",
    );
  });

  it("rejects an added row without a Company row", async () => {
    const alice = await insertUser(db, "alice");
    await expectConstraint(
      db.insert(poppyAddedCompanies).values({
        id: "pac_1", userId: alice, requestedDomain: "mock.test", status: "added", companyUserId: "usr_1",
      }),
      "poppy_added_companies_company_when_added",
    );
  });

  it("rejects a second row for one app user and requested domain", async () => {
    const alice = await insertUser(db, "alice");
    const proposed = { userId: alice, requestedDomain: "mock.test", status: "proposed" as const };
    await db.insert(poppyAddedCompanies).values({ id: "pac_1", ...proposed });
    await expectConstraint(
      db.insert(poppyAddedCompanies).values({ id: "pac_2", ...proposed }),
      "poppy_added_companies_user_domain_idx",
    );
  });

  it("rejects a second live Session for one scope and allows one after the first ends", async () => {
    const alice = await insertUser(db, "alice");
    await insertCompany();
    await insertAdded(alice);
    await db.insert(poppySessions).values(sessionRow(alice, "pss_1", "sid_1"));
    await expectConstraint(
      db.insert(poppySessions).values(sessionRow(alice, "pss_2", "sid_2")),
      "poppy_sessions_live_idx",
    );
    await db.update(poppySessions).set({ endedAt: new Date(), endReason: "session_ended" }).where(eq(poppySessions.id, "pss_1"));
    await db.insert(poppySessions).values(sessionRow(alice, "pss_2", "sid_2"));
    expect(await db.select().from(poppySessions)).toHaveLength(2);
  });

  it("rejects a second delegated key for one Company User ID", async () => {
    const alice = await insertUser(db, "alice");
    await insertCompany();
    await insertAdded(alice);
    await db.insert(poppyKeys).values(keyRow(alice, "pky_1", "thumb_1"));
    await expectConstraint(
      db.insert(poppyKeys).values(keyRow(alice, "pky_2", "thumb_2")),
      "poppy_keys_company_user_delegated_idx",
    );
  });
});
