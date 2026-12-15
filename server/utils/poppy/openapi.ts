import type { CompanyRow } from "../../db/schema/poppy";
import type { PoppyToolResult } from "../../../shared/types/poppy";
import type { PoppyDeps } from "./deps";
import { companyRequest } from "./engine";
import { parseJsonStrict } from "./fetch";
import type { HttpMethod } from "./fetch";
import type { JsonSchema, SchemaDialect } from "./json-schema";

export type ApiParam = { name: string; in: "path" | "query" | "header"; required: boolean; schema: JsonSchema };

export type ApiChanges = "none" | "reversible" | "irreversible";

export type UnsupportedReason =
  | "remote_ref" | "server_url" | "cookie_param" | "param_location" | "reserved_header" | "body_type" | "protocol_endpoint";

export type ApiOperation = {
  api: number;
  id: string;
  method: HttpMethod;
  pathTemplate: string;
  serverUrl: string;
  summary: string;
  params: ApiParam[];
  body: { required: boolean; schema: JsonSchema } | null;
  signIn: { required: boolean; scopes: string[] };
  changes: ApiChanges | null;
  acceptsIdempotencyKey: boolean;
  unsupported: UnsupportedReason | null;
};

export type ApiIndex = {
  companyId: string;
  dialect: SchemaDialect;
  apis: Array<{ url: string; description: string; dialect: SchemaDialect }>;
  operations: ApiOperation[];
  skipped: number;
  expiresAt: number;
};

type ApiError = Extract<PoppyToolResult<never>, { status: "error" }>;
type JsonObject = Record<string, unknown>;
type DocumentOperation = Omit<ApiOperation, "api">;
type LoadedDocument = { dialect: SchemaDialect; operations: DocumentOperation[]; skipped: number; expiresAt: number };
type CacheEntry = { settled: boolean; expiresAt: number; load: Promise<LoadedDocument | ApiError> };
type RefContext = { root: JsonObject; remote: boolean; nodes: number };

export const API_DOCUMENT_CAPS = { timeoutMs: 10_000, maxBytes: 1_048_576 } as const;
export const API_INDEX_TTL_S = { floor: 60, ceiling: 86_400, fallback: 600 } as const;
export const MAX_OPERATIONS = 500;
export const MAX_APIS = 20;
export const SUMMARY_LIMIT = 300;
export const OPERATION_ID_LIMIT = 300;
export const REF_DEPTH_LIMIT = 32;
export const NESTING_LIMIT = 128;
export const NODE_BUDGET = 20_000;

const OPENAPI_VERSION = /^3\.(0|1)\.\d+$/;
const METHODS: readonly HttpMethod[] = ["GET", "PUT", "POST", "DELETE", "OPTIONS", "HEAD", "PATCH"];
const RESERVED_HEADER = /^(?:authorization|cookie|host|content-length|content-type|dpop|poppy-.*)$/i;
const IDEMPOTENCY_KEY = /^idempotency-key$/i;
const JSON_MEDIA_TYPE = /^application\/(?:[\w.-]+\+)?json(?:\s*;.*)?$/i;
const SERVER_VARIABLE = /\{([^{}]+)\}/g;
const UNSUPPORTED_ORDER: readonly UnsupportedReason[] = [
  "remote_ref", "server_url", "cookie_param", "param_location", "reserved_header", "body_type", "protocol_endpoint",
];
const CHANGES_RANK: Record<ApiChanges, number> = { none: 0, reversible: 1, irreversible: 2 };

const ERRORS = {
  no_openapi: "This Company lists no OpenAPI API.",
  api_document_unavailable: "The Company's API description could not be fetched.",
  api_document_unsupported: "The Company's API description is not an OpenAPI 3.0 or 3.1 JSON document.",
} as const;

const cache = new Map<string, CacheEntry>();

const apiError = (code: keyof typeof ERRORS): ApiError => ({ status: "error", code, message: ERRORS[code] });

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objects(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function oneLine(text: unknown, limit: number): string {
  return typeof text === "string" ? text.replace(/\s+/g, " ").trim().slice(0, limit) : "";
}

export function usesAllowedScheme(deps: PoppyDeps, url: URL): boolean {
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && deps.config.loopbackEntry !== null && url.host === deps.config.loopbackEntry;
}

export function endpointKey(url: URL): string {
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function isUnder(url: string, endpoint: string): boolean {
  return url === endpoint || url.startsWith(`${endpoint}/`);
}

function indexTtlMs(cacheControl: string | null): number {
  const maxAge = cacheControl === null ? undefined : /(?:^|[,\s])max-age\s*=\s*"?(\d+)"?/i.exec(cacheControl)?.[1];
  const seconds = maxAge === undefined
    ? API_INDEX_TTL_S.fallback
    : Math.min(API_INDEX_TTL_S.ceiling, Math.max(API_INDEX_TTL_S.floor, Number(maxAge)));
  return seconds * 1_000;
}

function pointerTarget(root: JsonObject, ref: string): unknown {
  let node: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    }
    catch {
      return undefined;
    }
    if (Array.isArray(node)) node = node[Number(segment)];
    else if (isObject(node) && Object.hasOwn(node, segment)) node = node[segment];
    else return undefined;
  }
  return node;
}

function resolveRefs(value: unknown, context: RefContext, refs: readonly string[], depth: number): unknown {
  if (Array.isArray(value)) {
    if (depth >= NESTING_LIMIT) return [];
    return value.map((item) => resolveRefs(item, context, refs, depth + 1));
  }
  if (!isObject(value)) return value;
  if (++context.nodes > NODE_BUDGET || depth >= NESTING_LIMIT) return {};
  const { $ref: ref, ...siblings } = value;
  if (typeof ref === "string") {
    if (!ref.startsWith("#/")) {
      context.remote = true;
      return {};
    }
    if (refs.includes(ref) || refs.length >= REF_DEPTH_LIMIT) return {};
    const resolved = resolveRefs(pointerTarget(context.root, ref) ?? {}, context, [...refs, ref], depth + 1);
    if (!isObject(resolved)) return resolved;
    return { ...resolved, ...(resolveRefs(siblings, context, refs, depth + 1) as JsonObject) };
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveRefs(item, context, refs, depth + 1)]));
}

function resolveServer(deps: PoppyDeps, server: JsonObject, documentUrl: URL): string | null {
  if (typeof server.url !== "string") return null;
  const variables = isObject(server.variables) ? server.variables : {};
  let unfilled = false;
  const filled = server.url.replace(SERVER_VARIABLE, (_match, name: string) => {
    const variable = variables[name];
    const value = isObject(variable) && typeof variable.default === "string" ? variable.default : undefined;
    if (value === undefined) unfilled = true;
    return value ?? "";
  });
  if (unfilled) return null;
  let url: URL;
  try {
    url = new URL(filled, documentUrl);
  }
  catch {
    return null;
  }
  if (!usesAllowedScheme(deps, url) || url.username !== "" || url.password !== "") return null;
  if (url.search !== "" || url.hash !== "" || /[?#]/.test(filled)) return null;
  return endpointKey(url);
}

export function protocolEndpoints(company: CompanyRow): string[] {
  const { document } = company;
  const listed: unknown[] = [];
  for (const protocol of objects(isObject(document.agent) ? document.agent.protocols : undefined)) listed.push(protocol.endpoint);
  if (isObject(document.tasks)) listed.push(document.tasks.endpoint);
  if (isObject(document.web)) listed.push(document.web.browser_session_endpoint);
  if (isObject(document.extensions)) {
    for (const versions of Object.values(document.extensions)) for (const version of objects(versions)) listed.push(version.endpoint);
  }
  for (const [name, value] of Object.entries(company.metadata?.issuerMetadata ?? {})) if (name.endsWith("_endpoint")) listed.push(value);
  const endpoints: string[] = [];
  for (const entry of listed) {
    if (typeof entry !== "string") continue;
    try {
      endpoints.push(endpointKey(new URL(entry)));
    }
    catch {
      continue;
    }
  }
  return endpoints;
}

function securityOf(requirements: unknown): { required: boolean; scopes: string[] } {
  if (!Array.isArray(requirements) || requirements.length === 0) return { required: false, scopes: [] };
  const scopes = new Set<string>();
  let signedOutAllowed = false;
  for (const requirement of requirements) {
    if (!isObject(requirement)) continue;
    const schemes = Object.values(requirement);
    if (schemes.length === 0) signedOutAllowed = true;
    for (const list of schemes) for (const scope of Array.isArray(list) ? list : []) if (typeof scope === "string") scopes.add(scope);
  }
  return { required: !signedOutAllowed, scopes: [...scopes] };
}

function changesOf(company: CompanyRow, scopes: readonly string[]): ApiChanges | null {
  const auth = isObject(company.document.auth) ? company.document.auth : {};
  const hints = isObject(auth.scope_hints) ? auth.scope_hints : {};
  let strongest: ApiChanges | null = null;
  for (const scope of scopes) {
    const hint = hints[scope];
    if (!isObject(hint)) continue;
    const changes: ApiChanges = hint.changes === "none" || hint.changes === "reversible" ? hint.changes : "irreversible";
    if (strongest === null || CHANGES_RANK[changes] > CHANGES_RANK[strongest]) strongest = changes;
  }
  return strongest;
}

function mergedParameters(pathItem: JsonObject, operation: JsonObject): JsonObject[] {
  const byKey = new Map<string, JsonObject>();
  for (const parameter of [...objects(pathItem.parameters), ...objects(operation.parameters)]) {
    const name = String(parameter.name);
    byKey.set(`${String(parameter.in)}\n${parameter.in === "header" ? name.toLowerCase() : name}`, parameter);
  }
  return [...byKey.values()];
}

function jsonBody(requestBody: unknown): { body: DocumentOperation["body"]; supported: boolean } {
  if (!isObject(requestBody)) return { body: null, supported: true };
  const content = isObject(requestBody.content) ? requestBody.content : {};
  const mediaType = Object.keys(content).find((type) => JSON_MEDIA_TYPE.test(type));
  if (mediaType === undefined) return { body: null, supported: false };
  const media = content[mediaType];
  const schema = isObject(media) && (isObject(media.schema) || typeof media.schema === "boolean") ? media.schema as JsonSchema : {};
  return { body: { required: requestBody.required === true, schema }, supported: true };
}

function projectOperation(
  deps: PoppyDeps,
  input: { company: CompanyRow; root: JsonObject; documentUrl: URL; endpoints: string[]; path: string; method: HttpMethod; pathItem: JsonObject; raw: JsonObject },
): DocumentOperation {
  const context: RefContext = { root: input.root, remote: false, nodes: 0 };
  const operation = resolveRefs(input.raw, context, [], 0) as JsonObject;
  const pathItem = resolveRefs({ servers: input.pathItem.servers, parameters: input.pathItem.parameters }, context, [], 0) as JsonObject;
  const reasons = new Set<UnsupportedReason>();

  const server = objects(operation.servers)[0] ?? objects(pathItem.servers)[0] ?? objects(input.root.servers)[0] ?? { url: "/" };
  const serverUrl = resolveServer(deps, server, input.documentUrl);
  if (serverUrl === null) reasons.add("server_url");

  const params: ApiParam[] = [];
  let acceptsIdempotencyKey = false;
  for (const parameter of mergedParameters(pathItem, operation)) {
    const name = typeof parameter.name === "string" ? parameter.name : "";
    const schema = isObject(parameter.schema) || typeof parameter.schema === "boolean" ? parameter.schema as JsonSchema : {};
    if (parameter.in === "cookie") reasons.add("cookie_param");
    else if (parameter.in === "header" && IDEMPOTENCY_KEY.test(name)) acceptsIdempotencyKey = true;
    else if (parameter.in === "header" && RESERVED_HEADER.test(name)) reasons.add("reserved_header");
    else if (parameter.in === "path" || parameter.in === "query" || parameter.in === "header") {
      params.push({ name, in: parameter.in, required: parameter.in === "path" || parameter.required === true, schema });
    }
    else reasons.add("param_location");
  }

  const { body, supported } = jsonBody(operation.requestBody);
  if (!supported) reasons.add("body_type");
  const staticPrefix = input.path.split("{")[0]!.replace(/\/+$/, "");
  if (serverUrl !== null && input.endpoints.some((endpoint) => isUnder(`${serverUrl}${staticPrefix}`, endpoint))) reasons.add("protocol_endpoint");
  if (context.remote) reasons.add("remote_ref");

  const security = securityOf(Array.isArray(operation.security) ? operation.security : input.root.security);
  const id = oneLine(operation.operationId, OPERATION_ID_LIMIT);
  return {
    id: id === "" ? `${input.method} ${input.path}` : id,
    method: input.method,
    pathTemplate: input.path,
    serverUrl: serverUrl ?? "",
    summary: oneLine(operation.summary, SUMMARY_LIMIT) || oneLine(operation.description, SUMMARY_LIMIT),
    params,
    body,
    signIn: security,
    changes: changesOf(input.company, security.scopes),
    acceptsIdempotencyKey,
    unsupported: UNSUPPORTED_ORDER.find((reason) => reasons.has(reason)) ?? null,
  };
}

function localTarget(root: JsonObject, value: unknown): JsonObject | undefined {
  if (!isObject(value) || typeof value.$ref !== "string") return isObject(value) ? value : undefined;
  if (!value.$ref.startsWith("#/")) return undefined;
  const target = pointerTarget(root, value.$ref);
  return isObject(target) ? target : undefined;
}

function projectDocument(deps: PoppyDeps, company: CompanyRow, root: JsonObject, documentUrl: URL): { operations: DocumentOperation[]; skipped: number } {
  const endpoints = protocolEndpoints(company);
  const operations: DocumentOperation[] = [];
  let skipped = 0;
  for (const [path, rawItem] of Object.entries(isObject(root.paths) ? root.paths : {})) {
    const pathItem = localTarget(root, rawItem);
    if (!path.startsWith("/") || pathItem === undefined) continue;
    for (const method of METHODS) {
      const raw = pathItem[method.toLowerCase()];
      if (!isObject(raw)) continue;
      if (operations.length >= MAX_OPERATIONS) {
        skipped++;
        continue;
      }
      operations.push(projectOperation(deps, { company, root, documentUrl, endpoints, path, method, pathItem, raw }));
    }
  }
  return { operations, skipped };
}

async function fetchDocument(deps: PoppyDeps, company: CompanyRow, url: string, userId: string): Promise<LoadedDocument | ApiError> {
  let documentUrl: URL;
  try {
    documentUrl = new URL(url);
  }
  catch {
    return apiError("api_document_unavailable");
  }
  if (!usesAllowedScheme(deps, documentUrl) || documentUrl.username !== "" || documentUrl.password !== "") return apiError("api_document_unavailable");

  const started = deps.now();
  const answer = await companyRequest(deps, {
    step: "api_document",
    method: "GET",
    url: { base: documentUrl.href },
    headers: { accept: "application/json" },
    resend: "safe",
    ...API_DOCUMENT_CAPS,
    company: company.domain,
    userId,
  });
  if (answer.type !== "answered" || answer.status !== 200) return apiError("api_document_unavailable");

  let root: unknown;
  try {
    root = parseJsonStrict(answer.body);
  }
  catch {
    return apiError("api_document_unsupported");
  }
  const version = isObject(root) && typeof root.openapi === "string" ? OPENAPI_VERSION.exec(root.openapi) : null;
  if (!isObject(root) || version === null) return apiError("api_document_unsupported");

  const projected = projectDocument(deps, company, root, documentUrl);
  console.info(`poppy.api.index ${company.domain} ${Math.round(deps.now() - started)} ms ${projected.operations.length} operations`);
  return {
    dialect: version[1] === "0" ? "3.0" : "3.1",
    ...projected,
    expiresAt: deps.now() + indexTtlMs(answer.headers.get("cache-control")),
  };
}

function cachedDocument(deps: PoppyDeps, key: string, load: () => Promise<LoadedDocument | ApiError>): Promise<LoadedDocument | ApiError> {
  const hit = cache.get(key);
  if (hit && (!hit.settled || hit.expiresAt > deps.now())) return hit.load;
  const entry: CacheEntry = { settled: false, expiresAt: 0, load: load() };
  cache.set(key, entry);
  const forget = () => {
    if (cache.get(key) === entry) cache.delete(key);
  };
  entry.load.then((loaded) => {
    if ("status" in loaded) return forget();
    entry.settled = true;
    entry.expiresAt = loaded.expiresAt;
  }, forget);
  return entry.load;
}

export async function loadApiIndex(deps: PoppyDeps, company: CompanyRow, userId: string): Promise<ApiIndex | PoppyToolResult<never>> {
  const listed = objects(company.document.apis)
    .filter((entry): entry is JsonObject & { url: string } => entry.type === "openapi" && typeof entry.url === "string")
    .slice(0, MAX_APIS);
  if (listed.length === 0) return apiError("no_openapi");

  const loaded = await Promise.all(listed.map((entry) =>
    cachedDocument(deps, `${company.id}\n${entry.url}`, () => fetchDocument(deps, company, entry.url, userId))));
  const failed = loaded.find((document): document is ApiError => "status" in document);
  if (failed) return failed;
  const documents = loaded as LoadedDocument[];

  const all = documents.flatMap((document, api) => document.operations.map((operation) => ({ ...operation, api })));
  return {
    companyId: company.id,
    dialect: documents[0]!.dialect,
    apis: listed.map((entry, api) => ({ url: entry.url, description: oneLine(entry.description, SUMMARY_LIMIT), dialect: documents[api]!.dialect })),
    operations: all.slice(0, MAX_OPERATIONS),
    skipped: documents.reduce((sum, document) => sum + document.skipped, 0) + Math.max(0, all.length - MAX_OPERATIONS),
    expiresAt: Math.min(...documents.map((document) => document.expiresAt)),
  };
}

export function findOperation(index: ApiIndex, ref: string, api?: number): ApiOperation | "unknown" | "ambiguous" {
  const candidates = index.operations.filter((operation) => api === undefined || operation.api === api);
  let matches = candidates.filter((operation) => operation.id === ref);
  if (matches.length === 0) {
    const spaced = /^\s*([A-Za-z]+)\s+(\S+)\s*$/.exec(ref);
    if (spaced) matches = candidates.filter((operation) => operation.method === spaced[1]!.toUpperCase() && operation.pathTemplate === spaced[2]);
  }
  if (matches.length === 0) return "unknown";
  if (new Set(matches.map((operation) => operation.api)).size > 1) return "ambiguous";
  return matches[0]!;
}
