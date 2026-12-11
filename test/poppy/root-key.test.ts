import { calculateJwkThumbprint, exportJWK, generateKeyPair } from "jose";
import { describe, expect, it } from "vitest";
import { PoppyConfigError } from "../../server/utils/poppy/errors";
import { parseRootKeys } from "../../server/utils/poppy/root-key";
import { generateRootKey } from "./helpers/env";

const jwkSet = (...keys: object[]) => JSON.stringify({ keys });

async function expectRefused(raw: string, secret?: string) {
  const error = await parseRootKeys(raw).then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(PoppyConfigError);
  expect((error as PoppyConfigError).variable).toBe("POPPY_ROOT_KEY");
  if (secret) expect((error as Error).message).not.toContain(secret);
}

describe("parseRootKeys", () => {
  it("parses a generated key set, and each kid is the RFC 7638 thumbprint of the public members", async () => {
    const key = await generateRootKey();
    const [parsed] = await parseRootKeys(jwkSet(key));
    expect(parsed?.kid).toBe(await calculateJwkThumbprint({ kty: "EC", crv: "P-256", x: key.x, y: key.y }, "sha256"));
  });

  it("keeps a two-key set in order", async () => {
    const first = await generateRootKey();
    const second = await generateRootKey();
    const parsed = await parseRootKeys(jwkSet(first, second));
    expect(parsed.map((key) => key.kid)).toEqual([first.kid, second.kid]);
  });

  it("publishes exactly the seven public members and never d", async () => {
    const key = await generateRootKey();
    const [parsed] = await parseRootKeys(jwkSet(key));
    expect(parsed?.publicJwk).toEqual({ kty: "EC", crv: "P-256", x: key.x, y: key.y, kid: key.kid, alg: "ES256", use: "sig" });
  });

  it("accepts a key without alg and use", async () => {
    const { alg: _alg, use: _use, ...key } = await generateRootKey();
    await expect(parseRootKeys(jwkSet(key))).resolves.toHaveLength(1);
  });

  it("refuses a bare JWK", async () => {
    const key = await generateRootKey();
    await expectRefused(JSON.stringify(key), key.d);
  });

  it("refuses an empty set and a value that is not JSON", async () => {
    await expectRefused(jwkSet());
    await expectRefused("not json");
  });

  it("refuses two keys with one kid", async () => {
    const key = await generateRootKey();
    await expectRefused(jwkSet(key, key), key.d);
  });

  it("refuses a wrong kid and a missing kid", async () => {
    const key = await generateRootKey();
    const other = await generateRootKey();
    await expectRefused(jwkSet({ ...key, kid: other.kid }), key.d);
    const { kid: _kid, ...noKid } = key;
    await expectRefused(jwkSet(noKid), key.d);
  });

  it("refuses P-384, RSA, ES384, a missing d and an extra member", async () => {
    const key = await generateRootKey();
    await expectRefused(jwkSet({ ...key, crv: "P-384" }), key.d);
    const rsa = await exportJWK((await generateKeyPair("RS256", { extractable: true })).privateKey);
    await expectRefused(jwkSet({ ...rsa, kid: "rsa" }));
    await expectRefused(jwkSet({ ...key, alg: "ES384" }), key.d);
    const { d: _d, ...publicOnly } = key;
    await expectRefused(jwkSet(publicOnly));
    await expectRefused(jwkSet({ ...key, ext: true }), key.d);
  });

  it("refuses x and y from one key with d from another", async () => {
    const key = await generateRootKey();
    const other = await generateRootKey();
    await expectRefused(jwkSet({ ...key, d: other.d }), other.d);
  });
});
