import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { calculateJwkThumbprint, compactVerify, decodeJwt, decodeProtectedHeader, importJWK } from "jose";
import type { JWK } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { poppyCompanies, poppyKeys } from "../../server/db/schema/poppy";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import { createDpopKey, dpopProof, MAX_REMEMBERED_NONCES, rememberDpopNonce, rememberedDpopNonce } from "../../server/utils/poppy/dpop";
import { companyRequest } from "../../server/utils/poppy/engine";
import { openSecret } from "../../server/utils/poppy/kek";
import { pushAuthorizationRequest } from "../../server/utils/poppy/oauth";
import { readSignInMetadata } from "../../server/utils/poppy/sign-in";
import { expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { fakeClock } from "./helpers/clock";
import type { FakeClock } from "./helpers/clock";
import { companyWithAgent } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
let mock: MockCompany;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => expectNoViolations(mock));

async function setup(knobs = {}): Promise<{ deps: PoppyDeps; clock: FakeClock; alice: string }> {
  const clock = fakeClock();
  const made = await companyWithAgent({ knobs: { issuer: true, ...knobs }, clock });
  mock = made.mock;
  return { deps: made.deps, clock, alice: await insertUser(made.deps.db, "alice") };
}

describe("createDpopKey", () => {
  it("stores a sealed private key and returns the RFC 7638 thumbprint", async () => {
    const { deps, alice } = await setup();
    const added = await markAdded(deps, alice, "mock.test");
    const { keyId, jkt } = await createDpopKey(deps, { userId: alice, addedCompanyId: added.id });
    const [row] = await deps.db.select().from(poppyKeys).where(eq(poppyKeys.id, keyId));
    expect(row).toMatchObject({ kind: "dpop", userId: alice, addedCompanyId: added.id, companyUserId: added.companyUserId, thumbprint: jkt });
    expect(keyId).toMatch(/^pky_/);
    expect(await calculateJwkThumbprint(row!.publicJwk as JWK, "sha256")).toBe(jkt);
    expect(row!.sealedPrivateJwk).not.toContain("\"d\"");
    expect(JSON.parse(openSecret(row!.sealedPrivateJwk, `poppy_keys.sealed_private_jwk:${keyId}`))).toHaveProperty("d");
  });

  it("never shares a key between two Added Companies, and makes a new key per lineage", async () => {
    const { deps, alice } = await setup();
    const atMock = await markAdded(deps, alice, "mock.test");
    const atOther = await markAdded(deps, alice, "other.test");
    const first = await createDpopKey(deps, { userId: alice, addedCompanyId: atMock.id });
    const second = await createDpopKey(deps, { userId: alice, addedCompanyId: atOther.id });
    const third = await createDpopKey(deps, { userId: alice, addedCompanyId: atMock.id });
    expect(new Set([first.jkt, second.jkt, third.jkt]).size).toBe(3);
    const rows = await deps.db.select().from(poppyKeys).where(eq(poppyKeys.kind, "dpop"));
    expect(rows.map((row) => [row.id, row.companyUserId])).toEqual(expect.arrayContaining([
      [first.keyId, atMock.companyUserId],
      [second.keyId, atOther.companyUserId],
      [third.keyId, atMock.companyUserId],
    ]));
  });

  it("refuses an Added Company of another app user", async () => {
    const { deps, alice } = await setup();
    const bob = await insertUser(deps.db, "bob");
    const added = await markAdded(deps, alice, "mock.test");
    await expect(createDpopKey(deps, { userId: bob, addedCompanyId: added.id })).rejects.toThrow(/Company User ID/);
  });
});

describe("dpopProof", () => {
  it("signs exact claims with the public key in the header and htu without query", async () => {
    const { deps, alice, clock } = await setup();
    const added = await markAdded(deps, alice, "mock.test");
    const { keyId, jkt } = await createDpopKey(deps, { userId: alice, addedCompanyId: added.id });
    const proof = await dpopProof(deps, keyId, { method: "GET", url: "https://api.mock.test/shop/orders?page=2#top", accessToken: "mock_at_x" });
    const header = decodeProtectedHeader(proof);
    expect(Object.keys(header).sort()).toEqual(["alg", "jwk", "typ"]);
    expect(header).toMatchObject({ typ: "dpop+jwt", alg: "ES256" });
    expect(Object.keys(header.jwk!).sort()).toEqual(["crv", "kty", "x", "y"]);
    expect(await calculateJwkThumbprint(header.jwk!, "sha256")).toBe(jkt);
    await expect(compactVerify(proof, await importJWK(header.jwk!, "ES256"))).resolves.toBeDefined();
    const claims = decodeJwt(proof);
    expect(Object.keys(claims).sort()).toEqual(["ath", "htm", "htu", "iat", "jti"]);
    expect(claims).toMatchObject({
      htm: "GET",
      htu: "https://api.mock.test/shop/orders",
      iat: Math.floor(clock.now() / 1000),
      ath: createHash("sha256").update("mock_at_x").digest("base64url"),
    });
    const again = decodeJwt(await dpopProof(deps, keyId, { method: "POST", url: "https://auth.mock.test/oauth/token" }));
    expect(again.jti).not.toBe(claims.jti);
    expect(again).not.toHaveProperty("ath");
  });

  it("puts a DPoP-Nonce from one answer into the next proof to that origin", async () => {
    const { deps, alice } = await setup({ dpop: "nonce" });
    const added = await markAdded(deps, alice, "mock.test");
    const { keyId } = await createDpopKey(deps, { userId: alice, addedCompanyId: added.id });
    const answer = await companyRequest(deps, {
      step: "oauth_token",
      method: "POST",
      url: { base: "https://auth.mock.test/oauth/token" },
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: "mock_rt_unknown",
        client_id: deps.config.clientId,
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: await deps.signer.signClientAssertion({ audience: "https://auth.mock.test", now: Math.floor(deps.now() / 1000) }),
      }).toString(),
      resend: "never",
      company: "mock.test",
      userId: alice,
      dpopKeyId: keyId,
    });
    const nonce = answer.type === "answered" ? answer.headers.get("dpop-nonce") : null;
    expect(nonce).toMatch(/^nonce_/);
    const next = decodeJwt(await dpopProof(deps, keyId, { method: "POST", url: "https://auth.mock.test/oauth/par" }));
    expect(next.nonce).toBe(nonce);
    const elsewhere = decodeJwt(await dpopProof(deps, keyId, { method: "GET", url: "https://api.mock.test/shop/orders" }));
    expect(elsewhere).not.toHaveProperty("nonce");
  });

  it("sends no proof when the issuer does not list ES256", async () => {
    const { deps, alice } = await setup({ dpop: "off" });
    const added = await markAdded(deps, alice, "mock.test");
    const [company] = await deps.db.select().from(poppyCompanies).where(eq(poppyCompanies.id, added.companyId!));
    const meta = readSignInMetadata(company!);
    if ("refused" in meta) throw new Error(meta.refused);
    const { keyId } = await createDpopKey(deps, { userId: alice, addedCompanyId: added.id });
    const pushed = await pushAuthorizationRequest(deps, { ...meta, company: "mock.test", userId: alice }, { scope: "orders:read", state: "s", codeChallenge: "c".repeat(43) }, keyId);
    expect(pushed.ok).toBe(true);
    expect(mock.requests.filter((request) => request.headers.dpop !== undefined)).toEqual([]);
  });

  it("remembers at most 500 origins and forgets the oldest", () => {
    rememberDpopNonce("https://first.test/x", "n-first");
    for (let index = 0; index < MAX_REMEMBERED_NONCES; index++) rememberDpopNonce(`https://o${index}.test/`, `n${index}`);
    expect(rememberedDpopNonce("https://first.test/")).toBeUndefined();
    expect(rememberedDpopNonce(`https://o${MAX_REMEMBERED_NONCES - 1}.test/`)).toBe(`n${MAX_REMEMBERED_NONCES - 1}`);
  });
});
