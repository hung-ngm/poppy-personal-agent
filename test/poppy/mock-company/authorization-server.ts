import { createHash, randomBytes } from "node:crypto";
import { calculateJwkThumbprint, compactVerify, decodeJwt, decodeProtectedHeader, importJWK } from "jose";
import type { JWK } from "jose";
import { OTHER_ISSUER_PATH, UNREGISTERED_REDIRECT_URI } from "./breaks.ts";
import { authEndpoints, json } from "./discovery.ts";
import type { MockResponse } from "./discovery.ts";
import type { MockCompany } from "./index.ts";
import type { MockAuthOptions } from "./knobs.ts";
import type { Inbound } from "./session.ts";
import type { ViolationId } from "./violations.ts";

export type { MockAuthOptions } from "./knobs.ts";

export type MockAccount = "personal" | "business";

export type MockChoice =
  | { decision: "approve"; account: MockAccount; grant?: string[] }
  | { decision: "deny" };

export type MockAuthCounts = { par: number; token: number; refresh: number; revoke: number; replays: number };

export type MockAuthControl = {
  counts(): MockAuthCounts;
  approve(authorizationUrl: string, choice: MockChoice): Promise<string>;
  swapDpopKeyFor(refreshToken: string): void;
  liveRefreshTokens(): string[];
  isRevoked(refreshToken: string): boolean;
};

export type MockAccess = { account: MockAccount; scopes: string[]; lineage: string };

export type AccessCheck = { ok: true; access: MockAccess | null } | { ok: false; response: MockResponse };

export type MockAuthServer = MockAuthControl & {
  handle(inbound: Inbound): Promise<MockResponse> | undefined;
  checkAccess(inbound: Inbound): Promise<AccessCheck>;
  sessionAccount(inbound: Inbound, sid: string, access: MockAccess | null): MockResponse | undefined;
  challengeHeader(scope: string): string;
  sessionCarriesAth(inbound: Inbound): boolean;
};

export const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
export const MAX_ASSERTION_LIFETIME_S = 300;
export const JTI_GRACE_S = 5;
export const CODE_LIFETIME_MS = 120_000;
export const REQUEST_URI_LIFETIME_S = 60;
export const PROOF_IAT_WINDOW_S = 60;
export const TOKEN_PREFIXES = { access: "mock_at_", refresh: "mock_rt_", code: "mock_code_" } as const;
export const MOCK_ORDERS = {
  personal: [{ id: "ord-1", item: "Trail tent 1", total: 20 }],
  business: [{ id: "ord-9", item: "Camp stove 40", total: 59 }],
} as const;

const REQUEST_URI_PREFIX = "urn:ietf:params:oauth:request_uri:";
const PRIVATE_JWK_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];

type Json = Record<string, unknown>;

type Lineage = {
  id: string;
  account: MockAccount;
  scopes: string[];
  jkt: string | null;
  refreshToken: string;
  rotated: Set<string>;
  revoked: boolean;
  swapped: boolean;
};

type AccessToken = { lineage: Lineage; expiresAt: number };

type AuthorizationRequest = {
  clientId: string;
  redirectUri: string;
  scope: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  prompt: string | null;
  jkt: string | null;
};

type Code = {
  request: AuthorizationRequest;
  scopes: string[];
  account: MockAccount;
  issuedAt: number;
  used: boolean;
  lineages: Lineage[];
};

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const random = () => randomBytes(18).toString("base64url");
const sha256 = (text: string) => createHash("sha256").update(text).digest("base64url");

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function oauthError(status: number, error: string, headers: Record<string, string> = {}): MockResponse {
  return json(status, { error }, { "cache-control": "no-store", ...headers });
}

function html(status: number, body: string): MockResponse {
  return { kind: "answer", status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }, body };
}

function redirect(location: string): MockResponse {
  return { kind: "answer", status: 302, headers: { location, "cache-control": "no-store" }, body: "" };
}

class Rejection extends Error {
  readonly response: MockResponse;

  constructor(response: MockResponse) {
    super("rejected");
    this.response = response;
  }
}

async function readText(body: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

export function mountAuthorizationServer(mock: MockCompany, options: MockAuthOptions): MockAuthServer {
  const { hosts, clock } = mock;
  const knobs = mock.knobs;
  const endpoints = authEndpoints(hosts);
  const counts: MockAuthCounts = { par: 0, token: 0, refresh: 0, revoke: 0, replays: 0 };
  const assertionJtis = new Map<string, number>();
  const proofJtis = new Set<string>();
  const pushed = new Map<string, { request: AuthorizationRequest; expiresAt: number }>();
  const tickets = new Map<string, AuthorizationRequest>();
  const codes = new Map<string, Code>();
  const lineages = new Map<string, Lineage>();
  const accessTokens = new Map<string, AccessToken>();
  const sessionAccounts = new Map<string, MockAccount>();
  const nonce = `nonce_${random()}`;
  let forcedNonceUsed = false;

  const violate = (id: ViolationId, request: number, detail: string) => {
    mock.violations.push({ id, request, detail });
  };
  const broken = (name: MockAuthOptions["breaks"][number]) => options.breaks.includes(name);
  const nowS = () => Math.floor(clock.now() / 1000);
  const issuedIss = () => (broken("wrong_iss") ? `${hosts.scheme}//${hosts.auth}${OTHER_ISSUER_PATH}` : hosts.issuer);
  const at = (url: string) => {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  };
  const route = (url: URL) => {
    const key = `${url.host}${url.pathname}`;
    if (key === at(endpoints.par)) return "par";
    if (key === at(endpoints.authorization)) return "authorize";
    if (key === at(endpoints.token)) return "token";
    if (key === at(endpoints.revocation)) return "revoke";
    return undefined;
  };

  async function clientMetadata(clientId: string): Promise<{ metadata: Json; jwks: unknown } | undefined> {
    try {
      const agent = await mock.resolveAgent(clientId);
      if (!isObject(agent.metadata) || agent.metadata.client_id !== clientId) return undefined;
      return { metadata: agent.metadata, jwks: agent.jwks };
    }
    catch {
      return undefined;
    }
  }

  async function verifyAssertion(inbound: Inbound, form: URLSearchParams): Promise<string> {
    const refuse = (id: ViolationId | null, detail: string): never => {
      if (id) violate(id, inbound.index, detail);
      throw new Rejection(oauthError(401, "invalid_client"));
    };
    const clientId = form.get("client_id") ?? "";
    const assertion = form.get("client_assertion");
    if (form.get("client_assertion_type") !== ASSERTION_TYPE || !assertion) return refuse("client_assertion.invalid", "no jwt-bearer client assertion");
    const agent = await clientMetadata(clientId);
    if (!agent) return refuse("client_assertion.invalid", `client_id ${clientId} does not resolve`);
    let header: Json;
    let claims: Json;
    try {
      header = decodeProtectedHeader(assertion) as Json;
      claims = decodeJwt(assertion) as Json;
    }
    catch {
      return refuse("client_assertion.invalid", "the client assertion is not a JWT");
    }
    const keys = isObject(agent.jwks) && Array.isArray(agent.jwks.keys) ? agent.jwks.keys : [];
    const key = keys.find((entry) => isObject(entry) && entry.kid === header.kid);
    if (header.alg !== "ES256" || !key) return refuse("client_assertion.invalid", "the assertion key is not in jwks_uri");
    try {
      await compactVerify(assertion, await importJWK(key as JWK, "ES256"), { algorithms: ["ES256"] });
    }
    catch {
      return refuse("client_assertion.invalid", "the assertion signature fails");
    }
    if (claims.iss !== clientId || claims.sub !== clientId) refuse("client_assertion.invalid", "iss or sub is not the client_id");
    if (claims.aud !== hosts.issuer) refuse("client_assertion.aud", `aud is ${JSON.stringify(claims.aud)}`);
    const iat = Number(claims.iat);
    const exp = Number(claims.exp);
    if (!Number.isFinite(iat) || !Number.isFinite(exp) || exp - iat > MAX_ASSERTION_LIFETIME_S) {
      refuse("client_assertion.lifetime", `lasts ${exp - iat} s`);
    }
    if (exp <= nowS() || Math.abs(iat - nowS()) > PROOF_IAT_WINDOW_S) refuse("client_assertion.lifetime", "outside its lifetime");
    const jti = typeof claims.jti === "string" ? claims.jti : "";
    const seenUntil = assertionJtis.get(jti);
    if (jti === "" || (seenUntil !== undefined && nowS() <= seenUntil)) refuse("client_assertion.jti_reused", "a client assertion jti arrived twice");
    assertionJtis.set(jti, exp + JTI_GRACE_S);
    return clientId;
  }

  function nonceChallenge(kind: "token" | "resource"): MockResponse {
    if (kind === "token") return oauthError(400, "use_dpop_nonce", { "dpop-nonce": nonce });
    return json(401, { error: "use_dpop_nonce" }, {
      "www-authenticate": "DPoP error=\"use_dpop_nonce\", algs=\"ES256\"",
      "dpop-nonce": nonce,
    });
  }

  async function verifyProof(
    inbound: Inbound,
    input: { kind: "token" | "resource"; accessToken?: string; requireNonce: boolean },
  ): Promise<string | null> {
    const proof = inbound.headers.dpop;
    if (proof === undefined) return null;
    const refuse = (id: ViolationId, detail: string): never => {
      violate(id, inbound.index, detail);
      throw new Rejection(input.kind === "token"
        ? oauthError(400, "invalid_dpop_proof")
        : json(401, { error: "invalid_token" }, { "www-authenticate": "DPoP error=\"invalid_token\"" }));
    };
    let header: Json;
    let claims: Json;
    try {
      header = decodeProtectedHeader(proof) as Json;
      claims = decodeJwt(proof) as Json;
    }
    catch {
      return refuse("dpop.invalid", "the proof is not a JWT");
    }
    const jwk = isObject(header.jwk) ? header.jwk : undefined;
    if (header.typ !== "dpop+jwt" || header.alg !== "ES256" || !jwk) return refuse("dpop.invalid", "typ, alg or jwk is wrong");
    if (PRIVATE_JWK_MEMBERS.some((member) => member in jwk)) refuse("dpop.invalid", "the proof jwk has a private member");
    try {
      await compactVerify(proof, await importJWK(jwk as JWK, "ES256"), { algorithms: ["ES256"] });
    }
    catch {
      return refuse("dpop.invalid", "the proof signature fails");
    }
    if (claims.htm !== inbound.method) refuse("dpop.invalid", `htm is ${String(claims.htm)}`);
    if (claims.htu !== `${inbound.url.origin}${inbound.url.pathname}`) refuse("dpop.invalid", `htu is ${String(claims.htu)}`);
    if (!(Math.abs(Number(claims.iat) - nowS()) <= PROOF_IAT_WINDOW_S)) refuse("dpop.invalid", "iat is outside the window");
    const jti = typeof claims.jti === "string" ? claims.jti : "";
    if (jti === "" || proofJtis.has(jti)) refuse("dpop.jti_reused", "a proof jti arrived twice");
    proofJtis.add(jti);
    if (input.accessToken !== undefined && claims.ath !== sha256(input.accessToken)) refuse("dpop.ath", "ath is missing or wrong");
    if (input.requireNonce && claims.nonce !== nonce) throw new Rejection(nonceChallenge(input.kind));
    return calculateJwkThumbprint(jwk as JWK, "sha256");
  }

  function readRequest(inbound: Inbound, params: URLSearchParams, jkt: string | null): AuthorizationRequest {
    const prompt = broken("missing_prompt_consent") ? null : params.get("prompt");
    const request: AuthorizationRequest = {
      clientId: params.get("client_id") ?? "",
      redirectUri: params.get("redirect_uri") ?? "",
      scope: params.get("scope") ?? "",
      state: params.get("state") ?? "",
      codeChallenge: params.get("code_challenge") ?? "",
      codeChallengeMethod: params.get("code_challenge_method") ?? "",
      prompt,
      jkt: jkt ?? params.get("dpop_jkt"),
    };
    if (request.scope.trim() === "") violate("authorize.scope_missing", inbound.index, "no scope");
    if (request.codeChallenge === "" || request.codeChallengeMethod !== "S256") violate("authorize.pkce", inbound.index, "no S256 code_challenge");
    if (prompt !== "consent" && !broken("missing_prompt_consent")) violate("authorize.prompt_missing", inbound.index, "no prompt=consent");
    return request;
  }

  async function par(inbound: Inbound): Promise<MockResponse> {
    counts.par++;
    if (inbound.method !== "POST") return oauthError(405, "invalid_request");
    const form = new URLSearchParams(inbound.body ?? "");
    const clientId = await verifyAssertion(inbound, form);
    const jkt = knobs.dpop === "off" ? null : await verifyProof(inbound, { kind: "token", requireNonce: knobs.dpop === "nonce" });
    if (form.get("client_id") !== clientId || form.get("response_type") !== "code") return oauthError(400, "invalid_request");
    const request = readRequest(inbound, form, jkt);
    const requestUri = `${REQUEST_URI_PREFIX}${random()}`;
    pushed.set(requestUri, { request, expiresAt: clock.now() + REQUEST_URI_LIFETIME_S * 1_000 });
    return json(201, { request_uri: requestUri, expires_in: REQUEST_URI_LIFETIME_S }, { "cache-control": "no-store" });
  }

  function back(request: AuthorizationRequest, fields: Record<string, string>): MockResponse {
    const location = new URL(request.redirectUri);
    for (const [name, value] of Object.entries({ ...fields, state: request.state, iss: issuedIss() })) location.searchParams.set(name, value);
    return redirect(location.href);
  }

  async function authorizePage(inbound: Inbound): Promise<MockResponse> {
    const query = inbound.url.searchParams;
    const requestUri = query.get("request_uri");
    let request: AuthorizationRequest;
    if (requestUri !== null) {
      const entry = pushed.get(requestUri);
      if (!entry || entry.expiresAt < clock.now() || entry.request.clientId !== query.get("client_id")) {
        return html(400, "<h1>This sign-in request has expired.</h1>");
      }
      request = entry.request;
    }
    else {
      if (knobs.par === "required") {
        violate("authorize.par_required", inbound.index, "opened without request_uri while PAR is required");
        return html(400, "<h1>This Company needs a pushed authorization request.</h1>");
      }
      request = readRequest(inbound, query, null);
    }

    const agent = await clientMetadata(request.clientId);
    if (!agent) return html(400, "<h1>Unknown client.</h1>");
    const registered = broken("redirect_uri_mismatch")
      ? [UNREGISTERED_REDIRECT_URI]
      : Array.isArray(agent.metadata.redirect_uris) ? agent.metadata.redirect_uris : [];
    if (!registered.includes(request.redirectUri)) {
      if (!broken("redirect_uri_mismatch")) violate("authorize.redirect_uri", inbound.index, "redirect_uri is not registered");
      return html(400, "<h1>The redirect address is not registered for this client.</h1>");
    }
    if (request.prompt !== "consent" || request.codeChallenge === "" || request.codeChallengeMethod !== "S256" || request.scope === "") {
      return back(request, { error: "invalid_request" });
    }

    const ticket = random();
    tickets.set(ticket, request);
    const name = typeof agent.metadata.client_name === "string" ? agent.metadata.client_name : request.clientId;
    const scopes = request.scope.split(" ").map((scope) => `<li>${escapeHtml(scope)}</li>`).join("");
    const button = (decision: string, label: string) =>
      `<button type="submit" name="decision" value="${decision}">${label}</button>`;
    return html(200, `<!doctype html><html><head><meta charset="utf-8"><title>Sign in to ${escapeHtml(hosts.company)}</title></head><body>
<h1>${escapeHtml(name)} asks to use your account</h1>
<p>Continue only if you just asked ${escapeHtml(name)} to sign in.</p>
<ul>${scopes}</ul>
<form method="post" action="${escapeHtml(endpoints.authorization)}">
<input type="hidden" name="ticket" value="${ticket}">
${button("approve_personal", "Approve as personal")}
${button("approve_business", "Approve as business")}
${button("deny", "Deny")}
</form></body></html>`);
  }

  function decide(inbound: Inbound): MockResponse {
    const form = new URLSearchParams(inbound.body ?? "");
    const request = tickets.get(form.get("ticket") ?? "");
    if (!request) return html(400, "<h1>This sign-in page has expired.</h1>");
    tickets.delete(form.get("ticket")!);
    const decision = form.get("decision");
    if (decision === "deny") return back(request, { error: "access_denied" });
    if (decision !== "approve_personal" && decision !== "approve_business") return html(400, "<h1>Choose an answer.</h1>");
    const requested = request.scope.split(" ").filter((scope) => scope !== "");
    const grant = form.get("grant");
    const scopes = grant === null ? requested : grant.split(" ").filter((scope) => requested.includes(scope));
    const code = `${TOKEN_PREFIXES.code}${random()}`;
    codes.set(code, {
      request,
      scopes,
      account: decision === "approve_personal" ? "personal" : "business",
      issuedAt: clock.now(),
      used: false,
      lineages: [],
    });
    return back(request, { code });
  }

  function issue(lineage: Lineage, refreshToken: "new" | "rotate" | "keep") {
    const accessToken = `${TOKEN_PREFIXES.access}${random()}`;
    accessTokens.set(accessToken, { lineage, expiresAt: clock.now() + knobs.accessTokenTtlSeconds * 1_000 });
    if (refreshToken === "rotate") {
      lineage.rotated.add(lineage.refreshToken);
      lineage.refreshToken = `${TOKEN_PREFIXES.refresh}${random()}`;
      lineages.set(lineage.refreshToken, lineage);
    }
    return json(200, {
      access_token: accessToken,
      token_type: lineage.jkt === null ? "Bearer" : "DPoP",
      expires_in: knobs.accessTokenTtlSeconds,
      ...(refreshToken === "keep" ? {} : { refresh_token: lineage.refreshToken }),
      scope: lineage.scopes.join(" "),
    }, { "cache-control": "no-store" });
  }

  function revokeLineage(lineage: Lineage) {
    lineage.revoked = true;
    for (const [token, entry] of accessTokens) if (entry.lineage === lineage) accessTokens.delete(token);
  }

  async function exchange(inbound: Inbound, form: URLSearchParams, clientId: string, jkt: string | null): Promise<MockResponse> {
    const code = codes.get(form.get("code") ?? "");
    if (!code) return oauthError(400, "invalid_grant");
    if (code.used) {
      counts.replays++;
      violate("code.replayed", inbound.index, "an authorization code arrived twice");
      for (const lineage of code.lineages) revokeLineage(lineage);
      return oauthError(400, "invalid_grant");
    }
    code.used = true;
    if (clock.now() - code.issuedAt > CODE_LIFETIME_MS || code.request.clientId !== clientId) return oauthError(400, "invalid_grant");
    if (form.get("redirect_uri") !== code.request.redirectUri) {
      violate("token.redirect_uri", inbound.index, "redirect_uri differs from the authorization request");
      return oauthError(400, "invalid_grant");
    }
    if (sha256(form.get("code_verifier") ?? "") !== code.request.codeChallenge) {
      violate("token.pkce_mismatch", inbound.index, "the code_verifier does not match");
      return oauthError(400, "invalid_grant");
    }
    if (code.request.jkt !== null && code.request.jkt !== jkt) return oauthError(400, "invalid_dpop_proof");
    const lineage: Lineage = {
      id: random(),
      account: code.account,
      scopes: code.scopes,
      jkt,
      refreshToken: `${TOKEN_PREFIXES.refresh}${random()}`,
      rotated: new Set(),
      revoked: false,
      swapped: false,
    };
    lineages.set(lineage.refreshToken, lineage);
    code.lineages.push(lineage);
    return issue(lineage, "new");
  }

  function refresh(inbound: Inbound, form: URLSearchParams, jkt: string | null): MockResponse {
    counts.refresh++;
    const presented = form.get("refresh_token") ?? "";
    const lineage = lineages.get(presented);
    if (!lineage || lineage.revoked) return oauthError(400, "invalid_grant");
    if (lineage.rotated.has(presented)) {
      violate("refresh.reused", inbound.index, "a rotated refresh token arrived again");
      if (knobs.reuseDetection) revokeLineage(lineage);
      return oauthError(400, "invalid_grant");
    }
    if (lineage.jkt !== null && lineage.jkt !== jkt) {
      if (!lineage.swapped) violate("refresh.key_changed", inbound.index, "the refresh proof key is not the lineage's");
      return oauthError(400, "invalid_grant");
    }
    return issue(lineage, knobs.rotateRefreshTokens ? "rotate" : "keep");
  }

  async function token(inbound: Inbound): Promise<MockResponse> {
    counts.token++;
    if (inbound.method !== "POST") return oauthError(405, "invalid_request");
    if (knobs.tokenDelayMs > 0) await clock.sleep(knobs.tokenDelayMs);
    if (knobs.tokenDown) return oauthError(503, "temporarily_unavailable");
    const form = new URLSearchParams(inbound.body ?? "");
    const clientId = await verifyAssertion(inbound, form);
    const forced = broken("replayed_assertion_jti") && !forcedNonceUsed;
    let jkt: string | null = null;
    if (knobs.dpop !== "off") {
      try {
        jkt = await verifyProof(inbound, { kind: "token", requireNonce: knobs.dpop === "nonce" || forced });
      }
      finally {
        if (forced && inbound.headers.dpop !== undefined) forcedNonceUsed = true;
      }
    }
    const grantType = form.get("grant_type");
    if (grantType === "authorization_code") return exchange(inbound, form, clientId, jkt);
    if (grantType === "refresh_token") return refresh(inbound, form, jkt);
    return oauthError(400, "unsupported_grant_type");
  }

  async function revoke(inbound: Inbound): Promise<MockResponse> {
    counts.revoke++;
    if (inbound.method !== "POST") return oauthError(405, "invalid_request");
    if (knobs.revokeDown) return oauthError(503, "temporarily_unavailable");
    const form = new URLSearchParams(inbound.body ?? "");
    await verifyAssertion(inbound, form);
    if (inbound.headers.dpop !== undefined) violate("revoke.dpop_proof", inbound.index, "a revocation carries a DPoP proof");
    if (form.get("token_type_hint") !== "refresh_token") violate("revoke.hint", inbound.index, "no token_type_hint=refresh_token");
    const lineage = lineages.get(form.get("token") ?? "");
    if (lineage) revokeLineage(lineage);
    return { kind: "answer", status: 200, headers: { "cache-control": "no-store" }, body: "" };
  }

  async function guarded(run: () => Promise<MockResponse>): Promise<MockResponse> {
    try {
      return await run();
    }
    catch (error) {
      if (error instanceof Rejection) return error.response;
      throw error;
    }
  }

  async function call(method: "GET" | "POST", url: string, body?: string) {
    const answer = await mock.transport(new URL(url), {
      method,
      headers: body === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: new AbortController().signal,
      addressAllowed: () => true,
      onConnect: () => {},
    });
    return { status: answer.status, location: answer.headers.get("location"), text: await readText(answer.body) };
  }

  return {
    counts: () => ({ ...counts }),

    async approve(authorizationUrl, choice) {
      const page = await call("GET", authorizationUrl);
      if (page.location !== null) return page.location;
      const ticket = /name="ticket" value="([^"]+)"/.exec(page.text)?.[1];
      if (page.status !== 200 || ticket === undefined) throw new Error(`the Mock sign-in page answered ${page.status}`);
      const form = new URLSearchParams({ ticket, decision: choice.decision === "deny" ? "deny" : `approve_${choice.account}` });
      if (choice.decision === "approve" && choice.grant) form.set("grant", choice.grant.join(" "));
      const decided = await call("POST", endpoints.authorization, form.toString());
      if (decided.location === null) throw new Error(`the Mock decision answered ${decided.status}`);
      return decided.location;
    },

    swapDpopKeyFor(refreshToken) {
      const lineage = lineages.get(refreshToken);
      if (!lineage) throw new Error("the Mock does not know this refresh token");
      lineage.jkt = `swapped_${random()}`;
      lineage.swapped = true;
    },

    liveRefreshTokens: () => [...new Set(lineages.values())]
      .filter((lineage) => !lineage.revoked)
      .map((lineage) => lineage.refreshToken),

    isRevoked: (refreshToken) => lineages.get(refreshToken)?.revoked ?? false,

    handle(inbound) {
      const kind = route(inbound.url);
      if (kind === undefined) return undefined;
      if (kind === "par") return guarded(() => par(inbound));
      if (kind === "token") return guarded(() => token(inbound));
      if (kind === "revoke") return guarded(() => revoke(inbound));
      return guarded(async () => (inbound.method === "POST" ? decide(inbound) : authorizePage(inbound)));
    },

    async checkAccess(inbound) {
      const authorization = inbound.headers.authorization;
      if (authorization === undefined) return { ok: true, access: null };
      const match = /^(\S+)\s+(\S+)$/.exec(authorization);
      const scheme = match?.[1] ?? "";
      const accessToken = match?.[2] ?? "";
      const entry = accessTokens.get(accessToken);
      const invalid = (): AccessCheck => ({
        ok: false,
        response: json(401, { error: "invalid_token" }, { "www-authenticate": `${scheme === "DPoP" ? "DPoP" : "Bearer"} error="invalid_token"` }),
      });
      if (!entry || entry.lineage.revoked || entry.expiresAt <= clock.now()) return invalid();
      const bound = entry.lineage.jkt !== null;
      if (scheme !== (bound ? "DPoP" : "Bearer")) {
        violate("resource.scheme", inbound.index, `${scheme} for a ${bound ? "bound" : "Bearer"} token`);
        return invalid();
      }
      if (bound) {
        if (inbound.headers.dpop === undefined) {
          violate("dpop.invalid", inbound.index, "a bound token without a proof");
          return invalid();
        }
        try {
          const jkt = await verifyProof(inbound, { kind: "resource", accessToken, requireNonce: knobs.dpop === "nonce" });
          if (jkt !== entry.lineage.jkt) return invalid();
        }
        catch (error) {
          if (error instanceof Rejection) return { ok: false, response: error.response };
          throw error;
        }
      }
      return { ok: true, access: { account: entry.lineage.account, scopes: entry.lineage.scopes, lineage: entry.lineage.id } };
    },

    sessionAccount(inbound, sid, access) {
      if (access === null) return undefined;
      const seen = sessionAccounts.get(sid);
      if (seen !== undefined && seen !== access.account) {
        violate("session.two_accounts", inbound.index, `${seen} then ${access.account} in one Session`);
        return json(400, { error: "session_ended" }, { "cache-control": "no-store" });
      }
      sessionAccounts.set(sid, access.account);
      return undefined;
    },

    sessionCarriesAth(inbound) {
      const accessToken = /^\S+\s+(\S+)$/.exec(inbound.headers.authorization ?? "")?.[1];
      const session = inbound.headers["poppy-session"];
      if (accessToken === undefined || session === undefined) return false;
      try {
        return decodeJwt(session).ath === sha256(accessToken);
      }
      catch {
        return false;
      }
    },

    challengeHeader(scope) {
      const bearer = `Bearer scope="${scope}"`;
      return knobs.dpop === "off" ? bearer : `${bearer}, DPoP scope="${scope}", algs="ES256"`;
    },
  };
}

export function grantsScope(access: MockAccess | null, scope: string): boolean {
  return access !== null && access.scopes.includes(scope);
}
