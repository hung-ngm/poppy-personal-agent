import type { MockKnobs } from "./knobs.ts";

export const DEFAULT_ORIGIN = "https://mock.test";
export const OTHER_COMPANY_HOSTS = ["other.test", "evil.test"] as const;
export const MOCK_COMPANY_NAME = "Mock Company";
export const OVERSIZED_BYTES = 150_000;
export const UPLOAD_PATH = "/uploads/poppy.json";
export const WELL_KNOWN_POPPY = "/.well-known/poppy.json";
export const WELL_KNOWN_PRM = "/.well-known/oauth-protected-resource";
const WELL_KNOWN_AS = "/.well-known/oauth-authorization-server";
export const OPENAPI_PATH = "/openapi.json";

export const DEFAULT_APIS = [
  { type: "openapi", url: OPENAPI_PATH, description: "Shop API: search products, add them to the cart, read orders." },
  { type: "mcp", url: "/mcp", description: "The same shop as an MCP server." },
];

export type MockHosts = {
  origin: string;
  scheme: string;
  company: string;
  www: string;
  api: string;
  cdn: string;
  auth: string;
  issuer: string;
  issuerMetadataPath: string;
  conversationEndpoint: string;
  internalEndpoint: string;
};

export type MockResponse =
  | { kind: "answer"; status: number; headers: Record<string, string>; body: string }
  | { kind: "timeout" }
  | { kind: "reset" };

export function mockHosts(origin: string): MockHosts {
  const url = new URL(origin);
  if (origin === DEFAULT_ORIGIN) {
    return {
      origin,
      scheme: "https:",
      company: "mock.test",
      www: "www.mock.test",
      api: "api.mock.test",
      cdn: "cdn.mock.test",
      auth: "auth.mock.test",
      issuer: "https://auth.mock.test",
      issuerMetadataPath: WELL_KNOWN_AS,
      conversationEndpoint: "https://api.mock.test/poppy/conversations",
      internalEndpoint: "https://internal.test/poppy/conversations",
    };
  }
  return {
    origin: url.origin,
    scheme: url.protocol,
    company: url.host,
    www: url.host,
    api: url.host,
    cdn: url.host,
    auth: url.host,
    issuer: `${url.origin}/issuer`,
    issuerMetadataPath: `${WELL_KNOWN_AS}/issuer`,
    conversationEndpoint: `${url.origin}/poppy/conversations`,
    internalEndpoint: "https://internal.test/poppy/conversations",
  };
}

export const MOCK_SCOPES = ["orders:read", "orders:write"] as const;

export type AuthEndpoints = { authorization: string; token: string; revocation: string; par: string };

export function authEndpoints(hosts: MockHosts): AuthEndpoints {
  const base = hosts.issuer.replace(/\/+$/, "");
  return {
    authorization: `${base}/oauth/authorize`,
    token: `${base}/oauth/token`,
    revocation: `${base}/oauth/revoke`,
    par: `${base}/oauth/par`,
  };
}

export function json(status: number, value: unknown, headers: Record<string, string> = {}): MockResponse {
  return { kind: "answer", status, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(value) };
}

function redirect(location: string): MockResponse {
  return { kind: "answer", status: 302, headers: { location }, body: "" };
}

const notFound = (): MockResponse => json(404, { error: "not_found" });

export function poppyDocument(knobs: MockKnobs, hosts: MockHosts, servedHost: string): Record<string, unknown> {
  const { protocol_version, supported_versions } = knobs.versions;
  return {
    protocol_version,
    ...(supported_versions ? { supported_versions } : {}),
    organization: { name: knobs.profile?.organizationName ?? MOCK_COMPANY_NAME, domain: knobs.domainMismatch ? "elsewhere.test" : servedHost },
    ...(knobs.issuer ? { auth: { issuer: hosts.issuer, ...(knobs.authDisabled ? { disabled: true } : {}) } } : {}),
    agent: {
      protocols: [
        { type: "a2a", endpoint: `${hosts.scheme}//${hosts.api}/a2a`, description: knobs.profile?.protocolDescriptions?.a2a ?? "Another protocol" },
        {
          type: "poppy",
          endpoint: knobs.endpointOnInternalHost ? hosts.internalEndpoint : hosts.conversationEndpoint,
          description: knobs.profile?.protocolDescriptions?.poppy ?? "Questions about our products",
        },
      ],
    },
    apis: (knobs.profile?.apis ?? DEFAULT_APIS).map((api) => ({ ...api, url: `${hosts.scheme}//${hosts.api}${api.url}` })),
    extensions: {
      "example.com/gift-wrap": [{ version: "1", endpoint: `${hosts.scheme}//${hosts.api}/gift-wrap` }],
      ...(knobs.operations ? { operations: [{ version: "3" }] } : {}),
      ...(knobs.links ? { links: [{ version: "1" }] } : {}),
      ...(knobs.disclosures ? { disclosures: [{ version: "1" }] } : {}),
    },
    unknown_field: { ignored: true },
  };
}

function documentResponse(knobs: MockKnobs, hosts: MockHosts, servedHost: string, document = poppyDocument(knobs, hosts, servedHost)): MockResponse {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (knobs.cacheControl !== null) headers["cache-control"] = knobs.cacheControl;
  if (knobs.oversizedPoppyJson) document = { ...document, padding: "x".repeat(OVERSIZED_BYTES) };
  let body = JSON.stringify(document);
  if (knobs.duplicateMembers) body = `{"organization":{"name":"Shadow","domain":"elsewhere.test"},${body.slice(1)}`;
  return { kind: "answer", status: 200, headers, body };
}

function protectedResource(knobs: MockKnobs, hosts: MockHosts, servedHost: string): MockResponse {
  if (knobs.prmStatus === "timeout") return { kind: "timeout" };
  const status = knobs.prmStatus ?? (knobs.issuer ? 200 : 404);
  if (status === 404) return notFound();
  if (status !== 200) return json(status, { error: "server_error" });
  return json(200, {
    resource: `${hosts.scheme}//${servedHost}`,
    authorization_servers: knobs.issuer ? [hosts.issuer] : [],
    scopes_supported: [...MOCK_SCOPES],
  });
}

function issuerMetadata(knobs: MockKnobs, hosts: MockHosts): MockResponse {
  const listed = [...new Set([hosts.company, hosts.www])].map((host) => `${hosts.scheme}//${host}`);
  const endpoints = authEndpoints(hosts);
  const grants = knobs.authorizationCodeGrant ? ["authorization_code", "refresh_token"] : ["refresh_token"];
  return json(200, {
    issuer: hosts.issuer,
    authorization_endpoint: endpoints.authorization,
    token_endpoint: endpoints.token,
    revocation_endpoint: endpoints.revocation,
    ...(knobs.par === "off" ? {} : { pushed_authorization_request_endpoint: endpoints.par }),
    ...(knobs.par === "required" ? { require_pushed_authorization_requests: true } : {}),
    ...(knobs.dpop === "off" ? {} : { dpop_signing_alg_values_supported: ["ES256"] }),
    grant_types_supported: grants,
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["private_key_jwt"],
    token_endpoint_auth_signing_alg_values_supported: ["ES256"],
    scopes_supported: [...MOCK_SCOPES],
    protected_resources: knobs.issuerNotListing ? ["https://elsewhere.test"] : listed,
  });
}

function otherCompany(host: string, path: string): MockResponse {
  if (path !== WELL_KNOWN_POPPY) return notFound();
  return json(200, {
    protocol_version: "1.0",
    organization: { name: `Company at ${host}`, domain: host },
    agent: { protocols: [{ type: "poppy", endpoint: `https://${host}/poppy/conversations`, description: "Anything" }] },
  });
}

export function discoveryResponse(knobs: MockKnobs, hosts: MockHosts, url: URL): MockResponse | undefined {
  const { host, pathname } = url;
  if ((OTHER_COMPANY_HOSTS as readonly string[]).includes(host)) return otherCompany(host, pathname);

  for (const [version, documentUrl] of Object.entries(knobs.versions.supported_versions ?? {})) {
    if (url.href === documentUrl) {
      const document: Record<string, unknown> = { ...poppyDocument(knobs, hosts, host), protocol_version: version };
      delete document.supported_versions;
      return documentResponse(knobs, hosts, host, document);
    }
  }

  const companyHost = host === hosts.company || host === hosts.www;
  if (companyHost && pathname === WELL_KNOWN_POPPY) {
    if (host === hosts.company && hosts.company !== hosts.www) {
      if (knobs.redirectToHttp) return redirect(`http://${hosts.www}${WELL_KNOWN_POPPY}`);
      if (knobs.redirectToUpload) return redirect(`${hosts.scheme}//${hosts.company}${UPLOAD_PATH}`);
      if (knobs.redirectApexToWww) return redirect(`${hosts.scheme}//${hosts.www}${WELL_KNOWN_POPPY}`);
    }
    return documentResponse(knobs, hosts, host);
  }
  if (companyHost && pathname === UPLOAD_PATH) return documentResponse(knobs, hosts, host);
  if (companyHost && pathname === WELL_KNOWN_PRM) return protectedResource(knobs, hosts, host);
  if (host === hosts.auth && pathname === hosts.issuerMetadataPath) {
    return knobs.issuer ? issuerMetadata(knobs, hosts) : notFound();
  }
  return undefined;
}
