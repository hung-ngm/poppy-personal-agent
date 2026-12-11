import { randomBytes } from "node:crypto";
import { importJWK, SignJWT } from "jose";
import { poppyConfig } from "./config";
import type { PoppyConfig } from "./config";
import { parseRootKeys } from "./root-key";
import type { EcPublicJwk, RootKeyMaterial, RootPublicJwk } from "./root-key";

export const CLIENT_ASSERTION_LIFETIME_SECONDS = 60;
export const MAX_DELEGATION_LIFETIME_SECONDS = 86_400;
export const CLIENT_ASSERTION_TYP = "JWT";
const DELEGATION_TYP = "poppy-delegation+jwt";
const MIN_DELEGATION_REMAINING_SECONDS = 300;

export interface RootSigner {
  readonly kid: string;
  publicJwks(): Promise<{ keys: RootPublicJwk[] }>;
  signClientAssertion(input: { audience: string; now?: number }): Promise<string>;
  signDelegation(input: { delegatedKey: EcPublicJwk; lifetimeSeconds: number; now?: number }): Promise<string>;
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function newJti() {
  return randomBytes(16).toString("base64url");
}

export function createRootSigner(keys: readonly RootKeyMaterial[], clientId: string): RootSigner {
  const [first] = keys;
  if (!first) throw new TypeError("a root signer needs at least one key");
  const kid = first.kid;
  let signingKey: ReturnType<typeof importJWK> | undefined;
  const key = () => (signingKey ??= importJWK(first.privateJwk, "ES256"));

  return {
    kid,

    async publicJwks() {
      return { keys: keys.map((material) => ({ ...material.publicJwk })) };
    },

    async signClientAssertion({ audience, now = nowSeconds() }) {
      if (typeof audience !== "string" || audience.length === 0) {
        throw new TypeError("client assertion audience must be a non-empty string");
      }
      return new SignJWT({
        iss: clientId,
        sub: clientId,
        aud: audience,
        iat: now,
        exp: now + CLIENT_ASSERTION_LIFETIME_SECONDS,
        jti: newJti(),
      })
        .setProtectedHeader({ alg: "ES256", typ: CLIENT_ASSERTION_TYP, kid })
        .sign(await key());
    },

    async signDelegation({ delegatedKey, lifetimeSeconds, now = nowSeconds() }) {
      if (delegatedKey.kty !== "EC" || delegatedKey.crv !== "P-256") {
        throw new TypeError("delegated key must be an EC P-256 public key");
      }
      if ("d" in delegatedKey) throw new TypeError("delegated key must not carry a private member");
      if (!Number.isInteger(lifetimeSeconds) || lifetimeSeconds < 1 || lifetimeSeconds > MAX_DELEGATION_LIFETIME_SECONDS) {
        throw new RangeError(`delegation lifetime must be an integer from 1 to ${MAX_DELEGATION_LIFETIME_SECONDS} seconds`);
      }
      const iat = Math.floor(now / 3600) * 3600;
      const exp = iat + lifetimeSeconds;
      if (exp - now < MIN_DELEGATION_REMAINING_SECONDS) {
        throw new RangeError(`delegation would expire less than ${MIN_DELEGATION_REMAINING_SECONDS} seconds after signing`);
      }
      const { kty, crv, x, y } = delegatedKey;
      return new SignJWT({ iss: clientId, cnf: { jwk: { kty, crv, x, y } }, iat, exp, jti: newJti() })
        .setProtectedHeader({ alg: "ES256", typ: DELEGATION_TYP, kid })
        .sign(await key());
    },
  };
}

let signerForConfig: { config: PoppyConfig; signer: Promise<RootSigner> } | undefined;

export async function rootSigner(): Promise<RootSigner | undefined> {
  const config = await poppyConfig();
  if (!config) return undefined;
  if (signerForConfig?.config !== config) {
    const signer = parseRootKeys(process.env.POPPY_ROOT_KEY!).then((keys) => createRootSigner(keys, config.clientId));
    signerForConfig = { config, signer };
  }
  return signerForConfig.signer;
}
