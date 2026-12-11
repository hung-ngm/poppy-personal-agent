import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, exportJWK, generateKeyPair, jwtVerify } from "jose";
import { describe, expect, it } from "vitest";
import { parseRootKeys } from "../../server/utils/poppy/root-key";
import type { EcPublicJwk } from "../../server/utils/poppy/root-key";
import { createRootSigner } from "../../server/utils/poppy/signer";
import { generateRootKey } from "./helpers/env";

const CLIENT_ID = "http://localhost:3000/poppy/agent.json";
const ISSUER = "https://issuer.example";
const at = (iso: string) => Date.parse(iso) / 1000;

async function signerFor(count = 1) {
  const keys = await Promise.all(Array.from({ length: count }, generateRootKey));
  const signer = createRootSigner(await parseRootKeys(JSON.stringify({ keys })), CLIENT_ID);
  return { signer, keys, jwks: createLocalJWKSet(await signer.publicJwks()) };
}

async function delegatedKey(): Promise<EcPublicJwk> {
  const { publicKey } = await generateKeyPair("ES256");
  const { x, y } = await exportJWK(publicKey);
  return { kty: "EC", crv: "P-256", x: x!, y: y! };
}

describe("client assertion", () => {
  it("verifies for the exact issuer and fails for a trailing slash", async () => {
    const { signer, jwks } = await signerFor();
    const token = await signer.signClientAssertion({ audience: ISSUER });
    await expect(jwtVerify(token, jwks, { algorithms: ["ES256"], audience: ISSUER, issuer: CLIENT_ID })).resolves.toBeDefined();
    await expect(jwtVerify(token, jwks, { algorithms: ["ES256"], audience: `${ISSUER}/`, issuer: CLIENT_ID })).rejects.toThrow();
  });

  it("uses typ JWT, not 7523bis client-authentication+jwt, for interop, with exactly the protocol's claims and a 60-second life", async () => {
    const { signer } = await signerFor();
    const token = await signer.signClientAssertion({ audience: ISSUER });
    expect(decodeProtectedHeader(token)).toEqual({ alg: "ES256", typ: "JWT", kid: signer.kid });
    const claims = decodeJwt(token);
    expect(Object.keys(claims).sort()).toEqual(["aud", "exp", "iat", "iss", "jti", "sub"]);
    expect(claims.sub).toBe(claims.iss);
    expect(claims.exp! - claims.iat!).toBe(60);
  });

  it("has a 16-byte jti that is unique over 1,000 assertions", async () => {
    const { signer } = await signerFor();
    const tokens = await Promise.all(Array.from({ length: 1000 }, () => signer.signClientAssertion({ audience: ISSUER })));
    const jtis = tokens.map((token) => decodeJwt(token).jti as string);
    expect(Buffer.from(jtis[0]!, "base64url")).toHaveLength(16);
    expect(new Set(jtis).size).toBe(1000);
  });
});

describe("delegation", () => {
  it("verifies as poppy-delegation+jwt with an hour-rounded iat and only the public key", async () => {
    const { signer, jwks } = await signerFor();
    const key = await delegatedKey();
    const now = at("2026-12-11T10:20:00Z");
    const token = await signer.signDelegation({ delegatedKey: key, lifetimeSeconds: 7200, now });
    const { payload } = await jwtVerify(token, jwks, {
      algorithms: ["ES256"],
      typ: "poppy-delegation+jwt",
      issuer: CLIENT_ID,
      currentDate: new Date(now * 1000),
    });
    expect(Object.keys(payload).sort()).toEqual(["cnf", "exp", "iat", "iss", "jti"]);
    expect(payload.iat! % 3600).toBe(0);
    expect(payload.exp! - payload.iat!).toBe(7200);
    expect((payload.cnf as { jwk: object }).jwk).toEqual(key);
  });

  it("refuses a delegated key with d", async () => {
    const { signer } = await signerFor();
    const key = { ...await delegatedKey(), d: "private" } as EcPublicJwk;
    await expect(signer.signDelegation({ delegatedKey: key, lifetimeSeconds: 3600 })).rejects.toThrow();
  });

  it("allows lifetimes from 1 second to 24 hours only", async () => {
    const { signer } = await signerFor();
    const key = await delegatedKey();
    for (const lifetimeSeconds of [0, -1, 1.5, 86_401]) {
      await expect(signer.signDelegation({ delegatedKey: key, lifetimeSeconds })).rejects.toThrow();
    }
    await expect(signer.signDelegation({ delegatedKey: key, lifetimeSeconds: 86_400 })).resolves.toBeTypeOf("string");
  });

  it("refuses a delegation that rounding would leave with under five minutes", async () => {
    const { signer } = await signerFor();
    const now = at("2026-12-11T10:59:00Z");
    await expect(signer.signDelegation({ delegatedKey: await delegatedKey(), lifetimeSeconds: 3600, now })).rejects.toThrow();
  });
});

describe("a two-key set", () => {
  it("publishes both keys and signs with the first only", async () => {
    const { signer, keys } = await signerFor(2);
    const published = await signer.publicJwks();
    expect(published.keys.map((key) => key.kid)).toEqual([keys[0]!.kid, keys[1]!.kid]);
    expect(signer.kid).toBe(keys[0]!.kid);

    const firstOnly = createLocalJWKSet({ keys: [published.keys[0]!] });
    const secondOnly = createLocalJWKSet({ keys: [{ ...published.keys[1]!, kid: keys[0]!.kid }] });
    const tokens = [
      await signer.signClientAssertion({ audience: ISSUER }),
      await signer.signDelegation({ delegatedKey: await delegatedKey(), lifetimeSeconds: 86_400 }),
    ];
    for (const token of tokens) {
      await expect(jwtVerify(token, firstOnly, { algorithms: ["ES256"] })).resolves.toBeDefined();
      await expect(jwtVerify(token, secondOnly, { algorithms: ["ES256"] })).rejects.toThrow();
    }
  });
});
