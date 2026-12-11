import { agent } from "../../../shared/agent";
import { poppyConfig } from "./config";
import type { PoppyConfig } from "./config";
import { rootSigner } from "./signer";

export type ClientMetadata = {
  client_id: string;
  client_name: string;
  jwks_uri: string;
  redirect_uris: [string];
  token_endpoint_auth_method: "private_key_jwt";
};

export type IdentityResponse = {
  status: 200 | 404;
  headers: Record<string, string>;
  body: string;
};

export function clientMetadata(config: PoppyConfig): ClientMetadata {
  return {
    client_id: config.clientId,
    client_name: agent.name,
    jwks_uri: config.jwksUri,
    redirect_uris: [config.redirectUri],
    token_endpoint_auth_method: "private_key_jwt",
  };
}

export async function guardIdentityOrigin(requestOrigin: string): Promise<PoppyConfig | undefined> {
  const config = await poppyConfig();
  return config && requestOrigin === config.identityOrigin ? config : undefined;
}

const notFound = (): IdentityResponse => ({ status: 404, headers: { "cache-control": "no-store" }, body: "" });

export async function poppyIdentityResponse(document: "agent" | "jwks", requestOrigin: string): Promise<IdentityResponse> {
  const config = await guardIdentityOrigin(requestOrigin);
  const signer = config && await rootSigner();
  if (!config || !signer) return notFound();
  const body = document === "agent" ? clientMetadata(config) : await signer.publicJwks();
  return {
    status: 200,
    headers: {
      "content-type": "application/json",
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
    },
    body: JSON.stringify(body),
  };
}
