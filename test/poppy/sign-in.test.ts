import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { user } from "../../server/db/schema/auth";
import {
  poppyAccounts, poppyAddedCompanies, poppyCompanies, poppyKeys, poppySessions, poppySignIns,
} from "../../server/db/schema/poppy";
import type { CompanyRow } from "../../server/db/schema/poppy";
import type { PoppyDb } from "../../server/utils/poppy/deps";
import { readSignInMetadata, unknownScopes } from "../../server/utils/poppy/sign-in";
import type { MockKnobs } from "./mock-company/knobs";
import { fakeClock } from "./helpers/clock";
import { createTestDb } from "./helpers/db";
import { companyWithAgent } from "./helpers/deps";
import { insertUser, markAdded } from "./helpers/fixtures";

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

async function mockCompanyRow(knobs: Partial<MockKnobs> = {}): Promise<CompanyRow> {
  const { deps } = await companyWithAgent({ knobs: { issuer: true, ...knobs }, clock: fakeClock() });
  const alice = await insertUser(deps.db, "alice");
  const added = await markAdded(deps, alice, "mock.test");
  const [company] = await deps.db.select().from(poppyCompanies).where(eq(poppyCompanies.id, added.companyId!));
  return company!;
}

function withIssuerMetadata(company: CompanyRow, patch: (metadata: Record<string, unknown>) => void): CompanyRow {
  const issuerMetadata = structuredClone(company.metadata!.issuerMetadata!);
  patch(issuerMetadata);
  return { ...company, metadata: { ...company.metadata!, issuerMetadata } };
}

describe("readSignInMetadata", () => {
  it("reads every field from the full Mock metadata", async () => {
    expect(readSignInMetadata(await mockCompanyRow())).toEqual({
      issuer: "https://auth.mock.test",
      authorizationEndpoint: "https://auth.mock.test/oauth/authorize",
      tokenEndpoint: "https://auth.mock.test/oauth/token",
      revocationEndpoint: "https://auth.mock.test/oauth/revoke",
      parEndpoint: "https://auth.mock.test/oauth/par",
      parRequired: false,
      dpop: true,
      scopesSupported: ["orders:read", "orders:write"],
    });
  });

  it("reads PAR as required and DPoP as off from those knobs", async () => {
    expect(readSignInMetadata(await mockCompanyRow({ par: "required", dpop: "off" }))).toMatchObject({ parRequired: true, dpop: false });
    expect(readSignInMetadata(await mockCompanyRow({ par: "off" }))).toMatchObject({ parEndpoint: null, parRequired: false });
  });

  it("refuses a Company without an issuer", async () => {
    expect(readSignInMetadata(await mockCompanyRow({ issuer: false }))).toEqual({ refused: "sign_in_unsupported" });
  });

  it("refuses a Company whose poppy.json sets auth.disabled", async () => {
    expect(readSignInMetadata(await mockCompanyRow({ authDisabled: true }))).toEqual({ refused: "sign_in_unsupported" });
  });

  it("refuses an issuer without the authorization_code grant", async () => {
    expect(readSignInMetadata(await mockCompanyRow({ authorizationCodeGrant: false }))).toEqual({ refused: "sign_in_unsupported" });
  });

  it.each([
    ["no refresh_token grant", (metadata: Record<string, unknown>) => { metadata.grant_types_supported = ["authorization_code"]; }],
    ["no authorization_endpoint", (metadata: Record<string, unknown>) => { delete metadata.authorization_endpoint; }],
    ["no token_endpoint", (metadata: Record<string, unknown>) => { delete metadata.token_endpoint; }],
    ["no revocation_endpoint", (metadata: Record<string, unknown>) => { delete metadata.revocation_endpoint; }],
    ["an http token_endpoint on another origin", (metadata: Record<string, unknown>) => { metadata.token_endpoint = "http://auth.mock.test/oauth/token"; }],
    ["PAR required without a PAR endpoint", (metadata: Record<string, unknown>) => {
      metadata.require_pushed_authorization_requests = true;
      delete metadata.pushed_authorization_request_endpoint;
    }],
  ])("refuses an issuer with %s", async (_name, patch) => {
    expect(readSignInMetadata(withIssuerMetadata(await mockCompanyRow(), patch))).toEqual({ refused: "sign_in_unsupported" });
  });

  it("reads Bearer only when DPoP lists no ES256, and no scope list when neither lists one", async () => {
    const company = await mockCompanyRow();
    const meta = readSignInMetadata(withIssuerMetadata(company, (metadata) => {
      metadata.dpop_signing_alg_values_supported = ["RS256"];
      delete metadata.scopes_supported;
    }));
    expect(meta).toMatchObject({ dpop: false, scopesSupported: ["orders:read", "orders:write"] });
    const bare = { ...company, metadata: { ...company.metadata!, protectedResourceMetadata: {} } };
    expect(readSignInMetadata(withIssuerMetadata(bare, (metadata) => { delete metadata.scopes_supported; }))).toMatchObject({ scopesSupported: null });
  });

  it("names a scope that neither list holds as unknown", async () => {
    const meta = readSignInMetadata(await mockCompanyRow());
    if ("refused" in meta) throw new Error("refused");
    expect(unknownScopes(meta, ["orders:read", "wallet:spend"])).toEqual(["wallet:spend"]);
  });

  it("accepts http endpoints on the loopback issuer's own origin", async () => {
    const company = await mockCompanyRow();
    const loopback = {
      ...company,
      metadata: { ...company.metadata!, issuer: "http://localhost:4010/issuer" },
    };
    const meta = readSignInMetadata(withIssuerMetadata(loopback, (metadata) => {
      metadata.issuer = "http://localhost:4010/issuer";
      metadata.authorization_endpoint = "http://localhost:4010/issuer/oauth/authorize";
      metadata.token_endpoint = "http://localhost:4010/issuer/oauth/token";
      metadata.revocation_endpoint = "http://localhost:4010/issuer/oauth/revoke";
      metadata.pushed_authorization_request_endpoint = "http://localhost:4010/issuer/oauth/par";
    }));
    expect(meta).toMatchObject({ tokenEndpoint: "http://localhost:4010/issuer/oauth/token" });
  });
});
