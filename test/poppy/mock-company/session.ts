import { calculateJwkThumbprint, compactVerify, decodeJwt, decodeProtectedHeader, importJWK } from "jose";
import type { JWK } from "jose";
import { json } from "./discovery.ts";
import type { MockResponse } from "./discovery.ts";
import type { MockKnobs } from "./knobs.ts";
import type { ViolationId } from "./violations.ts";

export type Inbound = {
  index: number;
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string | undefined;
};

export type ResolveAgent = (clientId: string) => Promise<{ metadata: unknown; jwks: unknown }>;

export type VerifiedSession = { clientId: string; sid: string; sub: string; version: string; extensions: string };

export type SessionCheck = { ok: true; session: VerifiedSession } | { ok: false; response: MockResponse };

export type SessionContext = {
  knobs: MockKnobs;
  now: () => number;
  resolveAgent: ResolveAgent;
  identifier: () => string;
  listedExtensions: () => string[];
  violate: (id: ViolationId, request: number, detail: string) => void;
};

export const IAT_WINDOW_S = 60;
const MAX_DELEGATION_S = 24 * 60 * 60;
const SERVED_VERSION = "1.0";
const REQUIRED_CLAIMS = ["iss", "aud", "sid", "sub", "htm", "htu", "iat", "jti"] as const;
const DELEGATION_CLAIMS = new Set(["iss", "cnf", "iat", "exp", "jti"]);
const DELEGATION_ALGS = new Set(["ES256", "PS384"]);
const PRIVATE_JWK_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];
const EXTENSION_NAME = /^\s*"((?:[^"\\]|\\.)*)"/;

type Json = Record<string, unknown>;

type MockSession = { sub: string; version: string; extensions: string; ended: boolean };

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

class Refusal extends Error {
  readonly response: MockResponse;

  constructor(response: MockResponse) {
    super("refused");
    this.response = response;
  }
}

function sessionError(error: "invalid_session" | "session_ended" | "version_unsupported"): MockResponse {
  return json(400, { error }, { "cache-control": "no-store" });
}

function compatibleWithServed(version: string): boolean {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  return match !== null && match[1] === SERVED_VERSION.split(".")[0];
}

export function extensionNames(header: string): string[] {
  if (header.trim() === "") return [];
  return header.split(",").map((member) => EXTENSION_NAME.exec(member)?.[1] ?? member.trim());
}

export function requestKey(inbound: Pick<Inbound, "method" | "url" | "body">): string {
  return `${inbound.method} ${inbound.url.origin}${inbound.url.pathname} ${inbound.body ?? ""}`;
}

export function createSessionVerifier(context: SessionContext) {
  const jtis = new Set<string>();
  const keyUsers = new Map<string, string>();
  const sessions = new Map<string, MockSession>();
  const invalidAnswered = new Map<string, string>();
  const endedFor = new Map<string, Set<string>>();
  const versionRefused = new Map<string, string>();
  let sessionEndedUsed = false;

  async function verifySignature(token: string, jwk: unknown, alg: string): Promise<boolean> {
    try {
      await compactVerify(token, await importJWK(jwk as JWK, alg), { algorithms: [alg] });
      return true;
    }
    catch {
      return false;
    }
  }

  async function check(inbound: Inbound): Promise<VerifiedSession> {
    const { index } = inbound;
    const refuse = (id: ViolationId | null, detail: string, error: Parameters<typeof sessionError>[0] = "invalid_session"): never => {
      if (id) context.violate(id, index, detail);
      throw new Refusal(sessionError(error));
    };
    const nowS = Math.floor(context.now() / 1000);

    const token = inbound.headers["poppy-session"];
    if (!token) refuse("session.header_missing", `${inbound.method} ${inbound.url.pathname} has no Poppy-Session`);
    let header: Json;
    let claims: Json;
    try {
      header = decodeProtectedHeader(token!) as Json;
      claims = decodeJwt(token!) as Json;
    }
    catch {
      return refuse("session.signature", "the Session header is not a JWT");
    }
    if (header.typ !== "poppy-session+jwt") refuse("session.typ", `typ is ${String(header.typ)}`);
    if (header.alg !== "ES256") refuse("session.alg", `alg is ${String(header.alg)}`);
    const missing = REQUIRED_CLAIMS.filter((name) => claims[name] === undefined);
    if (missing.length > 0) refuse("session.claim_missing", `missing ${missing.join(", ")}`);

    const clientId = String(claims.iss);
    let jwks: unknown;
    try {
      const agent = await context.resolveAgent(clientId);
      if (!isObject(agent.metadata) || agent.metadata.client_id !== clientId) throw new Error("client_id differs");
      jwks = agent.jwks;
    }
    catch {
      return refuse("session.iss", `iss ${clientId} is not a client_id that resolves`);
    }

    const delegation = header.poppy_dlg;
    if (typeof delegation !== "string") return refuse("delegation.missing", "poppy_dlg is missing");
    let delegationHeader: Json;
    let delegationClaims: Json;
    try {
      delegationHeader = decodeProtectedHeader(delegation) as Json;
      delegationClaims = decodeJwt(delegation) as Json;
    }
    catch {
      return refuse("delegation.signature", "poppy_dlg is not a JWT");
    }
    if (delegationHeader.typ !== "poppy-delegation+jwt") refuse("delegation.typ", `typ is ${String(delegationHeader.typ)}`);
    const delegationAlg = String(delegationHeader.alg);
    if (!DELEGATION_ALGS.has(delegationAlg)) refuse("delegation.alg", `alg is ${delegationAlg}`);
    const keys = isObject(jwks) && Array.isArray(jwks.keys) ? jwks.keys : [];
    const rootKey = keys.find((key) => isObject(key) && key.kid === delegationHeader.kid);
    if (!rootKey) refuse("delegation.kid_unknown", `kid ${String(delegationHeader.kid)} is not in the root JWKS`);
    if (!await verifySignature(delegation, rootKey, delegationAlg)) refuse("delegation.signature", "the root signature fails");
    if (delegationClaims.iss !== clientId) refuse("delegation.iss", `iss is ${String(delegationClaims.iss)}`);
    const delegationIat = Number(delegationClaims.iat);
    const delegationExp = Number(delegationClaims.exp);
    if (!(delegationExp - delegationIat <= MAX_DELEGATION_S)) refuse("delegation.lifetime", `lasts ${delegationExp - delegationIat} s`);
    if (!(delegationExp > nowS)) refuse("delegation.expired", `expired ${nowS - delegationExp} s ago`);
    const cnf = delegationClaims.cnf;
    const jwk = isObject(cnf) && isObject(cnf.jwk) ? cnf.jwk : undefined;
    const privateMembers = jwk ? PRIVATE_JWK_MEMBERS.filter((member) => member in jwk) : [];
    if (privateMembers.length > 0) refuse("delegation.private_key", `cnf.jwk has ${privateMembers.join(", ")}`);
    const extraClaims = Object.keys(delegationClaims).filter((name) => !DELEGATION_CLAIMS.has(name));
    if (extraClaims.length > 0) refuse("delegation.user_data", `the delegation carries ${extraClaims.join(", ")}`);
    if (!jwk) return refuse("delegation.signature", "the delegation names no public key");

    const thumbprint = await calculateJwkThumbprint(jwk as JWK, "sha256");
    if (header.kid !== thumbprint) refuse("session.kid_thumbprint", "kid is not the thumbprint of cnf.jwk");
    if (!await verifySignature(token!, jwk, "ES256")) refuse("session.signature", "the delegated key's signature fails");

    if (claims.aud !== context.identifier()) refuse("session.aud", `aud is ${JSON.stringify(claims.aud)}`);
    if (claims.htm !== inbound.method) refuse("session.htm", `htm is ${String(claims.htm)} on ${inbound.method}`);
    const htu = String(claims.htu);
    if (htu !== `${inbound.url.origin}${inbound.url.pathname}` || /[?#]/.test(htu)) refuse("session.htu", "htu is not the request URL without its query");
    const iat = Number(claims.iat);
    if (!(Math.abs(iat - nowS) <= IAT_WINDOW_S)) refuse("session.iat_window", `iat is ${iat - nowS} s from now`);
    if (iat > delegationExp) refuse("session.after_delegation_exp", `signed ${iat - delegationExp} s after the delegation's exp`);
    const jti = String(claims.jti);
    if (jtis.has(jti)) refuse("session.jti_reused", "a jti arrived twice");
    jtis.add(jti);
    if (claims.ath !== undefined && !inbound.headers.authorization) refuse("session.ath_without_token", "ath with no access token");

    const sub = String(claims.sub);
    const keyUser = keyUsers.get(thumbprint);
    if (keyUser !== undefined && keyUser !== sub) refuse("key.two_users", "one delegated key signed for two sub values");
    keyUsers.set(thumbprint, sub);

    const sid = String(claims.sid);
    const known = sessions.get(sid);
    if (known?.ended) refuse("session.sid_reused", "an ended sid arrived again", "session_ended");
    if (known && known.sub !== sub) refuse("session.sub_changed", "one sid arrived with two sub values");

    const key = requestKey(inbound);
    const invalidSid = invalidAnswered.get(key);
    if (invalidSid !== undefined && invalidSid !== sid) context.violate("session.new_after_invalid", index, "a new sid after invalid_session");
    if (context.knobs.invalidSession) {
      if (invalidSid === undefined) invalidAnswered.set(key, sid);
      refuse(null, "invalidSession knob");
    }
    const endedSids = endedFor.get(key) ?? new Set<string>();
    if (endedSids.size >= 2 && !endedSids.has(sid)) context.violate("session.restart_twice", index, "a third Session after two session_ended answers");

    const version = inbound.headers["poppy-version"];
    if (!version) refuse("version.missing", "no Poppy-Version", "version_unsupported");
    if (known && known.version !== version) context.violate("version.changed_in_session", index, `${known.version} then ${version}`);
    if (versionRefused.get(key) === version) context.violate("version.resend_unchanged", index, `sent again with ${version}`);
    if (context.knobs.versionUnsupported || !compatibleWithServed(version!)) {
      versionRefused.set(key, version!);
      refuse(null, "version refused", "version_unsupported");
    }

    const extensions = inbound.headers["poppy-extensions"] ?? "";
    if (known && known.extensions !== extensions) context.violate("extensions.changed_in_session", index, "Poppy-Extensions changed");
    const listed = context.listedExtensions();
    const undeclared = extensionNames(extensions).filter((name) => !listed.includes(name));
    if (undeclared.length > 0) context.violate("extensions.undeclared", index, `declares ${undeclared.join(", ")}`);

    const ending = context.knobs.sessionEnded === "always" || (context.knobs.sessionEnded === "once" && !sessionEndedUsed);
    if (ending) {
      sessionEndedUsed = true;
      sessions.set(sid, { sub, version: version!, extensions, ended: true });
      endedFor.set(key, endedSids.add(sid));
      refuse(null, "sessionEnded knob", "session_ended");
    }
    if (!known) sessions.set(sid, { sub, version: version!, extensions, ended: false });
    return { clientId, sid, sub, version: version!, extensions };
  }

  return {
    async verify(inbound: Inbound): Promise<SessionCheck> {
      try {
        return { ok: true, session: await check(inbound) };
      }
      catch (error) {
        if (error instanceof Refusal) return { ok: false, response: error.response };
        throw error;
      }
    },
  };
}
