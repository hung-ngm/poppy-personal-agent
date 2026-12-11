import { calculateJwkThumbprint, CompactSign, compactVerify, importJWK } from "jose";
import type { JWK } from "jose";
import { PoppyConfigError } from "./errors";

export type EcPublicJwk = { kty: "EC"; crv: "P-256"; x: string; y: string };
export type RootPublicJwk = EcPublicJwk & { kid: string; alg: "ES256"; use: "sig" };
export type RootKeyMaterial = { kid: string; publicJwk: RootPublicJwk; privateJwk: JWK };

const VARIABLE = "POPPY_ROOT_KEY";
const ALLOWED_MEMBERS = new Set(["kty", "crv", "x", "y", "d", "kid", "alg", "use"]);
const SELF_TEST_PAYLOAD = new TextEncoder().encode("poppy root key self-test");

function refuse(reason: string): never {
  throw new PoppyConfigError(VARIABLE, reason);
}

function isCoordinate(value: unknown): value is string {
  return typeof value === "string"
    && /^[A-Za-z0-9_-]+$/.test(value)
    && Buffer.from(value, "base64url").length === 32
    && Buffer.from(value, "base64url").toString("base64url") === value;
}

async function parseKey(value: unknown, label: string): Promise<RootKeyMaterial> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) refuse(`${label} is not a JSON object`);
  const key = value as Record<string, unknown>;
  if (Object.keys(key).some((member) => !ALLOWED_MEMBERS.has(member))) refuse(`${label} has a member other than kty, crv, x, y, d, kid, alg and use`);
  if (key.kty !== "EC" || key.crv !== "P-256") refuse(`${label} is not an EC P-256 key`);
  if (!isCoordinate(key.x) || !isCoordinate(key.y) || !isCoordinate(key.d)) refuse(`${label} needs x, y and d as base64url of 32 bytes`);
  if (key.alg !== undefined && key.alg !== "ES256") refuse(`${label} has an alg other than ES256`);
  if (key.use !== undefined && key.use !== "sig") refuse(`${label} has a use other than sig`);
  if (typeof key.kid !== "string") refuse(`${label} has no kid`);

  const { x, y, d, kid } = key;
  const publicMembers: EcPublicJwk = { kty: "EC", crv: "P-256", x, y };
  if (kid !== await calculateJwkThumbprint(publicMembers, "sha256")) refuse(`${label} has a kid that is not its RFC 7638 SHA-256 thumbprint`);

  const publicJwk: RootPublicJwk = { ...publicMembers, kid, alg: "ES256", use: "sig" };
  const privateJwk: JWK = { ...publicMembers, d };
  try {
    const signed = await new CompactSign(SELF_TEST_PAYLOAD)
      .setProtectedHeader({ alg: "ES256" })
      .sign(await importJWK(privateJwk, "ES256"));
    await compactVerify(signed, await importJWK(publicJwk, "ES256"));
  }
  catch {
    refuse(`${label} has a d that does not match its x and y`);
  }
  return { kid, publicJwk, privateJwk };
}

export async function parseRootKeys(raw: string): Promise<RootKeyMaterial[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  }
  catch {
    refuse("is not JSON");
  }
  if (typeof parsed !== "object" || parsed === null || !("keys" in parsed) || !Array.isArray(parsed.keys)) {
    refuse("must be a JWK Set, {\"keys\":[...]}");
  }
  if (parsed.keys.length === 0) refuse("has no keys");

  const keys: RootKeyMaterial[] = [];
  for (const [index, value] of parsed.keys.entries()) {
    const key = await parseKey(value, `key ${index + 1}`);
    if (keys.some((other) => other.kid === key.kid)) refuse(`key ${index + 1} repeats a kid`);
    keys.push(key);
  }
  return keys;
}
