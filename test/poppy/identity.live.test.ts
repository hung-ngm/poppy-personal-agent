import { existsSync } from "node:fs";
import { createRemoteJWKSet, exportJWK, generateKeyPair, jwtVerify } from "jose";
import { describe, expect, it } from "vitest";
import { rootSigner } from "../../server/utils/poppy/signer";

const origin = process.env.POPPY_LIVE_ORIGIN;

describe.skipIf(!origin)("identity documents served by the app at POPPY_LIVE_ORIGIN", () => {
  it("verifies a client assertion and a delegation against the fetched jwks_uri", async () => {
    for (const file of [".env", ".env.local"]) {
      if (existsSync(file)) process.loadEnvFile(file);
    }
    const clientIdUrl = `${origin}/poppy/agent.json`;
    const response = await fetch(clientIdUrl, { redirect: "manual" });
    expect(response.status).toBe(200);
    const metadata = await response.json() as { client_id: string; jwks_uri: string };
    expect(metadata.client_id).toBe(clientIdUrl);

    const jwksResponse = await fetch(metadata.jwks_uri, { redirect: "manual" });
    expect(jwksResponse.status).toBe(200);

    const signer = await rootSigner();
    expect(signer).toBeDefined();
    const jwks = createRemoteJWKSet(new URL(metadata.jwks_uri));
    const assertion = await signer!.signClientAssertion({ audience: "https://issuer.example" });
    await expect(jwtVerify(assertion, jwks, { algorithms: ["ES256"], issuer: metadata.client_id, audience: "https://issuer.example" }))
      .resolves.toBeDefined();

    const { x, y } = await exportJWK((await generateKeyPair("ES256")).publicKey);
    const delegation = await signer!.signDelegation({ delegatedKey: { kty: "EC", crv: "P-256", x: x!, y: y! }, lifetimeSeconds: 86_400 });
    await expect(jwtVerify(delegation, jwks, { algorithms: ["ES256"], issuer: metadata.client_id, typ: "poppy-delegation+jwt" }))
      .resolves.toBeDefined();
  });
});
