import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { poppyAddedCompanies, poppyKeys } from "../../db/schema/poppy";
import type { PoppyDeps } from "./deps";
import { newLocalId, randomToken } from "./ids";
import { openSecret, sealSecret } from "./kek";
import { jwkThumbprint } from "./keys";
import type { EcPublicJwk } from "./root-key";
import { htuFor } from "./session-jwt";

export const MAX_REMEMBERED_NONCES = 500;

const nonces = new Map<string, string>();

const sealContext = (id: string) => `poppy_keys.sealed_private_jwk:${id}`;

const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function accessTokenHash(accessToken: string): string {
  return createHash("sha256").update(accessToken).digest("base64url");
}

export async function createDpopKey(
  deps: PoppyDeps,
  input: { userId: string; addedCompanyId: string },
): Promise<{ keyId: string; jkt: string }> {
  const [added] = await deps.db
    .select({ companyUserId: poppyAddedCompanies.companyUserId })
    .from(poppyAddedCompanies)
    .where(and(eq(poppyAddedCompanies.id, input.addedCompanyId), eq(poppyAddedCompanies.userId, input.userId)))
    .limit(1);
  if (!added?.companyUserId) throw new TypeError("a DPoP key serves one Company User ID, and this Added Company has none");
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const publicJwk: EcPublicJwk = { kty: "EC", crv: "P-256", x: x!, y: y! };
  const keyId = newLocalId("pky");
  const jkt = jwkThumbprint(publicJwk);
  await deps.db.insert(poppyKeys).values({
    id: keyId,
    userId: input.userId,
    addedCompanyId: input.addedCompanyId,
    companyUserId: added.companyUserId,
    kind: "dpop",
    sealedPrivateJwk: sealSecret(JSON.stringify(privateKey.export({ format: "jwk" })), sealContext(keyId)),
    publicJwk,
    thumbprint: jkt,
  });
  return { keyId, jkt };
}

export async function dpopThumbprint(deps: PoppyDeps, keyId: string): Promise<string> {
  const [row] = await deps.db.select({ thumbprint: poppyKeys.thumbprint }).from(poppyKeys)
    .where(and(eq(poppyKeys.id, keyId), eq(poppyKeys.kind, "dpop"))).limit(1);
  if (!row) throw new Error("the DPoP key is gone");
  return row.thumbprint;
}

export async function dpopProof(
  deps: PoppyDeps,
  keyId: string,
  input: { method: string; url: string; accessToken?: string },
): Promise<string> {
  const [row] = await deps.db.select().from(poppyKeys)
    .where(and(eq(poppyKeys.id, keyId), eq(poppyKeys.kind, "dpop"))).limit(1);
  if (!row) throw new Error("the DPoP key is gone");
  const privateKey = createPrivateKey({ key: JSON.parse(openSecret(row.sealedPrivateJwk, sealContext(row.id))), format: "jwk" });
  const { kty, crv, x, y } = row.publicJwk;
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty, crv, x, y } };
  const nonce = nonces.get(new URL(input.url).origin);
  const claims = {
    jti: randomToken(),
    htm: input.method,
    htu: htuFor(input.url),
    iat: Math.floor(deps.now() / 1000),
    ...(input.accessToken === undefined ? {} : { ath: accessTokenHash(input.accessToken) }),
    ...(nonce === undefined ? {} : { nonce }),
  };
  const signingInput = `${segment(header)}.${segment(claims)}`;
  const signature = sign("sha256", Buffer.from(signingInput), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${signature.toString("base64url")}`;
}

export function rememberDpopNonce(url: string, nonce: string): void {
  const origin = new URL(url).origin;
  nonces.delete(origin);
  nonces.set(origin, nonce);
  while (nonces.size > MAX_REMEMBERED_NONCES) nonces.delete(nonces.keys().next().value!);
}

export function rememberedDpopNonce(url: string): string | undefined {
  return nonces.get(new URL(url).origin);
}
