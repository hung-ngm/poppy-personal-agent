import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { isIP } from "node:net";
import { poppyAddedCompanies, poppyCompanies } from "../../db/schema/poppy";
import type { CompanyMetadata, CompanyRow } from "../../db/schema/poppy";
import { isAllowedDomain } from "./config";
import type { PoppyDeps } from "./deps";
import { companyRequest } from "./engine";
import type { CompanyAnswer, WireStep } from "./engine";
import { parseJsonStrict } from "./fetch";
import { newLocalId } from "./ids";
import { chooseVersion } from "./versions";

export type DiscoveryFailure =
  | "blocked" | "not_allowed" | "not_proposed" | "redirect_rejected" | "too_large" | "invalid_document"
  | "domain_mismatch" | "no_compatible_version" | "issuer_unverified" | "unreachable" | "domain_conflict";

export type DiscoveryResult = { ok: true; company: CompanyRow } | { ok: false; code: DiscoveryFailure };

export const BLOCKED_DOMAIN = "printwithpoppy.com";
export const WELL_KNOWN_POPPY_PATH = "/.well-known/poppy.json";
export const MAX_REDIRECTS = 3;
export const CACHE_FLOOR_S = 60;
export const CACHE_CEILING_S = 24 * 60 * 60;
export const CACHE_DEFAULT_S = 60 * 60;

const HOST_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const LOCALHOST_WITH_PORT = /^localhost:([1-9]\d{0,4})$/;
const MAX_HOST_LENGTH = 253;

type JsonObject = Record<string, unknown>;
type Failure = { ok: false; code: DiscoveryFailure };
type PoppyDocument = JsonObject & { protocol_version: string; organization: { name: string; domain: string } };
type Fetched = { ok: true; url: URL; headers: Headers; document: PoppyDocument };

const fail = (code: DiscoveryFailure): Failure => ({ ok: false, code });

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeDomain(input: string): string | null {
  let domain = input.trim().toLowerCase();
  if (domain.endsWith(".")) domain = domain.slice(0, -1);
  if (domain === "" || domain.length > MAX_HOST_LENGTH) return null;
  const localhost = LOCALHOST_WITH_PORT.exec(domain);
  if (localhost) return Number(localhost[1]) <= 65_535 ? domain : null;
  if (!HOST_NAME.test(domain) || isIP(domain) !== 0) return null;
  return domain;
}

function isBlockedDomain(domain: string): boolean {
  const host = domain.toLowerCase();
  return host === BLOCKED_DOMAIN || host.endsWith(`.${BLOCKED_DOMAIN}`);
}

function schemeFor(deps: PoppyDeps, host: string): "https:" | "http:" {
  return deps.config.loopbackEntry !== null && host === deps.config.loopbackEntry ? "http:" : "https:";
}

function usableScheme(deps: PoppyDeps, url: URL): boolean {
  return url.protocol === schemeFor(deps, url.host);
}

function transportFailure(answer: CompanyAnswer): DiscoveryFailure {
  if (answer.type === "stopped" && answer.code === "too_large") return "too_large";
  if (answer.type === "refused" && answer.reason === "not_allowed") return "not_allowed";
  return "unreachable";
}

async function fetchJson(
  deps: PoppyDeps,
  context: { domain: string; userId: string | null },
  step: WireStep,
  url: URL,
): Promise<{ ok: true; answer: Extract<CompanyAnswer, { type: "answered" }>; json: unknown } | { ok: false; answer: CompanyAnswer }> {
  const answer = await companyRequest(deps, {
    step,
    method: "GET",
    url: { base: url.href },
    headers: { accept: "application/json" },
    resend: "safe",
    company: context.domain,
    userId: context.userId,
  });
  if (answer.type !== "answered" || answer.status !== 200) return { ok: false, answer };
  try {
    return { ok: true, answer, json: parseJsonStrict(answer.body) };
  }
  catch {
    return { ok: true, answer, json: undefined };
  }
}

function hasRequiredMembers(document: unknown): document is PoppyDocument {
  if (!isObject(document) || typeof document.protocol_version !== "string") return false;
  const { organization } = document;
  if (!isObject(organization) || typeof organization.name !== "string" || typeof organization.domain !== "string") return false;
  return isObject(document.agent) || Array.isArray(document.apis) || isObject(document.web);
}

async function fetchPoppyJson(deps: PoppyDeps, domain: string, userId: string | null): Promise<Fetched | Failure> {
  let url = new URL(`${schemeFor(deps, domain)}//${domain}${WELL_KNOWN_POPPY_PATH}`);
  for (let redirects = 0; ; redirects++) {
    const answer = await companyRequest(deps, {
      step: "poppy_json",
      method: "GET",
      url: { base: url.href },
      headers: { accept: "application/json" },
      resend: "safe",
      company: domain,
      userId,
    });
    if (answer.type === "redirect") {
      if (redirects >= MAX_REDIRECTS) return fail("redirect_rejected");
      let next: URL;
      try {
        next = new URL(answer.location, url);
      }
      catch {
        return fail("redirect_rejected");
      }
      if (isBlockedDomain(next.hostname)) return fail("blocked");
      if (next.username !== "" || next.password !== "" || !usableScheme(deps, next)) return fail("redirect_rejected");
      if (!isAllowedDomain(deps.config, next.host)) return fail("not_allowed");
      url = next;
      continue;
    }
    if (url.pathname !== WELL_KNOWN_POPPY_PATH || url.search !== "" || url.hash !== "") return fail("redirect_rejected");
    if (answer.type !== "answered") return fail(transportFailure(answer));
    if (answer.status !== 200) return fail(answer.status >= 500 ? "unreachable" : "invalid_document");
    let document: unknown;
    try {
      document = parseJsonStrict(answer.body);
    }
    catch {
      return fail("invalid_document");
    }
    if (!hasRequiredMembers(document)) return fail("invalid_document");
    return { ok: true, url, headers: answer.headers, document };
  }
}

function supportedVersions(document: JsonObject): Record<string, string> | undefined {
  if (!isObject(document.supported_versions)) return undefined;
  return Object.fromEntries(Object.entries(document.supported_versions).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

async function documentInUse(
  deps: PoppyDeps,
  context: { domain: string; userId: string | null },
  poppyJson: Fetched,
): Promise<{ ok: true; document: PoppyDocument; documentUrl: string; documentVersion: string } | Failure> {
  const choice = chooseVersion({
    protocol_version: poppyJson.document.protocol_version,
    supported_versions: supportedVersions(poppyJson.document),
  });
  if (!choice) return fail("no_compatible_version");
  if (choice.documentUrl === null) {
    return { ok: true, document: poppyJson.document, documentUrl: poppyJson.url.href, documentVersion: choice.documentVersion };
  }
  let url: URL;
  try {
    url = new URL(choice.documentUrl);
  }
  catch {
    return fail("no_compatible_version");
  }
  if (url.host !== poppyJson.url.host || !usableScheme(deps, url) || url.username !== "" || url.password !== "") {
    return fail("no_compatible_version");
  }
  const fetched = await fetchJson(deps, context, "supported_version", url);
  if (!fetched.ok) {
    return fail(fetched.answer.type === "answered" || fetched.answer.type === "redirect" ? "no_compatible_version" : transportFailure(fetched.answer));
  }
  const versioned = fetched.json;
  if (
    !hasRequiredMembers(versioned)
    || versioned.protocol_version !== choice.documentVersion
    || "supported_versions" in versioned
    || versioned.organization.domain.toLowerCase() !== poppyJson.document.organization.domain.toLowerCase()
  ) {
    return fail("no_compatible_version");
  }
  return { ok: true, document: versioned, documentUrl: url.href, documentVersion: choice.documentVersion };
}

function issuerMetadataUrl(issuer: string): URL | undefined {
  try {
    const url = new URL(issuer);
    if (url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") return undefined;
    const path = url.pathname === "/" ? "" : url.pathname;
    return new URL(`${url.origin}/.well-known/oauth-authorization-server${path}`);
  }
  catch {
    return undefined;
  }
}

async function verifyIssuer(
  deps: PoppyDeps,
  context: { domain: string; userId: string | null },
  document: JsonObject,
  resource: string,
): Promise<{ ok: true; issuer: string | null; protectedResourceMetadata: JsonObject | null; issuerMetadata: JsonObject | null } | Failure> {
  const auth = isObject(document.auth) ? document.auth : {};
  const declaredIssuer = typeof auth.issuer === "string" ? auth.issuer : undefined;
  const prm = await fetchJson(deps, context, "protected_resource", new URL(`${resource}/.well-known/oauth-protected-resource`));
  if (!prm.ok) {
    const noMetadata = prm.answer.type === "answered" && prm.answer.status === 404;
    if (noMetadata && declaredIssuer === undefined) return { ok: true, issuer: null, protectedResourceMetadata: null, issuerMetadata: null };
    return fail("issuer_unverified");
  }
  const metadata = prm.json;
  if (!isObject(metadata) || typeof metadata.resource !== "string" || metadata.resource.toLowerCase() !== resource) return fail("issuer_unverified");
  const servers = metadata.authorization_servers ?? [];
  if (!Array.isArray(servers) || !servers.every((server) => typeof server === "string")) return fail("issuer_unverified");
  if (servers.length === 0) {
    return declaredIssuer === undefined ? { ok: true, issuer: null, protectedResourceMetadata: metadata, issuerMetadata: null } : fail("issuer_unverified");
  }
  const issuer = servers.length === 1 ? servers[0]! : declaredIssuer;
  if (issuer === undefined || !servers.includes(issuer) || (declaredIssuer !== undefined && declaredIssuer !== issuer)) return fail("issuer_unverified");

  const metadataUrl = issuerMetadataUrl(issuer);
  if (!metadataUrl || !usableScheme(deps, metadataUrl)) return fail("issuer_unverified");
  const fetched = await fetchJson(deps, context, "authorization_server", metadataUrl);
  if (!fetched.ok) return fail("issuer_unverified");
  const issuerMetadata = fetched.json;
  if (!isObject(issuerMetadata) || issuerMetadata.issuer !== issuer) return fail("issuer_unverified");
  const listed = issuerMetadata.protected_resources;
  if (!Array.isArray(listed) || !listed.some((entry) => typeof entry === "string" && entry.toLowerCase() === resource)) {
    return fail("issuer_unverified");
  }
  return { ok: true, issuer, protectedResourceMetadata: metadata, issuerMetadata };
}

function conversationEndpoint(deps: PoppyDeps, document: JsonObject): string | null {
  const agent = isObject(document.agent) ? document.agent : {};
  const protocols = Array.isArray(agent.protocols) ? agent.protocols : [];
  for (const entry of protocols) {
    if (!isObject(entry) || entry.type !== "poppy" || typeof entry.endpoint !== "string") continue;
    try {
      const url = new URL(entry.endpoint);
      if (usableScheme(deps, url) && url.username === "" && url.password === "") return url.href;
    }
    catch {
      continue;
    }
  }
  return null;
}

function listedExtensions(document: JsonObject): string[] {
  return isObject(document.extensions) ? Object.keys(document.extensions) : [];
}

export function cacheSeconds(cacheControl: string | null): number {
  const maxAge = cacheControl === null ? undefined : /(?:^|[,\s])max-age\s*=\s*"?(\d+)"?/i.exec(cacheControl)?.[1];
  if (maxAge === undefined) return CACHE_DEFAULT_S;
  return Math.min(CACHE_CEILING_S, Math.max(CACHE_FLOOR_S, Number(maxAge)));
}

async function hasStanding(deps: PoppyDeps, domain: string): Promise<boolean> {
  const companiesForDomain = deps.db
    .select({ id: poppyCompanies.id })
    .from(poppyCompanies)
    .where(or(eq(poppyCompanies.domain, domain), sql`${domain} = any(${poppyCompanies.requestedDomains})`));
  const [row] = await deps.db
    .select({ id: poppyAddedCompanies.id })
    .from(poppyAddedCompanies)
    .where(or(
      and(eq(poppyAddedCompanies.status, "proposed"), eq(poppyAddedCompanies.requestedDomain, domain)),
      and(eq(poppyAddedCompanies.status, "added"), inArray(poppyAddedCompanies.companyId, companiesForDomain)),
    ))
    .limit(1);
  return row !== undefined;
}

async function cachedCompany(deps: PoppyDeps, domain: string): Promise<CompanyRow | undefined> {
  const [row] = await deps.db
    .select()
    .from(poppyCompanies)
    .where(and(
      or(eq(poppyCompanies.domain, domain), sql`${domain} = any(${poppyCompanies.requestedDomains})`),
      gt(poppyCompanies.expiresAt, new Date(deps.now())),
    ))
    .orderBy(desc(poppyCompanies.fetchedAt))
    .limit(1);
  return row;
}

async function storeCompany(
  deps: PoppyDeps,
  requestedDomain: string,
  values: Omit<typeof poppyCompanies.$inferInsert, "id" | "requestedDomains">,
): Promise<DiscoveryResult> {
  await deps.db
    .insert(poppyCompanies)
    .values({ ...values, id: newLocalId("pco"), requestedDomains: [requestedDomain] })
    .onConflictDoNothing({ target: poppyCompanies.identifier });
  const [stored] = await deps.db
    .update(poppyCompanies)
    .set({
      name: values.name,
      document: values.document,
      metadata: values.metadata,
      fetchedAt: values.fetchedAt,
      expiresAt: values.expiresAt,
      requestedDomains: sql`case when ${requestedDomain} = any(${poppyCompanies.requestedDomains})
        then ${poppyCompanies.requestedDomains}
        else array_append(${poppyCompanies.requestedDomains}, ${requestedDomain}) end`,
    })
    .where(and(eq(poppyCompanies.identifier, values.identifier), eq(poppyCompanies.domain, values.domain)))
    .returning();
  return stored ? { ok: true, company: stored } : fail("domain_conflict");
}

export async function discoverCompany(
  deps: PoppyDeps,
  requestedDomain: string,
  options: { fresh: boolean; userId: string | null },
): Promise<DiscoveryResult> {
  const domain = normalizeDomain(requestedDomain);
  if (domain === null) return fail("not_allowed");
  if (isBlockedDomain(domain)) return fail("blocked");
  if (!isAllowedDomain(deps.config, domain)) return fail("not_allowed");
  if (!await hasStanding(deps, domain)) return fail("not_proposed");
  if (!options.fresh) {
    const cached = await cachedCompany(deps, domain);
    if (cached) return { ok: true, company: cached };
  }

  const context = { domain, userId: options.userId };
  const poppyJson = await fetchPoppyJson(deps, domain, options.userId);
  if (!poppyJson.ok) return poppyJson;

  const organizationDomain = poppyJson.document.organization.domain.toLowerCase();
  if (organizationDomain !== poppyJson.url.host.toLowerCase()) return fail("domain_mismatch");
  if (isBlockedDomain(organizationDomain)) return fail("blocked");
  if (!isAllowedDomain(deps.config, organizationDomain)) return fail("not_allowed");

  const inUse = await documentInUse(deps, context, poppyJson);
  if (!inUse.ok) return inUse;

  const resource = `${schemeFor(deps, organizationDomain)}//${organizationDomain}`;
  const issuer = await verifyIssuer(deps, context, inUse.document, resource);
  if (!issuer.ok) return issuer;

  const endpoint = conversationEndpoint(deps, inUse.document);
  const metadata: CompanyMetadata = {
    documentUrl: inUse.documentUrl,
    documentVersion: inUse.documentVersion,
    issuer: issuer.issuer,
    conversationEndpoint: endpoint,
    sessionDestinations: endpoint === null ? [] : [endpoint],
    extensions: listedExtensions(inUse.document),
    protectedResourceMetadata: issuer.protectedResourceMetadata,
    issuerMetadata: issuer.issuerMetadata,
  };
  const fetchedAt = new Date(deps.now());
  return storeCompany(deps, domain, {
    identifier: issuer.issuer ?? resource,
    domain: organizationDomain,
    name: inUse.document.organization.name,
    document: inUse.document,
    metadata,
    fetchedAt,
    expiresAt: new Date(fetchedAt.getTime() + cacheSeconds(poppyJson.headers.get("cache-control")) * 1_000),
  });
}
