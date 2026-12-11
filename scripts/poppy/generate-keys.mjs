import { randomBytes } from "node:crypto";
import { calculateJwkThumbprint, exportJWK, generateKeyPair } from "jose";

const mode = process.argv[2];
if (mode !== undefined && mode !== "--root-key" && mode !== "--kek") {
  process.stderr.write("usage: poppy:keys [--root-key | --kek]\n");
  process.exit(2);
}

async function newRootKeySet() {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const { kty, crv, x, y, d } = await exportJWK(privateKey);
  const kid = await calculateJwkThumbprint({ kty, crv, x, y }, "sha256");
  process.stderr.write(`kid ${kid}\n`);
  return JSON.stringify({ keys: [{ kty, crv, x, y, d, kid, alg: "ES256", use: "sig" }] });
}

const newKek = () => randomBytes(32).toString("base64");

if (mode === "--root-key") process.stdout.write(await newRootKeySet());
else if (mode === "--kek") process.stdout.write(newKek());
else process.stdout.write(`POPPY_ROOT_KEY='${await newRootKeySet()}'\nPOPPY_KEK=${newKek()}\n`);
