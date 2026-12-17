import { sign } from "node:crypto";
import type { HttpMethod } from "./fetch";
import { SIGNING_MARGIN_S } from "./keys";
import type { LiveKey } from "./keys";

export type SessionJwtHeader = {
  typ: "poppy-session+jwt";
  alg: "ES256";
  kid: string;
  poppy_dlg: string;
};

export type SessionJwtClaims = {
  iss: string;
  aud: string;
  sid: string;
  sub: string;
  htm: HttpMethod;
  htu: string;
  iat: number;
  jti: string;
  ath?: string;
};

function segment(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function htuFor(url: URL | string): string {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname}`;
}

export function signSessionJwt(key: LiveKey, claims: SessionJwtClaims): string {
  if (claims.iat + SIGNING_MARGIN_S >= key.exp) {
    throw new RangeError("the delegation expires within the signing margin, so no Session JWT may be signed with this key");
  }
  const header: SessionJwtHeader = { typ: "poppy-session+jwt", alg: "ES256", kid: key.thumbprint, poppy_dlg: key.delegation };
  const signingInput = `${segment(header)}.${segment(claims)}`;
  const signature = sign("sha256", Buffer.from(signingInput), { key: key.privateKey, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${signature.toString("base64url")}`;
}
