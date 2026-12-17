import type { AddedCompanyRow, CompanyRow } from "../../db/schema/poppy";
import type {
  CompanyText,
  PoppyApiCallData,
  PoppyApiCallInput,
  PoppyApiSearchData,
  PoppyApiSearchInput,
  PoppyCallScope,
  PoppyApprovalPark,
  PoppyInternalAnswer,
  PoppyPark,
  PoppyToolResult,
} from "../../../shared/types/poppy";
import { signInError } from "../../../shared/utils/poppy-sign-in";
import { accountsFor } from "./accounts";
import { chooseAccount } from "./challenges";
import { followUpStep, readSignInMetadata, signInForChallenge } from "./sign-in";
import { freshAddedCompany } from "./added-companies";
import type { StaleCompanyFailure } from "./added-companies";
import { budgetCompanyText, COMPANY_TEXT_LIMIT, toCompanyText } from "./company-text";
import { isAllowedDomain } from "./config";
import type { PoppyDeps } from "./deps";
import { discoverCompany, normalizeDomain } from "./discovery";
import { ACCOUNT_NOT_THE_CALLERS, companyRequest, endpointKey, isUnder, protocolEndpoints, retryAfterMs } from "./engine";
import type { CompanyAnswer, SessionTarget, StoppedCode } from "./engine";
import { parseJsonStrict } from "./fetch";
import { idempotencyKeyFor, requestIdFor } from "./ids";
import { cleanPath, MAX_PROBLEMS, renderSchema, validateValue } from "./json-schema";
import type { SchemaDialect, SchemaProblem } from "./json-schema";
import { findOperation, loadApiIndex, usesAllowedScheme } from "./openapi";
import type { ApiIndex, ApiOperation } from "./openapi";
import { decideAfterSend, SAFE_METHODS } from "./send-policy";
import type { SendOutcome } from "./send-policy";
import { declaredExtensionsFor, implementedFor, OPERATIONS_EXTENSION } from "./versions";
import { parseApprovalRequired } from "./operation-challenge";
import {
  findCallOperation, findHold, isReservedHeader, offersOperations, recordOperationChallenge, requestDigest, resendHeaders, sweepOperations,
} from "./operations";
import type { OperationRow, StoredRequest } from "./operations";
import { ensureSession } from "./sessions";
import { actPageUrl } from "./waits";

export const SEARCH_LIMIT = 20;
export const LISTING_SUMMARY_LIMIT = 100;
export const DETAIL_BODY_BUDGET = 4_000;
export const PARAM_SCHEMA_BUDGET = 300;
export const API_CALL_CAPS = { timeoutMs: 30_000, maxBytes: 1_048_576 } as const;
export const PATH_PARAM_LIMIT = 256;
export const API_BODY_LIMIT = 262_144;

const SCORES = { id: 3, path: 2, summary: 1 } as const;
const SCOPE_UNSAFE = /[^A-Za-z0-9:._-]/g;
const SCOPE_LIMITS = { count: 10, length: 64 } as const;
const EXTENSION_UNSAFE = /[^A-Za-z0-9._/:-]/g;
const CONTENT_TYPE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/;
const JSON_CONTENT_TYPE = /^application\/(?:[a-z0-9.-]+\+)?json$/;
const HEADER_VALUE = /^[\t\x20-\x7e]*$/;
const PATH_PLACEHOLDER = /\{([A-Za-z0-9_.-]+)\}/g;
const LEAVES_SEGMENT = /[/\\%]/;

type ApiError = Extract<PoppyToolResult<never>, { status: "error" }>;
type PoppyApiCallResult = PoppyInternalAnswer<PoppyApiCallData, PoppyPark | PoppyApprovalPark>;
type Added = { domain: string; added: AddedCompanyRow; company: CompanyRow };
type Checked = { pathParams: Record<string, string>; query: Record<string, string>; headers: Record<string, string>; body: string | undefined };

const apiError = (code: string, message: string): ApiError => ({ status: "error", code, message });

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanScopes(scopes: readonly string[]): string {
  const cleaned = scopes
    .map((scope) => scope.replace(SCOPE_UNSAFE, "").slice(0, SCOPE_LIMITS.length))
    .filter((scope) => scope !== "")
    .slice(0, SCOPE_LIMITS.count);
  return cleaned.length === 0 ? "none" : cleaned.join(" ");
}

function staleCompanyError(failure: StaleCompanyFailure, domain: string): ApiError {
  if (failure === "company_not_added") return apiError("company_not_added", `Ask the user to add ${domain} first with poppy_propose_company.`);
  if (failure === "company_identity_changed") return apiError("company_identity_changed", `The identity of ${domain} changed. Ask the user to add it again.`);
  if (failure === "not_allowed" || failure === "blocked") return apiError("company_not_allowed", `This deployment does not allow ${domain}.`);
  return apiError("company_unavailable", `The Poppy document of ${domain} could not be read again.`);
}

async function addedCompany(deps: PoppyDeps, scope: PoppyCallScope, requested: string): Promise<Added | ApiError> {
  const domain = normalizeDomain(requested);
  if (domain === null) return apiError("invalid_domain", "That is not a Company domain such as shop.example.com.");
  const found = await freshAddedCompany(deps, scope.userId, domain);
  if ("failure" in found) return staleCompanyError(found.failure, domain);
  if (!isAllowedDomain(deps.config, domain)) return apiError("company_not_allowed", `This deployment does not allow ${domain}.`);
  return { domain, ...found };
}

async function indexFor(deps: PoppyDeps, scope: PoppyCallScope, input: { domain: string; api?: number }) {
  const added = await addedCompany(deps, scope, input.domain);
  if ("status" in added) return added;
  const index = await loadApiIndex(deps, added.company, scope.userId);
  if ("status" in index) return index;
  if (input.api !== undefined && input.api >= index.apis.length) {
    return apiError("unknown_api", `This Company lists ${index.apis.length} OpenAPI API${index.apis.length === 1 ? "" : "s"}, numbered from 0.`);
  }
  return { added, index };
}

function operationOf(index: ApiIndex, ref: string, api: number | undefined): ApiOperation | ApiError {
  const found = findOperation(index, ref, api);
  if (found === "unknown") return apiError("unknown_operation", "No operation has that id. Call poppy_api_search without operation to list them.");
  if (found === "ambiguous") return apiError("ambiguous_operation", "More than one API has that operation. Pass api to pick one.");
  return found;
}

function access(operation: ApiOperation): string {
  if (operation.unsupported !== null) return "unsupported";
  return operation.signIn.required ? "signed-in" : "signed-out";
}

function apiHeading(index: ApiIndex, api: number): string {
  const description = index.apis[api]?.description ?? "";
  return `API ${api}: ${description === "" ? "(no description)" : description}`;
}

function listingLine(operation: ApiOperation): string {
  return [`${operation.method} ${operation.pathTemplate}`, operation.id, access(operation), operation.summary.slice(0, LISTING_SUMMARY_LIMIT)].join("  ");
}

function indented(text: string): string {
  return text.split("\n").map((line) => `  ${line}`).join("\n");
}

function describeOperation(operation: ApiOperation): string {
  const lines = [
    `Operation: ${operation.id}`,
    `Request: ${operation.method} ${operation.pathTemplate}`,
    `Access: ${access(operation)}`,
    `Scopes: ${operation.signIn.scopes.length === 0 ? "none" : operation.signIn.scopes.join(" ")}`,
    `Changes: ${operation.changes ?? "unknown"}`,
    `Summary: ${operation.summary === "" ? "none" : operation.summary}`,
  ];
  if (operation.unsupported !== null) lines.push(`Cannot be called: ${operation.unsupported}`);
  lines.push(operation.params.length === 0 ? "Parameters: none" : "Parameters:");
  for (const param of operation.params) {
    const schema = renderSchema(param.schema, PARAM_SCHEMA_BUDGET).replace(/\n/g, "\n  ");
    lines.push(`  ${param.name} (${param.in}${param.required ? ", required" : ""}): ${schema}`);
  }
  if (operation.acceptsIdempotencyKey && !SAFE_METHODS.has(operation.method)) lines.push("Idempotency-Key: added for you");
  if (operation.body === null) lines.push("Body: none");
  else lines.push(`Body (${operation.body.required ? "required" : "optional"}, JSON):`, indented(renderSchema(operation.body.schema, DETAIL_BODY_BUDGET)));
  return lines.join("\n");
}

function score(operation: ApiOperation, words: readonly string[]): number {
  const id = operation.id.toLowerCase();
  const path = operation.pathTemplate.toLowerCase();
  const summary = operation.summary.toLowerCase();
  let total = 0;
  for (const word of words) {
    if (id.includes(word)) total += SCORES.id;
    if (path.includes(word)) total += SCORES.path;
    if (summary.includes(word)) total += SCORES.summary;
  }
  return total;
}

export async function searchApi(deps: PoppyDeps, scope: PoppyCallScope, input: PoppyApiSearchInput): Promise<PoppyToolResult<PoppyApiSearchData>> {
  const found = await indexFor(deps, scope, input);
  if ("status" in found) return found;
  const { added, index } = found;
  const counts = { apis: index.apis.length, total: index.operations.length };

  if (input.operation !== undefined) {
    const operation = operationOf(index, input.operation, input.api);
    if ("status" in operation) return operation;
    const [item] = budgetCompanyText([toCompanyText(added.domain, `${apiHeading(index, operation.api)}\n${describeOperation(operation)}`)], COMPANY_TEXT_LIMIT);
    const companyText = item ? [item] : [];
    return { status: "ok", company: added.domain, data: { ...counts, matched: 1, shown: companyText.length, detail: true }, companyText };
  }

  const words = (input.query ?? "").toLowerCase().split(/\s+/).filter((word) => word !== "");
  const ranked = index.operations
    .filter((operation) => input.api === undefined || operation.api === input.api)
    .map((operation, order) => ({ operation, order, score: score(operation, words) }))
    .filter((entry) => words.length === 0 || entry.score > 0)
    .sort((left, right) => right.score - left.score || left.order - right.order);
  const shown = ranked.slice(0, SEARCH_LIMIT).map((entry) => entry.operation);

  const groups = index.apis
    .map((_api, api) => ({ api, operations: shown.filter((operation) => operation.api === api) }))
    .filter((group) => group.operations.length > 0);
  const items = budgetCompanyText(
    groups.map((group) => toCompanyText(added.domain, [apiHeading(index, group.api), ...group.operations.map(listingLine)].join("\n"))),
    COMPANY_TEXT_LIMIT,
  );
  const companyText = items.filter((item): item is CompanyText => item !== null);
  const kept = groups.reduce((sum, group, position) => sum + (items[position] ? group.operations.length : 0), 0);
  return { status: "ok", company: added.domain, data: { ...counts, matched: ranked.length, shown: kept, detail: false }, companyText };
}

function checkArguments(operation: ApiOperation, input: PoppyApiCallInput, dialect: SchemaDialect): Checked | SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  const problem = (path: string, text: string) => problems.push({ path: cleanPath(path), problem: text });
  const params = input.params ?? {};
  const known = new Set(operation.params.map((param) => param.name));
  for (const name of Object.keys(params)) if (!known.has(name)) problem(`params/${name}`, "is not a parameter of this operation");

  const checked: Checked = { pathParams: {}, query: {}, headers: {}, body: undefined };
  for (const param of operation.params) {
    const value = params[param.name];
    const path = `params/${param.name}`;
    if (value === undefined) {
      if (param.required) problem(path, "is required");
      continue;
    }
    for (const found of validateValue(param.schema, value, dialect)) problem(found.path === "" ? path : `${path}/${found.path}`, found.problem);
    const text = String(value);
    if (param.in === "path") {
      const encoded = encodeURIComponent(text);
      if (text === "" || text === "." || text === ".." || LEAVES_SEGMENT.test(text)) problem(path, "is not a usable path segment");
      else if (encoded.length > PATH_PARAM_LIMIT) problem(path, `must be at most ${PATH_PARAM_LIMIT} characters once encoded`);
      checked.pathParams[param.name] = encoded;
    }
    else if (param.in === "query") checked.query[param.name] = text;
    else if (!HEADER_VALUE.test(text)) problem(path, "has characters a header cannot carry");
    else checked.headers[param.name] = text;
  }

  if (input.body !== undefined && operation.body === null) problem("body", "is not accepted by this operation");
  if (input.body === undefined && operation.body?.required) problem("body", "is required");
  if (input.body !== undefined && operation.body !== null) {
    for (const found of validateValue(operation.body.schema, input.body, dialect)) problem(found.path === "" ? "body" : `body/${found.path}`, found.problem);
    checked.body = JSON.stringify(input.body);
  }
  return problems.length > 0 ? problems.slice(0, MAX_PROBLEMS) : checked;
}

function requestUrl(deps: PoppyDeps, operation: ApiOperation, checked: Checked, endpoints: readonly string[]): URL | undefined {
  const server = new URL(operation.serverUrl);
  const basePath = server.pathname.replace(/\/+$/, "");
  let unfilled = false;
  const filled = operation.pathTemplate.replace(PATH_PLACEHOLDER, (_placeholder, name: string) => {
    const value = checked.pathParams[name];
    if (value === undefined) unfilled = true;
    return value ?? "";
  });
  if (unfilled || /[{}]/.test(filled)) return undefined;
  const url = new URL(server);
  url.pathname = basePath + filled;
  for (const [name, value] of Object.entries(checked.query)) url.searchParams.set(name, value);
  if (!usesAllowedScheme(deps, url) || url.origin !== server.origin) return undefined;
  if (!(url.pathname === basePath || url.pathname.startsWith(`${basePath}/`))) return undefined;
  if (endpoints.some((endpoint) => isUnder(endpointKey(url), endpoint))) return undefined;
  return url;
}

function challengeOf(header: string | null): { error: string | null; scopes: string[] } {
  if (header === null) return { error: null, scopes: [] };
  const error = /\berror="([^"]*)"/i.exec(header)?.[1] ?? null;
  const scopes = (/\bscope="([^"]*)"/i.exec(header)?.[1] ?? "").split(/\s+/).filter((scope) => scope !== "");
  return { error, scopes };
}

function bodyError(body: string): { code: string | null; extension: string | null } {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!isObject(parsed)) return { code: null, extension: null };
    return {
      code: typeof parsed.error === "string" ? parsed.error : null,
      extension: typeof parsed.extension === "string" ? parsed.extension : null,
    };
  }
  catch {
    return { code: null, extension: null };
  }
}

function rateLimited(waitMs: number | null): ApiError {
  const seconds = waitMs === null ? null : Math.max(1, Math.ceil(waitMs / 1_000));
  return apiError("rate_limited", seconds === null
    ? "The Company is limiting requests. Try again later."
    : `The Company is limiting requests. Wait ${seconds} seconds before trying again.`);
}

async function stoppedResult(deps: PoppyDeps, scope: PoppyCallScope, domain: string, code: StoppedCode): Promise<ApiError> {
  switch (code) {
    case "invalid_session":
      return apiError("invalid_session", "The Company did not accept this deployment's Session. Nothing was sent again.");
    case "session_ended":
      return apiError("session_ended", "The Company ended the Session twice. Nothing was sent again.");
    case "version_unsupported":
      await discoverCompany(deps, domain, { fresh: true, userId: scope.userId });
      return apiError("version_unsupported", "The Company no longer accepts this protocol version. Nothing was sent again.");
    case "rate_limited":
      return rateLimited(null);
    case "too_large":
      return apiError("response_too_large", "The Company's answer was larger than 1 MB and was not read.");
    case "extensions_changed":
      return apiError("extension_required", "The Company needs a Poppy extension this deployment does not support yet.");
  }
}

function contentTypeOf(headers: Headers): string | null {
  const value = headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  return CONTENT_TYPE.test(value) ? value : null;
}

function answerText(contentType: string | null, body: string): string | null {
  if (body === "" || contentType === null) return null;
  if (JSON_CONTENT_TYPE.test(contentType)) {
    try {
      return JSON.stringify(parseJsonStrict(body));
    }
    catch {
      return body;
    }
  }
  return contentType.startsWith("text/") ? body : null;
}

function answeredResult(
  domain: string,
  answer: Extract<CompanyAnswer, { type: "answered" }>,
  resent: number,
): PoppyToolResult<PoppyApiCallData> {
  const { status, headers, body } = answer;
  if (status >= 300 && status < 400) return apiError("company_redirect", "The Company answered with a redirect, which is never followed.");
  const challenge = challengeOf(headers.get("www-authenticate"));
  const company = bodyError(body);
  if (status === 401) {
    return apiError("sign_in_required", `This operation needs the user's account at ${domain}. Scopes ${cleanScopes(challenge.scopes)}.`);
  }
  if (status === 403 && (challenge.error === "insufficient_scope" || company.code === "insufficient_scope")) {
    return apiError("insufficient_scope", `This operation needs more access to the user's account at ${domain}. Scopes ${cleanScopes(challenge.scopes)}.`);
  }
  if (status === 403 && company.code === "extension_required") {
    const name = (company.extension ?? "").replace(EXTENSION_UNSAFE, "").slice(0, 100) || "unnamed";
    return apiError("extension_required", `The Company needs the Poppy extension ${name}, which this deployment does not support yet.`);
  }

  const contentType = contentTypeOf(headers);
  const text = answerText(contentType, body);
  const companyText = text === null
    ? []
    : budgetCompanyText([toCompanyText(domain, text)], COMPANY_TEXT_LIMIT).filter((item): item is CompanyText => item !== null);
  return {
    status: "ok",
    company: domain,
    data: {
      httpStatus: status,
      contentType,
      bytes: Buffer.byteLength(body),
      truncated: companyText.some((item) => item.truncated),
      resent,
    },
    companyText,
  };
}

function isStrictJson(text: string): boolean {
  try {
    parseJsonStrict(text);
    return true;
  }
  catch {
    return false;
  }
}

export function storedOutcomeResult(domain: string, status: number, body: Uint8Array): PoppyToolResult<PoppyApiCallData> {
  const text = Buffer.from(body).toString("utf8");
  const contentType = isStrictJson(text) ? "application/json" : "text/plain";
  return answeredResult(domain, { type: "answered", status, headers: new Headers({ "content-type": contentType }), body: text }, 0);
}

const OPERATIONS_NOT_LISTED = "The Company needs the Poppy extension operations, which it does not list for this deployment.";

function needsOperations(answer: Extract<CompanyAnswer, { type: "answered" }>): boolean {
  if (answer.status !== 403) return false;
  const { code, extension } = bodyError(answer.body);
  return code === "extension_required" && extension === OPERATIONS_EXTENSION.name;
}

function listsOperations(company: CompanyRow): boolean {
  return declaredExtensionsFor(company.document.extensions).some(({ name, version }) =>
    name === OPERATIONS_EXTENSION.name && version === OPERATIONS_EXTENSION.version);
}

function company403(answer: Extract<CompanyAnswer, { type: "answered" }>): string | null {
  return bodyError(answer.body).code;
}

function approvalPark(deps: PoppyDeps, row: OperationRow): PoppyApprovalPark {
  return { status: "park", act: "approval", operationRowId: row.id, url: actPageUrl(deps.config, "approval", row.id) };
}

async function challengeResult(deps: PoppyDeps, input: {
  scope: PoppyCallScope;
  target: SessionTarget;
  accountId: string | null;
  stored: StoredRequest;
  callKey: string;
  answer: Extract<CompanyAnswer, { type: "answered" }>;
}): Promise<PoppyApiCallResult> {
  const version = implementedFor(input.target.company.metadata?.documentVersion ?? "");
  if (version === undefined) return apiError("company_protocol_error", UNDECLARED_APPROVAL);
  const session = await ensureSession(deps, { ...input.target.scope, accountId: input.accountId }, version);
  if (!offersOperations(session.poppyExtensions)) return apiError("company_protocol_error", UNDECLARED_APPROVAL);
  let parsedBody: unknown;
  try {
    parsedBody = parseJsonStrict(input.answer.body);
  }
  catch {
    return apiError("company_operation_invalid", INVALID_OPERATION);
  }
  const challenge = parseApprovalRequired(input.answer.status, parsedBody);
  if (challenge === "invalid" || challenge === "not_a_challenge") return apiError("company_operation_invalid", INVALID_OPERATION);
  const recorded = await recordOperationChallenge(deps, {
    userId: input.scope.userId,
    addedCompanyId: input.target.scope.addedCompanyId,
    accountId: input.accountId,
    sessionId: session.id,
    request: input.stored,
    challenge,
    callKey: input.callKey,
  });
  switch (recorded.kind) {
    case "awaiting":
    case "in_flight":
      return approvalPark(deps, recorded.row);
    case "held":
      return { status: "unknown_outcome", reference: recorded.unknownRow.id };
    case "invalid":
      return apiError("company_protocol_error", "The Company changed the terms of an Operation without a new revision. Nothing was recorded.");
  }
}

const UNDECLARED_APPROVAL = "The Company asked for an Approval in a Session that did not declare the Operations extension. Nothing was recorded.";
const INVALID_OPERATION = "The Company asked for an Approval with an Operation this deployment cannot read. Nothing was recorded.";

function outcomeOf(deps: PoppyDeps, answer: CompanyAnswer): SendOutcome {
  if (answer.type === "answered") {
    return { kind: "answered", status: answer.status, retryAfterMs: retryAfterMs(answer.headers.get("retry-after"), deps.now()) ?? null };
  }
  return answer.type === "maybe_sent" ? { kind: "no_answer" } : { kind: "not_sent" };
}

export async function callApi(deps: PoppyDeps, scope: PoppyCallScope, input: PoppyApiCallInput): Promise<PoppyApiCallResult> {
  const followUpKey = requestIdFor(deps.requestIdKey, scope, "follow_up");
  const followUp = await followUpStep(deps, scope.userId, followUpKey);
  if (followUp.kind === "park") return followUp.park;
  if (followUp.kind === "settled") return signInError(followUp.code, normalizeDomain(input.domain) ?? input.domain);
  const found = await indexFor(deps, scope, input);
  if ("status" in found) return found;
  const { added, index } = found;
  const { domain } = added;
  const operation = operationOf(index, input.operation, input.api);
  if ("status" in operation) return operation;
  if (operation.unsupported !== null) {
    return apiError("unsupported_operation", `This operation cannot be called: ${operation.unsupported}.`);
  }
  const checked = checkArguments(operation, input, index.apis[operation.api]!.dialect);
  if (Array.isArray(checked)) {
    const listed = checked.map((problem) => `${problem.path === "" ? "value" : problem.path} ${problem.problem}`).join("; ");
    return apiError("invalid_arguments", `The arguments do not fit the operation: ${listed}.`);
  }
  const url = requestUrl(deps, operation, checked, protocolEndpoints(added.company));
  if (!url) {
    return apiError("invalid_arguments", "The parameters would send the request outside the operation's address.");
  }
  const modelHeaders = Object.fromEntries(Object.entries(checked.headers).filter(([name]) => !isReservedHeader(name)));
  const body = checked.body === undefined ? undefined : new Uint8Array(Buffer.from(checked.body, "utf8"));

  const idempotencyKey = operation.acceptsIdempotencyKey && !SAFE_METHODS.has(operation.method)
    ? idempotencyKeyFor(deps.requestIdKey, scope)
    : undefined;
  const headers: Record<string, string> = {
    accept: "application/json",
    ...(checked.body === undefined ? {} : { "content-type": "application/json" }),
    ...modelHeaders,
    ...(idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey }),
  };
  const target: SessionTarget = {
    scope: { userId: scope.userId, addedCompanyId: added.added.id, eveSessionId: scope.eveSessionId, accountId: null },
    company: added.company,
    companyUserId: added.added.companyUserId!,
    apiOperation: { serverUrl: operation.serverUrl, pathTemplate: operation.pathTemplate },
  };

  let attempt = 1;
  let delaySoFarMs = 0;
  let resent = 0;
  let restarted = false;
  let rediscovered = false;
  let accountId = followUp.kind === "send" ? followUp.accountId : input.account ?? null;
  let chosen = followUp.kind === "send";
  const companyUrl = { base: operation.serverUrl, path: operation.pathTemplate, params: checked.pathParams, query: checked.query };
  const stored: StoredRequest = {
    method: operation.method,
    url: url.href,
    headers: resendHeaders(headers, Object.keys(modelHeaders)),
    body: body ?? null,
    companyUrl,
    apiOperation: target.apiOperation!,
  };
  await sweepOperations(deps, scope.userId);
  const earlier = await findCallOperation(deps, scope.userId, followUpKey);
  if (earlier?.state === "unknown") return { status: "unknown_outcome", reference: earlier.id };
  if (earlier) return approvalPark(deps, earlier);
  const hold = await findHold(deps, { userId: scope.userId, addedCompanyId: added.added.id, accountId, digest: requestDigest(stored) });
  if (hold?.state === "unknown") return { status: "unknown_outcome", reference: hold.id };
  if (hold) return approvalPark(deps, hold);
  for (;;) {
    const answer = await companyRequest(deps, {
      step: "api_call",
      method: operation.method,
      url: companyUrl,
      headers,
      body,
      resend: "never",
      ...API_CALL_CAPS,
      company: domain,
      userId: scope.userId,
      target,
      ...(accountId === null ? {} : { auth: { kind: "account" as const, accountId } }),
    });
    if (answer.type === "signed_out") return signInError("signed_out", domain);
    if (answer.type === "refused" && answer.reason === ACCOUNT_NOT_THE_CALLERS) {
      return apiError("account_unknown", `That account is not one of the user's accounts at ${domain}. poppy_companies lists them.`);
    }
    if (answer.type === "challenge") {
      if (chosen) return signInError("scope_not_granted", domain);
      const meta = readSignInMetadata(added.company);
      if ("refused" in meta) return signInError(meta.refused, domain);
      const choice = chooseAccount(deps, {
        accounts: await accountsFor(deps, scope.userId, added.added.id, meta.issuer),
        needed: answer.scopes ?? (operation.signIn.required ? operation.signIn.scopes : null),
        sentWith: answer.accountId,
        requested: input.account ?? null,
      });
      if (choice.kind === "error") return signInError(choice.code, domain);
      if (choice.kind === "sign_in") {
        return signInForChallenge(deps, {
          userId: scope.userId,
          addedCompanyId: added.added.id,
          domain,
          needed: answer.scopes ?? operation.signIn.scopes,
          target: choice.target,
          followUp: { key: followUpKey, tool: "poppy_api_call" },
        });
      }
      accountId = choice.accountId;
      chosen = true;
      resent++;
      continue;
    }
    if (answer.type === "stopped") {
      if (answer.code !== "session_ended" || restarted) return stoppedResult(deps, scope, domain, answer.code);
      restarted = true;
      resent++;
      continue;
    }
    if (answer.type === "refused" && answer.reason === "not_allowed") return apiError("company_not_allowed", `This deployment does not allow ${domain}.`);
    if (answer.type === "redirect") return apiError("company_redirect", "The Company answered with a redirect, which is never followed.");

    const outcome = outcomeOf(deps, answer);
    const decision = decideAfterSend(operation.method, outcome, attempt, delaySoFarMs);
    if (decision.next === "resend") {
      await deps.sleep(decision.delayMs);
      delaySoFarMs += decision.delayMs;
      attempt++;
      resent++;
      continue;
    }
    if (decision.next === "unknown_outcome") {
      return { status: "unknown_outcome", reference: idempotencyKey ?? requestIdFor(deps.requestIdKey, scope, "api_call") };
    }
    if (outcome.kind === "answered" && outcome.status === 429) return rateLimited(outcome.retryAfterMs);
    if (answer.type === "answered" && answer.status === 403 && company403(answer) === "approval_required") {
      return challengeResult(deps, { scope, target, accountId, stored, callKey: followUpKey, answer });
    }
    if (answer.type === "answered" && !rediscovered && needsOperations(answer)) {
      rediscovered = true;
      const fresh = await discoverCompany(deps, domain, { fresh: true, userId: scope.userId });
      if (!fresh.ok || !listsOperations(fresh.company)) return apiError("extension_required", OPERATIONS_NOT_LISTED);
      target.company = fresh.company;
      resent++;
      continue;
    }
    if (answer.type === "answered") return answeredResult(domain, answer, resent);
    return outcome.kind === "no_answer"
      ? apiError("company_unavailable", "The Company did not answer.")
      : apiError("company_unreachable", "The request could not be sent to the Company.");
  }
}
