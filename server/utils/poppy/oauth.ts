import type { PoppyDeps } from "./deps";
import { companyRequest, retryAfterMs } from "./engine";
import type { CompanyAnswer, WireStep } from "./engine";
import type { SignInMetadata } from "./sign-in";

export const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
export const OAUTH_TIMEOUT_MS = 15_000;
export const LONGEST_OAUTH_RETRY_AFTER_MS = 10_000;

export type OAuthTarget = SignInMetadata & { company: string; userId: string | null };

export type AuthorizationParams = { scope: string; state: string; codeChallenge: string };

export type TokenResponse = {
  accessToken: string;
  tokenType: "Bearer" | "DPoP";
  expiresIn: number | null;
  refreshToken: string | null;
  scope: string[] | null;
};

export type OAuthResult<T> = { ok: true; value: T } | { ok: false; error: string };

type FormAnswer = { status: number; json: Record<string, unknown> } | { status: null };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function clientAssertion(deps: PoppyDeps, issuer: string): Promise<string> {
  return deps.signer.signClientAssertion({ audience: issuer, now: Math.floor(deps.now() / 1000) });
}

export function authorizationFields(deps: PoppyDeps, params: AuthorizationParams): Record<string, string> {
  return {
    response_type: "code",
    client_id: deps.config.clientId,
    redirect_uri: deps.config.redirectUri,
    scope: params.scope,
    state: params.state,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
    prompt: "consent",
  };
}

function parseBody(body: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(body);
    return isObject(parsed) ? parsed : {};
  }
  catch {
    return {};
  }
}

function resendable(deps: PoppyDeps, answer: CompanyAnswer): number | undefined {
  if (answer.type !== "answered") return undefined;
  if (answer.status === 400 || answer.status === 401) {
    return parseBody(answer.body).error === "use_dpop_nonce" && answer.headers.get("dpop-nonce") !== null ? 0 : undefined;
  }
  if (answer.status !== 429) return undefined;
  const waitMs = retryAfterMs(answer.headers.get("retry-after"), deps.now());
  return waitMs !== undefined && waitMs <= LONGEST_OAUTH_RETRY_AFTER_MS ? waitMs : undefined;
}

async function sendForm(
  deps: PoppyDeps,
  target: OAuthTarget,
  request: { step: WireStep; endpoint: string; fields: Record<string, string>; dpopKeyId: string | null },
): Promise<FormAnswer> {
  const proofKey = target.dpop ? request.dpopKeyId : null;
  for (let attempt = 0; ; attempt++) {
    const form = new URLSearchParams({
      ...request.fields,
      client_id: deps.config.clientId,
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      client_assertion: await clientAssertion(deps, target.issuer),
    });
    const answer = await companyRequest(deps, {
      step: request.step,
      method: "POST",
      url: { base: request.endpoint },
      headers: { "content-type": "application/x-www-form-urlencoded", "accept": "application/json" },
      body: form.toString(),
      resend: "never",
      timeoutMs: OAUTH_TIMEOUT_MS,
      company: target.company,
      userId: target.userId,
      ...(proofKey === null ? {} : { dpopKeyId: proofKey }),
    });
    const waitMs = attempt === 0 ? resendable(deps, answer) : undefined;
    if (waitMs !== undefined) {
      if (waitMs > 0) await deps.sleep(waitMs);
      continue;
    }
    if (answer.type !== "answered") return { status: null };
    return { status: answer.status, json: parseBody(answer.body) };
  }
}

function failure(answer: FormAnswer): { ok: false; error: string } {
  if (answer.status === null) return { ok: false, error: "unreachable" };
  if (typeof answer.json.error === "string" && answer.json.error !== "") return { ok: false, error: answer.json.error };
  return { ok: false, error: answer.status >= 500 ? "unreachable" : "invalid_response" };
}

function readTokens(json: Record<string, unknown>, proved: boolean, needsRefreshToken: boolean): OAuthResult<TokenResponse> {
  const invalid = { ok: false, error: "invalid_response" } as const;
  const { access_token: accessToken, token_type: rawType, expires_in: expiresIn, refresh_token: refreshToken, scope } = json;
  if (typeof accessToken !== "string" || accessToken === "" || typeof rawType !== "string") return invalid;
  const lowered = rawType.toLowerCase();
  const tokenType = lowered === "bearer" ? "Bearer" : lowered === "dpop" ? "DPoP" : undefined;
  if (tokenType === undefined || (tokenType === "DPoP" && !proved)) return invalid;
  if (refreshToken !== undefined && (typeof refreshToken !== "string" || refreshToken === "")) return invalid;
  if (needsRefreshToken && refreshToken === undefined) return invalid;
  if (scope !== undefined && typeof scope !== "string") return invalid;
  return {
    ok: true,
    value: {
      accessToken,
      tokenType,
      expiresIn: typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : null,
      refreshToken: refreshToken ?? null,
      scope: scope === undefined ? null : scope.split(" ").filter((entry) => entry !== ""),
    },
  };
}

export async function pushAuthorizationRequest(
  deps: PoppyDeps,
  meta: OAuthTarget,
  params: AuthorizationParams,
  dpopKeyId: string | null,
): Promise<OAuthResult<{ requestUri: string; expiresIn: number }>> {
  if (meta.parEndpoint === null) return { ok: false, error: "invalid_response" };
  const answer = await sendForm(deps, meta, { step: "oauth_par", endpoint: meta.parEndpoint, fields: authorizationFields(deps, params), dpopKeyId });
  if (answer.status !== 200 && answer.status !== 201) return failure(answer);
  const { request_uri: requestUri, expires_in: expiresIn } = answer.json;
  if (typeof requestUri !== "string" || requestUri === "" || typeof expiresIn !== "number" || !(expiresIn > 0)) {
    return { ok: false, error: "invalid_response" };
  }
  return { ok: true, value: { requestUri, expiresIn } };
}

export async function exchangeCode(
  deps: PoppyDeps,
  meta: OAuthTarget,
  input: { code: string; codeVerifier: string; dpopKeyId: string | null },
): Promise<OAuthResult<TokenResponse>> {
  const answer = await sendForm(deps, meta, {
    step: "oauth_token",
    endpoint: meta.tokenEndpoint,
    fields: { grant_type: "authorization_code", code: input.code, redirect_uri: deps.config.redirectUri, code_verifier: input.codeVerifier },
    dpopKeyId: input.dpopKeyId,
  });
  if (answer.status !== 200) return failure(answer);
  return readTokens(answer.json, meta.dpop && input.dpopKeyId !== null, true);
}

export async function refreshGrant(
  deps: PoppyDeps,
  meta: OAuthTarget,
  input: { refreshToken: string; dpopKeyId: string | null },
): Promise<OAuthResult<TokenResponse>> {
  const answer = await sendForm(deps, meta, {
    step: "oauth_token",
    endpoint: meta.tokenEndpoint,
    fields: { grant_type: "refresh_token", refresh_token: input.refreshToken },
    dpopKeyId: input.dpopKeyId,
  });
  if (answer.status !== 200) return failure(answer);
  return readTokens(answer.json, meta.dpop && input.dpopKeyId !== null, false);
}

export async function revokeRefreshToken(
  deps: PoppyDeps,
  meta: OAuthTarget,
  refreshToken: string,
): Promise<"revoked" | "not_revoked"> {
  const answer = await sendForm(deps, meta, {
    step: "oauth_revoke",
    endpoint: meta.revocationEndpoint,
    fields: { token: refreshToken, token_type_hint: "refresh_token" },
    dpopKeyId: null,
  });
  if (answer.status === 200) return "revoked";
  const error = answer.status === null ? null : answer.json.error;
  return error === "invalid_token" || error === "invalid_grant" ? "revoked" : "not_revoked";
}
