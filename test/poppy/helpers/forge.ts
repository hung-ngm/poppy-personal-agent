import { createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { calculateJwkThumbprint } from "jose";
import type { ResolveAgent } from "../mock-company";
import { generateRootKey } from "./env";
import type { FakeClock } from "./clock";

export const FORGED_CLIENT_ID = "https://agent.test/poppy/agent.json";

type Json = Record<string, unknown>;
type Patch = (value: Json) => void;

export type ForgedKey = { privateKey: KeyObject; publicJwk: Json; thumbprint: string };

export type ForgeOptions = {
  sid?: string;
  sub?: string;
  key?: ForgedKey;
  header?: Patch;
  claims?: Patch;
  delegationHeader?: Patch;
  delegationClaims?: Patch;
  signDelegationWith?: KeyObject;
  signSessionWith?: KeyObject;
};

export type Forger = {
  clientId: string;
  resolveAgent: ResolveAgent;
  key: ForgedKey;
  otherKey(): Promise<ForgedKey>;
  otherRootKey: KeyObject;
  sessionJwt(method: string, url: string, options?: ForgeOptions): Promise<string>;
};

const segment = (value: Json) => Buffer.from(JSON.stringify(value)).toString("base64url");

export const token = () => randomBytes(16).toString("base64url");

function jws(header: Json, claims: Json, key: KeyObject): string {
  const input = `${segment(header)}.${segment(claims)}`;
  if (header.alg !== "ES256") return `${input}.${Buffer.from("not an ES256 signature").toString("base64url")}`;
  return `${input}.${sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

async function newKey(): Promise<ForgedKey> {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { kty, crv, x, y } = publicKey.export({ format: "jwk" });
  const publicJwk = { kty, crv, x, y };
  return { privateKey, publicJwk, thumbprint: await calculateJwkThumbprint(publicJwk as { kty: string }, "sha256") };
}

export async function createForger(clock: FakeClock): Promise<Forger> {
  const root = await generateRootKey();
  const rootPrivate = createPrivateKey({ key: root, format: "jwk" });
  const rootPublic = { kty: root.kty, crv: root.crv, x: root.x, y: root.y, kid: root.kid, alg: "ES256", use: "sig" };
  const otherRoot = createPrivateKey({ key: await generateRootKey(), format: "jwk" });
  const key = await newKey();
  const defaultSid = token();
  const defaultSub = `usr_${token()}`;

  const resolveAgent: ResolveAgent = async (clientId) => {
    if (clientId !== FORGED_CLIENT_ID) throw new Error(`no client metadata at ${clientId}`);
    return { metadata: { client_id: FORGED_CLIENT_ID, jwks_uri: "https://agent.test/poppy/jwks.json" }, jwks: { keys: [rootPublic] } };
  };

  return {
    clientId: FORGED_CLIENT_ID,
    resolveAgent,
    key,
    otherKey: newKey,
    otherRootKey: otherRoot,
    async sessionJwt(method, url, options = {}) {
      const nowS = Math.floor(clock.now() / 1000);
      const signer = options.key ?? key;
      const delegationIat = Math.floor(nowS / 3600) * 3600;
      const delegationHeader: Json = { alg: "ES256", typ: "poppy-delegation+jwt", kid: root.kid };
      const delegationClaims: Json = { iss: FORGED_CLIENT_ID, cnf: { jwk: { ...signer.publicJwk } }, iat: delegationIat, exp: delegationIat + 4 * 3600, jti: token() };
      options.delegationHeader?.(delegationHeader);
      options.delegationClaims?.(delegationClaims);
      const delegation = jws(delegationHeader, delegationClaims, options.signDelegationWith ?? rootPrivate);

      const parsed = new URL(url);
      const header: Json = { typ: "poppy-session+jwt", alg: "ES256", kid: signer.thumbprint, poppy_dlg: delegation };
      const claims: Json = {
        iss: FORGED_CLIENT_ID,
        aud: "https://mock.test",
        sid: options.sid ?? defaultSid,
        sub: options.sub ?? defaultSub,
        htm: method,
        htu: `${parsed.origin}${parsed.pathname}`,
        iat: nowS,
        jti: token(),
      };
      options.header?.(header);
      options.claims?.(claims);
      return jws(header, claims, options.signSessionWith ?? signer.privateKey);
    },
  };
}
