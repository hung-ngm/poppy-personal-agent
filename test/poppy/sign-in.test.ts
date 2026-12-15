import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { user } from "../../server/db/schema/auth";
import {
  poppyAccounts, poppyAddedCompanies, poppyCompanies, poppyKeys, poppySessions, poppySignIns,
} from "../../server/db/schema/poppy";
import type { PoppyDb } from "../../server/utils/poppy/deps";
import { createTestDb } from "./helpers/db";
import { insertUser } from "./helpers/fixtures";

const PUBLIC_JWK = { kty: "EC", crv: "P-256", x: "x", y: "y" } as const;

async function seedSignedIn(db: PoppyDb, userId: string, suffix: string) {
  await db.insert(poppyCompanies).values({
    id: `pco_${suffix}`,
    identifier: `https://${suffix}.test`,
    domain: `${suffix}.test`,
    name: suffix,
    document: {},
    fetchedAt: new Date(),
    expiresAt: new Date(),
  }).onConflictDoNothing();
  await db.insert(poppyAddedCompanies).values({
    id: `pac_${userId}_${suffix}`,
    userId,
    requestedDomain: `${suffix}.test`,
    companyId: `pco_${suffix}`,
    status: "added",
    companyUserId: `usr_${userId}_${suffix}`,
  });
  await db.insert(poppyKeys).values({
    id: `pky_${userId}_${suffix}`,
    userId,
    addedCompanyId: `pac_${userId}_${suffix}`,
    companyUserId: `usr_${userId}_${suffix}`,
    kind: "dpop",
    sealedPrivateJwk: "sealed",
    publicJwk: PUBLIC_JWK,
    thumbprint: `jkt_${userId}_${suffix}`,
  });
  await db.insert(poppyAccounts).values({
    id: `pau_${userId}_${suffix}`,
    userId,
    addedCompanyId: `pac_${userId}_${suffix}`,
    issuer: `https://${suffix}.test`,
    status: "signed_in",
    scopes: "orders:read",
    dpopKeyId: `pky_${userId}_${suffix}`,
    signedInAt: new Date(),
  });
  await db.insert(poppySignIns).values({
    id: `psi_${userId}_${suffix}`,
    userId,
    addedCompanyId: `pac_${userId}_${suffix}`,
    accountId: `pau_${userId}_${suffix}`,
    issuer: `https://${suffix}.test`,
    scopes: "orders:read",
    expiresAt: new Date(),
  });
}

describe("the sign-in tables", () => {
  it("remove an app user's sign-in attempts, accounts and DPoP keys with the user", async () => {
    const db = await createTestDb();
    const alice = await insertUser(db, "alice");
    const bob = await insertUser(db, "bob");
    await seedSignedIn(db, alice, "one");
    await seedSignedIn(db, bob, "one");

    await db.delete(user).where(eq(user.id, alice));

    const owners = async (table: typeof poppySignIns | typeof poppyAccounts | typeof poppyKeys) =>
      (await db.select({ userId: table.userId }).from(table)).map((row) => row.userId);
    expect(await owners(poppySignIns)).toEqual([bob]);
    expect(await owners(poppyAccounts)).toEqual([bob]);
    expect(await owners(poppyKeys)).toEqual([bob]);
  });

  it("keep one live Session per account in an Eve session, and one signed out", async () => {
    const db = await createTestDb();
    const alice = await insertUser(db, "alice");
    await seedSignedIn(db, alice, "one");
    const base = { userId: alice, addedCompanyId: `pac_${alice}_one`, eveSessionId: "eve_1", poppyVersion: "1.0" };
    await db.insert(poppySessions).values({ ...base, id: "pss_a", sid: "a", accountId: null });
    await db.insert(poppySessions).values({ ...base, id: "pss_b", sid: "b", accountId: `pau_${alice}_one` });
    const second = db.insert(poppySessions).values({ ...base, id: "pss_c", sid: "c", accountId: null });
    await expect(second).rejects.toThrow();
    const third = db.insert(poppySessions).values({ ...base, id: "pss_d", sid: "d", accountId: `pau_${alice}_one` });
    await expect(third).rejects.toThrow();
  });
});
