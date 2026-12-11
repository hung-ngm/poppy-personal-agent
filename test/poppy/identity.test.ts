import { createLocalJWKSet, jwtVerify } from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardIdentityOrigin, poppyIdentityResponse } from "../../server/utils/poppy/identity";
import { rootSigner } from "../../server/utils/poppy/signer";
import { withPoppyEnv } from "./helpers/env";

const ORIGIN = "http://localhost:3000";

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
beforeEach(async () => {
  env = await withPoppyEnv();
});
afterEach(() => env.restore());

describe("poppyIdentityResponse", () => {
  it("serves the five-field client metadata on the identity origin", async () => {
    const response = await poppyIdentityResponse("agent", ORIGIN);
    expect(response.status).toBe(200);
    expect(response.headers).toEqual({
      "content-type": "application/json",
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
    });
    expect(JSON.parse(response.body)).toEqual({
      client_id: `${ORIGIN}/poppy/agent.json`,
      client_name: "V",
      jwks_uri: `${ORIGIN}/poppy/jwks.json`,
      redirect_uris: [`${ORIGIN}/poppy/callback`],
      token_endpoint_auth_method: "private_key_jwt",
    });
  });

  it("serves one public key with seven members and no d", async () => {
    const response = await poppyIdentityResponse("jwks", ORIGIN);
    expect(response.status).toBe(200);
    const { keys } = JSON.parse(response.body);
    expect(keys).toHaveLength(1);
    expect(Object.keys(keys[0]).sort()).toEqual(["alg", "crv", "kid", "kty", "use", "x", "y"]);
    expect(keys[0].kid).toBe(env.kid);
    expect(response.body).not.toContain("\"d\"");
  });

  it.each(["http://127.0.0.1:3000", "http://localhost:3000/", "http://other.example"])("answers 404 on %s", async (origin) => {
    for (const document of ["agent", "jwks"] as const) {
      expect(await poppyIdentityResponse(document, origin)).toEqual({ status: 404, headers: { "cache-control": "no-store" }, body: "" });
    }
  });

  it("answers 404 for both documents when Poppy is off", async () => {
    delete process.env.POPPY_KEK;
    for (const document of ["agent", "jwks"] as const) {
      expect((await poppyIdentityResponse(document, ORIGIN)).status).toBe(404);
    }
  });

  it("publishes the key that rootSigner signs with", async () => {
    const signer = await rootSigner();
    const assertion = await signer!.signClientAssertion({ audience: "https://issuer.example" });
    const jwks = createLocalJWKSet(JSON.parse((await poppyIdentityResponse("jwks", ORIGIN)).body));
    await expect(jwtVerify(assertion, jwks, { algorithms: ["ES256"], audience: "https://issuer.example" })).resolves.toBeDefined();
  });
});

describe("guardIdentityOrigin", () => {
  it("returns the config only for the identity origin, exactly", async () => {
    expect((await guardIdentityOrigin(ORIGIN))?.identityOrigin).toBe(ORIGIN);
    expect(await guardIdentityOrigin("http://127.0.0.1:3000")).toBeUndefined();
    expect(await guardIdentityOrigin("http://localhost:3000/")).toBeUndefined();
  });

  it("returns undefined when Poppy is off", async () => {
    delete process.env.POPPY_ROOT_KEY;
    expect(await guardIdentityOrigin(ORIGIN)).toBeUndefined();
  });
});
