import { exportJWK, generateKeyPair } from "jose";
import { afterAll, beforeAll, bench, describe } from "vitest";
import { openSecret, sealSecret } from "../../server/utils/poppy/kek";
import { parseRootKeys } from "../../server/utils/poppy/root-key";
import { createRootSigner } from "../../server/utils/poppy/signer";
import type { RootSigner } from "../../server/utils/poppy/signer";
import type { EcPublicJwk } from "../../server/utils/poppy/root-key";
import { withPoppyEnv } from "./helpers/env";

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
let signer: RootSigner;
let delegatedKey: EcPublicJwk;

beforeAll(async () => {
  env = await withPoppyEnv();
  signer = createRootSigner(await parseRootKeys(process.env.POPPY_ROOT_KEY!), "http://localhost:3000/poppy/agent.json");
  const { x, y } = await exportJWK((await generateKeyPair("ES256")).publicKey);
  delegatedKey = { kty: "EC", crv: "P-256", x: x!, y: y! };
  await signer.signClientAssertion({ audience: "https://issuer.example" });
});
afterAll(() => env.restore());

describe("root signer", () => {
  bench("signClientAssertion", async () => {
    await signer.signClientAssertion({ audience: "https://issuer.example" });
  });

  bench("signDelegation", async () => {
    await signer.signDelegation({ delegatedKey, lifetimeSeconds: 86_400 });
  });
});

describe("KEK", () => {
  bench("sealSecret plus openSecret", () => {
    openSecret(sealSecret("a delegated private key in JWK form, about this long", "poppy_keys.private_jwk:01J9BENCH"), "poppy_keys.private_jwk:01J9BENCH");
  });
});
