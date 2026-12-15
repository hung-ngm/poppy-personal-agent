import { eq } from "drizzle-orm";
import { calculateJwkThumbprint, compactVerify, decodeJwt, decodeProtectedHeader, importJWK } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { poppyKeys } from "../../server/db/schema/poppy";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import { openSecret } from "../../server/utils/poppy/kek";
import { DELEGATION_LIFETIME_S, delegatedKeyFor, jwkThumbprint, needsRotation, SIGNING_MARGIN_S } from "../../server/utils/poppy/keys";
import { signSessionJwt } from "../../server/utils/poppy/session-jwt";
import { createMockCompany, expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { fakeClock } from "./helpers/clock";
import type { FakeClock } from "./helpers/clock";
import { resolveNoAgent, testDeps } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";

const HOUR_S = 60 * 60;

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
let mock: MockCompany;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => expectNoViolations(mock));

async function setup(): Promise<{ deps: PoppyDeps; clock: FakeClock; alice: string }> {
  mock = createMockCompany({ resolveAgent: resolveNoAgent });
  const clock = fakeClock(Date.UTC(2026, 11, 15, 12, 25, 0));
  const deps = await testDeps(mock, { now: clock.now, sleep: clock.sleep });
  return { deps, clock, alice: await insertUser(deps.db, "alice") };
}

async function rows(deps: PoppyDeps) {
  return deps.db.select().from(poppyKeys);
}

describe("delegatedKeyFor", () => {
  it("gives two Added Companies of one app user two keys", async () => {
    const { deps, alice } = await setup();
    const atMock = await delegatedKeyFor(deps, await markAdded(deps, alice, "mock.test"));
    const atOther = await delegatedKeyFor(deps, await markAdded(deps, alice, "other.test"));
    expect(atMock.thumbprint).not.toBe(atOther.thumbprint);
    expect(atMock.delegation).not.toBe(atOther.delegation);
    expect(await rows(deps)).toHaveLength(2);
  });

  it("signs a delegation with the root key that names only the delegated public key", async () => {
    const { deps, alice } = await setup();
    const added = await markAdded(deps, alice, "mock.test");
    const key = await delegatedKeyFor(deps, added);

    const header = decodeProtectedHeader(key.delegation);
    expect(header).toEqual({ alg: "ES256", typ: "poppy-delegation+jwt", kid: deps.signer.kid });
    const [rootJwk] = (await deps.signer.publicJwks()).keys;
    await expect(compactVerify(key.delegation, await importJWK(rootJwk!, "ES256"))).resolves.toBeDefined();

    const claims = decodeJwt(key.delegation);
    expect(Object.keys(claims).sort()).toEqual(["cnf", "exp", "iat", "iss", "jti"]);
    expect(claims.iss).toBe(deps.config.clientId);
    expect(claims.iat).toBe(Date.UTC(2026, 11, 15, 12, 0, 0) / 1000);
    expect(claims.iat! % HOUR_S).toBe(0);
    expect(claims.exp! - claims.iat!).toBe(DELEGATION_LIFETIME_S);
    expect(claims.exp! - claims.iat!).toBeLessThanOrEqual(86_400);
    expect(claims.jti).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(claims.cnf).toEqual({ jwk: key.publicJwk });
    expect(Object.keys(key.publicJwk).sort()).toEqual(["crv", "kty", "x", "y"]);
    expect(key.thumbprint).toBe(jwkThumbprint(key.publicJwk));
    expect(key).toMatchObject({ iat: claims.iat, exp: claims.exp });

    const delegationText = JSON.stringify([header, claims]);
    for (const value of [added.companyUserId!, "mock.test", alice]) expect(delegationText).not.toContain(value);
  });

  it("stores the private key sealed under its row id", async () => {
    const { deps, alice } = await setup();
    const key = await delegatedKeyFor(deps, await markAdded(deps, alice, "mock.test"));
    const [row] = await rows(deps);
    const privateJwk = key.privateKey.export({ format: "jwk" });
    expect(row!.sealedPrivateJwk).not.toContain(privateJwk.d!);
    expect(JSON.parse(openSecret(row!.sealedPrivateJwk, `poppy_keys.sealed_private_jwk:${row!.id}`))).toMatchObject({ d: privateJwk.d });
    expect(() => openSecret(row!.sealedPrivateJwk, "poppy_keys.sealed_private_jwk:pky_other")).toThrow();
  });

  it("returns the same key before half its life and a new one from half its life, deleting the old row", async () => {
    const { deps, clock, alice } = await setup();
    const added = await markAdded(deps, alice, "mock.test");
    const first = await delegatedKeyFor(deps, added);
    const halfLife = (first.iat + DELEGATION_LIFETIME_S / 2) * 1000;

    clock.advance(halfLife - 1_000 - clock.now());
    const before = await delegatedKeyFor(deps, added);
    expect(before.id).toBe(first.id);
    expect(before.privateKey.export({ format: "jwk" })).toEqual(first.privateKey.export({ format: "jwk" }));

    clock.advance(1_000);
    const rotated = await delegatedKeyFor(deps, added);
    expect(rotated.id).not.toBe(first.id);
    expect(rotated.thumbprint).not.toBe(first.thumbprint);
    expect((await rows(deps)).map((row) => row.id)).toEqual([rotated.id]);
    expect(await deps.db.select().from(poppyKeys).where(eq(poppyKeys.id, first.id))).toEqual([]);
  });

  it("leaves one row when two calls create the key at once", async () => {
    const { deps, alice } = await setup();
    const added = await markAdded(deps, alice, "mock.test");
    const [one, two] = await Promise.all([delegatedKeyFor(deps, added), delegatedKeyFor(deps, added)]);
    expect(one.id).toBe(two.id);
    expect(await rows(deps)).toHaveLength(1);
  });

  it("leaves no Session JWT to sign inside SIGNING_MARGIN_S of the delegation's exp", async () => {
    const { deps, alice } = await setup();
    const added = await markAdded(deps, alice, "mock.test");
    const key = await delegatedKeyFor(deps, added);
    const claims = {
      iss: deps.config.clientId,
      aud: "https://mock.test",
      sid: "sid_0123456789abcdefghij",
      sub: added.companyUserId!,
      htm: "GET" as const,
      htu: "https://api.mock.test/poppy/conversations",
      jti: "jti_0123456789abcdefghij",
    };
    expect(() => signSessionJwt(key, { ...claims, iat: key.exp - SIGNING_MARGIN_S - 1 })).not.toThrow();
    expect(() => signSessionJwt(key, { ...claims, iat: key.exp - SIGNING_MARGIN_S })).toThrow(RangeError);
  });

  it("refuses a row with no Company User ID", async () => {
    const { deps, alice } = await setup();
    await expect(delegatedKeyFor(deps, { id: "pac_x", userId: alice, companyUserId: null })).rejects.toThrow(TypeError);
  });
});

describe("needsRotation", () => {
  it("rotates from half the lifetime on", () => {
    const key = { iat: 0, exp: 4 * HOUR_S };
    expect(needsRotation(key, 2 * HOUR_S - 1)).toBe(false);
    expect(needsRotation(key, 2 * HOUR_S)).toBe(true);
    expect(needsRotation(key, 5 * HOUR_S)).toBe(true);
  });
});

describe("jwkThumbprint", () => {
  it("equals the RFC 7638 SHA-256 thumbprint that jose computes", async () => {
    const jwk = {
      kty: "EC",
      crv: "P-256",
      x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU",
      y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0",
    } as const;
    expect(jwkThumbprint(jwk)).toBe(await calculateJwkThumbprint(jwk, "sha256"));
  });
});
