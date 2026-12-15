import type { PoppySignInErrorCode } from "../../../shared/types/poppy";
import type { CompanyRow } from "../../db/schema/poppy";

export type SignInFollowUp = { key: string; tool: "poppy_api_call" | "poppy_message"; sentAt: string | null };

export type SignInMetadata = {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  parEndpoint: string | null;
  parRequired: boolean;
  dpop: boolean;
  scopesSupported: string[] | null;
};

export const DPOP_ALG = "ES256";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringList = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : null;

function endpoint(issuer: URL, value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  }
  catch {
    return null;
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") return null;
  const secure = url.protocol === "https:" || (url.protocol === issuer.protocol && url.origin === issuer.origin);
  return secure ? url.href : null;
}

export function readSignInMetadata(company: CompanyRow): SignInMetadata | { refused: PoppySignInErrorCode } {
  const unsupported = { refused: "sign_in_unsupported" } as const;
  const auth = company.document.auth;
  if (isObject(auth) && auth.disabled === true) return unsupported;
  const issuer = company.metadata?.issuer ?? null;
  const metadata = company.metadata?.issuerMetadata ?? null;
  if (issuer === null || metadata === null || metadata.issuer !== issuer) return unsupported;
  const issuerUrl = new URL(issuer);

  const grants = stringList(metadata.grant_types_supported) ?? [];
  if (!grants.includes("authorization_code") || !grants.includes("refresh_token")) return unsupported;
  const authorizationEndpoint = endpoint(issuerUrl, metadata.authorization_endpoint);
  const tokenEndpoint = endpoint(issuerUrl, metadata.token_endpoint);
  const revocationEndpoint = endpoint(issuerUrl, metadata.revocation_endpoint);
  if (!authorizationEndpoint || !tokenEndpoint || !revocationEndpoint) return unsupported;
  const parEndpoint = endpoint(issuerUrl, metadata.pushed_authorization_request_endpoint);
  const parRequired = metadata.require_pushed_authorization_requests === true;
  if (parRequired && parEndpoint === null) return unsupported;

  const issuerScopes = stringList(metadata.scopes_supported);
  const resourceScopes = stringList(company.metadata?.protectedResourceMetadata?.scopes_supported);
  const scopesSupported = issuerScopes === null && resourceScopes === null
    ? null
    : [...new Set([...(issuerScopes ?? []), ...(resourceScopes ?? [])])];

  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    revocationEndpoint,
    parEndpoint,
    parRequired,
    dpop: (stringList(metadata.dpop_signing_alg_values_supported) ?? []).includes(DPOP_ALG),
    scopesSupported,
  };
}

export function unknownScopes(meta: SignInMetadata, scopes: readonly string[]): string[] {
  if (meta.scopesSupported === null) return [];
  return scopes.filter((scope) => !meta.scopesSupported!.includes(scope));
}
