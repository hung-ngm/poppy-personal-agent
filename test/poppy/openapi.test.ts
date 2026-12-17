import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CompanyMetadata, CompanyRow } from "../../server/db/schema/poppy";
import { findAddedCompany } from "../../server/utils/poppy/added-companies";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import { createSafeFetch } from "../../server/utils/poppy/fetch";
import { newLocalId } from "../../server/utils/poppy/ids";
import { findOperation, loadApiIndex, NODE_BUDGET } from "../../server/utils/poppy/openapi";
import type { ApiIndex, ApiOperation } from "../../server/utils/poppy/openapi";
import { createMockCompany, expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { OPENAPI_PATH } from "./mock-company/discovery";
import { fakeClock } from "./helpers/clock";
import { baseDeps, resolveNoAgent, testDeps } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";

const DOCUMENT_URL = "https://api.mock.test/specs/openapi.json";

type Served = { status?: number; headers?: Record<string, string>; body?: string };

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
let mock: MockCompany | undefined;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => {
  if (mock) expectNoViolations(mock);
  mock = undefined;
});

function indexOf(result: Awaited<ReturnType<typeof loadApiIndex>>): ApiIndex {
  if ("status" in result) throw new Error(`expected an index, got ${JSON.stringify(result)}`);
  return result;
}

function operation(index: ApiIndex, id: string): ApiOperation {
  const found = findOperation(index, id);
  if (typeof found === "string") throw new Error(`${id} is ${found}`);
  return found;
}

async function mockSetup() {
  mock = createMockCompany({ resolveAgent: resolveNoAgent });
  const deps = await testDeps(mock);
  const alice = await insertUser(deps.db, "alice");
  await markAdded(deps, alice, "mock.test");
  const { company } = (await findAddedCompany(deps, alice, "mock.test"))!;
  const documentFetches = () => mock!.requests.filter((request) => request.path === OPENAPI_PATH);
  return { deps, alice, company, documentFetches };
}

function companyRow(document: Record<string, unknown>, overrides: Partial<CompanyRow> = {}): CompanyRow {
  const now = new Date();
  return {
    id: newLocalId("pco"),
    identifier: "https://mock.test",
    domain: "mock.test",
    requestedDomains: ["mock.test"],
    name: "Mock Company",
    document: { apis: [{ type: "openapi", url: DOCUMENT_URL, description: "Test API" }], ...document },
    metadata: null,
    fetchedAt: now,
    expiresAt: now,
    retryAfterUntil: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function openapi(paths: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ openapi: "3.1.0", info: { title: "t", version: "1" }, paths, ...extra });
}

async function syntheticSetup(serve: (url: URL) => Served, overrides: Partial<PoppyDeps> = {}) {
  const requested: string[] = [];
  const fetch = createSafeFetch({
    lookup: async () => ["203.0.113.10"],
    transport: async (url, init) => {
      init.onConnect();
      requested.push(url.href);
      const served = serve(url);
      const body = new TextEncoder().encode(served.body ?? "");
      return {
        status: served.status ?? 200,
        headers: new Headers({ "content-type": "application/json", ...served.headers }),
        body: (async function* () {
          yield body;
        })(),
      };
    },
  });
  const deps = await baseDeps({ fetch, ...overrides });
  const alice = await insertUser(deps.db, "alice");
  return { deps, alice, requested };
}

const jsonBody = (ref: string) => ({ post: { requestBody: { content: { "application/json": { schema: { $ref: ref } } } }, responses: {} } });

function fanOutSchemas(levels: number, enumSize: number): Record<string, unknown> {
  const schemas: Record<string, unknown> = { D0: { type: "string", enum: Array.from({ length: enumSize }, (_, value) => `v${value}`) } };
  for (let level = 1; level <= levels; level++) {
    const previous = { $ref: `#/components/schemas/D${level - 1}` };
    schemas[`D${level}`] = { anyOf: [previous, previous] };
  }
  return schemas;
}

function logicalNodes(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + logicalNodes(item), 1);
  if (typeof value === "object" && value !== null) return Object.values(value).reduce((sum: number, item) => sum + logicalNodes(item), 1);
  return 1;
}

function indexNodes(index: ApiIndex): number {
  return index.operations.reduce((sum, found) => sum + logicalNodes(found.params.map((param) => param.schema)) + logicalNodes(found.body?.schema ?? null), 0);
}

async function loadSynthetic(document: string, companyDocument: Record<string, unknown> = {}) {
  const { deps, alice } = await syntheticSetup(() => ({ body: document }));
  return loadApiIndex(deps, companyRow(companyDocument), alice);
}

describe("the Mock Company's OpenAPI document", () => {
  it("projects to the expected operations", async () => {
    const { deps, alice, company } = await mockSetup();
    const index = indexOf(await loadApiIndex(deps, company, alice));
    const shop = "https://api.mock.test/shop";
    const projected = index.operations.map((entry) => ({
      id: entry.id,
      method: entry.method,
      path: entry.pathTemplate,
      server: entry.serverUrl,
      signedIn: entry.signIn.required,
      unsupported: entry.unsupported,
      params: entry.params.map((param) => `${param.in}:${param.name}${param.required ? "*" : ""}`),
    }));
    expect(projected).toEqual([
      { id: "listProducts", method: "GET", path: "/products", server: shop, signedIn: false, unsupported: null, params: ["query:q"] },
      { id: "getProduct", method: "GET", path: "/products/{id}", server: shop, signedIn: false, unsupported: null, params: ["path:id*"] },
      { id: "addToCart", method: "POST", path: "/cart/items", server: shop, signedIn: false, unsupported: null, params: [] },
      { id: "listOrders", method: "GET", path: "/orders", server: shop, signedIn: true, unsupported: null, params: [] },
      { id: "addOrderNote", method: "POST", path: "/orders/{id}/note", server: shop, signedIn: true, unsupported: null, params: ["path:id*"] },
      { id: "requestExchange", method: "POST", path: "/orders/{order_id}/exchanges", server: shop, signedIn: false, unsupported: null, params: ["path:order_id*"] },
      { id: "getExchange", method: "GET", path: "/orders/{order_id}/exchanges/{operation_id}", server: shop, signedIn: false, unsupported: null, params: ["path:order_id*", "path:operation_id*"] },
      { id: "postReview", method: "POST", path: "/reviews", server: shop, signedIn: false, unsupported: "remote_ref", params: [] },
      {
        id: "exportConversations",
        method: "GET",
        path: "/poppy/conversations/export",
        server: "https://api.mock.test",
        signedIn: false,
        unsupported: "protocol_endpoint",
        params: [],
      },
      { id: "checkCode", method: "GET", path: "/codes", server: shop, signedIn: false, unsupported: null, params: ["query:code*"] },
      { id: "listDeals", method: "GET", path: "/deals", server: shop, signedIn: false, unsupported: null, params: [] },
      { id: "GET /health", method: "GET", path: "/health", server: shop, signedIn: false, unsupported: null, params: [] },
    ]);
    expect(index).toMatchObject({ dialect: "3.1", skipped: 0, apis: [{ url: "https://api.mock.test/openapi.json", dialect: "3.1" }] });

    const addToCart = operation(index, "addToCart");
    expect(addToCart.acceptsIdempotencyKey).toBe(true);
    expect(addToCart.body).toEqual({
      required: true,
      schema: expect.objectContaining({ required: ["sku", "quantity"], properties: expect.objectContaining({ quantity: { type: "integer", minimum: 1 } }) }),
    });
    expect(operation(index, "listOrders").signIn).toEqual({ required: true, scopes: ["orders:read"] });
    expect(operation(index, "getProduct").acceptsIdempotencyKey).toBe(false);
  });

  it("finds an operation by id or by method and path", async () => {
    const { deps, alice, company } = await mockSetup();
    const index = indexOf(await loadApiIndex(deps, company, alice));
    expect(operation(index, "get /products/{id}").id).toBe("getProduct");
    expect(operation(index, "GET /health").pathTemplate).toBe("/health");
    expect(findOperation(index, "deleteEverything")).toBe("unknown");
    expect(findOperation(index, "getProduct", 1)).toBe("unknown");
  });

  it("fetches the document without a Session header, and once within its expiry", async () => {
    const { deps, alice, company, documentFetches } = await mockSetup();
    await loadApiIndex(deps, company, alice);
    await loadApiIndex(deps, company, alice);
    expect(documentFetches()).toHaveLength(1);
    expect(Object.keys(documentFetches()[0]!.headers).filter((name) => name.startsWith("poppy-"))).toEqual([]);
  });

  it("makes one fetch for ten concurrent loads", async () => {
    const { deps, alice, company, documentFetches } = await mockSetup();
    const results = await Promise.all(Array.from({ length: 10 }, () => loadApiIndex(deps, company, alice)));
    expect(documentFetches()).toHaveLength(1);
    for (const result of results) expect(indexOf(result).operations).toHaveLength(12);
  });

  it("answers no_openapi when the Company lists only other API types", async () => {
    const { deps, alice, company } = await mockSetup();
    const onlyMcp = { ...company, document: { ...company.document, apis: [{ type: "mcp", url: "https://api.mock.test/mcp" }] } };
    expect(await loadApiIndex(deps, onlyMcp, alice)).toEqual({ status: "error", code: "no_openapi", message: "This Company lists no OpenAPI API." });
  });
});

describe("security and scope hints", () => {
  it("reads operation security over the document's and takes the strongest hint", async () => {
    const op = (security?: unknown) => ({ get: { ...(security === undefined ? {} : { security }), responses: {} } });
    const index = indexOf(await loadSynthetic(openapi({
      "/open": op([]),
      "/optional": op([{}, { oauth: ["b"] }]),
      "/default": op(),
      "/union": op([{ oauth: ["a", "b"] }, { other: ["c"] }]),
      "/unhinted": op([{ oauth: ["z"] }]),
    }, { security: [{ oauth: ["a"] }] }), {
      auth: { scope_hints: { a: { changes: "none" }, b: { changes: "reversible" }, c: { changes: "obliterates" } } },
    }));
    const by = (path: string) => operation(index, `GET ${path}`);
    expect(by("/open")).toMatchObject({ signIn: { required: false, scopes: [] }, changes: null });
    expect(by("/optional")).toMatchObject({ signIn: { required: false, scopes: ["b"] }, changes: "reversible" });
    expect(by("/default")).toMatchObject({ signIn: { required: true, scopes: ["a"] }, changes: "none" });
    expect(by("/union")).toMatchObject({ signIn: { required: true, scopes: ["a", "b", "c"] }, changes: "irreversible" });
    expect(by("/unhinted")).toMatchObject({ signIn: { required: true, scopes: ["z"] }, changes: null });
  });
});

describe("operations P5 cannot call", () => {
  it("marks cookie and reserved header parameters, remote references, http servers and protocol endpoints", async () => {
    const get = (extra: Record<string, unknown>) => ({ get: { responses: {}, ...extra } });
    const index = indexOf(await loadSynthetic(openapi({
      "/cookie": get({ parameters: [{ name: "session", in: "cookie", schema: { type: "string" } }] }),
      "/auth": get({ parameters: [{ name: "Authorization", in: "header", schema: { type: "string" } }] }),
      "/poppy": get({ parameters: [{ name: "Poppy-Version", in: "header", schema: { type: "string" } }] }),
      "/remote": get({ parameters: [{ name: "x", in: "query", schema: { $ref: "https://schemas.example/x.json" } }] }),
      "/plain": get({ servers: [{ url: "http://api.mock.test/v1" }] }),
      "/conversations/{id}": get({ servers: [{ url: "https://api.mock.test/poppy" }] }),
      "/form": { post: { requestBody: { content: { "application/x-www-form-urlencoded": { schema: {} } } }, responses: {} } },
      "/fine": get({ parameters: [{ name: "X-Trace", in: "header", schema: { type: "string" } }] }),
    }), { agent: { protocols: [{ type: "poppy", endpoint: "https://api.mock.test/poppy/conversations" }] } }));
    const reason = (ref: string) => operation(index, ref).unsupported;
    expect(reason("GET /cookie")).toBe("cookie_param");
    expect(reason("GET /auth")).toBe("reserved_header");
    expect(reason("GET /poppy")).toBe("reserved_header");
    expect(reason("GET /remote")).toBe("remote_ref");
    expect(reason("GET /plain")).toBe("server_url");
    expect(reason("GET /conversations/{id}")).toBe("protocol_endpoint");
    expect(reason("POST /form")).toBe("body_type");
    expect(reason("GET /fine")).toBeNull();
  });
});

describe("references and servers", () => {
  it("ends a reference cycle with an empty schema", async () => {
    const index = indexOf(await loadSynthetic(openapi({
      "/tree": { post: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } } }, responses: {} } },
    }, {
      components: { schemas: { Node: { type: "object", properties: { name: { type: "string" }, child: { $ref: "#/components/schemas/Node" } } } } },
    })));
    expect(operation(index, "POST /tree").body?.schema).toEqual({ type: "object", properties: { name: { type: "string" }, child: {} } });
  });

  it("expands a reference fan-out within one document budget and in bounded time", async () => {
    const document = openapi({
      "/fan": jsonBody("#/components/schemas/D20"),
      "/small": jsonBody("#/components/schemas/D0"),
    }, { components: { schemas: fanOutSchemas(20, 20_000) } });
    const { deps, alice } = await syntheticSetup(() => ({ body: document }));
    const started = performance.now();
    const index = indexOf(await loadApiIndex(deps, companyRow({}), alice));
    expect(performance.now() - started).toBeLessThan(250);
    expect(indexNodes(index)).toBeLessThanOrEqual(NODE_BUDGET);
    expect(operation(index, "POST /fan")).toMatchObject({ unsupported: "too_complex", params: [], body: null });
    expect(operation(index, "POST /small").unsupported).toBeNull();
    expect(operation(index, "POST /small").body?.schema).toMatchObject({ type: "string" });
  });

  it("shares one node budget across the operations of a document", async () => {
    const index = indexOf(await loadSynthetic(openapi({
      "/first": jsonBody("#/components/schemas/D3"),
      "/second": jsonBody("#/components/schemas/D3"),
      "/tiny": { get: { parameters: [{ name: "q", in: "query", schema: { type: "string" } }], responses: {} } },
    }, { components: { schemas: fanOutSchemas(3, Math.floor(NODE_BUDGET / 10)) } })));
    expect(operation(index, "POST /first").unsupported).toBeNull();
    expect(operation(index, "POST /second").unsupported).toBe("too_complex");
    expect(operation(index, "GET /tiny").unsupported).toBeNull();
    expect(indexNodes(index)).toBeLessThanOrEqual(NODE_BUDGET);
  });

  it("resolves a relative server against the document URL and fills server variables with defaults", async () => {
    const index = indexOf(await loadSynthetic(openapi({
      "/relative": { get: { servers: [{ url: "v2" }], responses: {} } },
      "/templated": {
        get: {
          servers: [{ url: "https://{region}.mock.test/{base}", variables: { region: { default: "api" }, base: { default: "v1" } } }],
          responses: {},
        },
      },
      "/root": { get: { responses: {} } },
    })));
    expect(operation(index, "GET /relative").serverUrl).toBe("https://api.mock.test/specs/v2");
    expect(operation(index, "GET /templated").serverUrl).toBe("https://api.mock.test/v1");
    expect(operation(index, "GET /root").serverUrl).toBe("https://api.mock.test");
  });
});

describe("server origins", () => {
  it("supports a server only on the origin of poppy.json or of the API document", async () => {
    const { deps, alice } = await syntheticSetup(() => ({
      body: openapi({
        "/relative": { get: { servers: [{ url: "/v1" }], responses: {} } },
        "/document": { get: { servers: [{ url: "https://api.mock.test/v1" }], responses: {} } },
        "/company": { get: { servers: [{ url: "https://mock.test/v1" }], responses: {} } },
        "/sibling": { get: { servers: [{ url: "https://www.mock.test/v1" }], responses: {} } },
        "/other": { get: { servers: [{ url: "https://other.test/v1" }], responses: {} } },
        "/port": { get: { servers: [{ url: "https://api.mock.test:8443/v1" }], responses: {} } },
      }),
    }));
    const metadata: CompanyMetadata = {
      documentUrl: "https://mock.test/.well-known/poppy.json",
      documentVersion: "1.0",
      issuer: null,
      conversationEndpoint: null,
      sessionDestinations: [],
      extensions: [],
      protectedResourceMetadata: null,
      issuerMetadata: null,
    };
    const index = indexOf(await loadApiIndex(deps, companyRow({}, { metadata }), alice));
    const reason = (ref: string) => operation(index, ref).unsupported;
    expect(reason("GET /relative")).toBeNull();
    expect(reason("GET /document")).toBeNull();
    expect(reason("GET /company")).toBeNull();
    expect(reason("GET /sibling")).toBe("server_origin");
    expect(reason("GET /other")).toBe("server_origin");
    expect(reason("GET /port")).toBe("server_origin");
  });
});

describe("documents P5 refuses", () => {
  it.each(["2.0", "3.2.0", "3.1"])("answers api_document_unsupported for openapi %s", async (version) => {
    const result = await loadSynthetic(JSON.stringify({ openapi: version, paths: {} }));
    expect(result).toMatchObject({ status: "error", code: "api_document_unsupported" });
  });

  it("answers api_document_unsupported for YAML", async () => {
    expect(await loadSynthetic("openapi: 3.1.0\npaths: {}\n")).toMatchObject({ status: "error", code: "api_document_unsupported" });
  });

  it("answers api_document_unavailable for a 1.2 MB document", async () => {
    const padding = "x".repeat(1_200_000);
    expect(await loadSynthetic(openapi({}, { "x-padding": padding }))).toMatchObject({ status: "error", code: "api_document_unavailable" });
  });

  it("never follows a redirect for the document", async () => {
    const { deps, alice, requested } = await syntheticSetup((url) => (url.pathname === "/specs/openapi.json"
      ? { status: 302, headers: { location: "https://api.mock.test/elsewhere.json" } }
      : { body: openapi({}) }));
    expect(await loadApiIndex(deps, companyRow({}), alice)).toMatchObject({ status: "error", code: "api_document_unavailable" });
    expect(requested).toEqual([DOCUMENT_URL]);
  });

  it("keeps 500 operations and counts the rest as skipped", async () => {
    const paths = Object.fromEntries(Array.from({ length: 501 }, (_, index) => [`/item${index}`, { get: { responses: {} } }]));
    const index = indexOf(await loadSynthetic(openapi(paths)));
    expect(index.operations).toHaveLength(500);
    expect(index.skipped).toBe(1);
  });
});

describe("the index cache", () => {
  it("clamps max-age=5 to 60 seconds", async () => {
    const clock = fakeClock();
    const { deps, alice, requested } = await syntheticSetup(
      () => ({ headers: { "cache-control": "max-age=5" }, body: openapi({ "/a": { get: { responses: {} } } }) }),
      { now: clock.now, sleep: clock.sleep },
    );
    const company = companyRow({});
    await loadApiIndex(deps, company, alice);
    clock.advance(59_000);
    await loadApiIndex(deps, company, alice);
    expect(requested).toHaveLength(1);
    clock.advance(2_000);
    await loadApiIndex(deps, company, alice);
    expect(requested).toHaveLength(2);
  });

  it("does not keep a failed load", async () => {
    let status = 503;
    const { deps, alice, requested } = await syntheticSetup(() => ({ status, body: openapi({}) }));
    const company = companyRow({});
    expect(await loadApiIndex(deps, company, alice)).toMatchObject({ status: "error", code: "api_document_unavailable" });
    status = 200;
    const fetchesAfterFailure = requested.length;
    indexOf(await loadApiIndex(deps, company, alice));
    expect(requested.length).toBe(fetchesAfterFailure + 1);
  });

  it("asks for api when two APIs share an operation id", async () => {
    const { deps, alice } = await syntheticSetup(() => ({ body: openapi({ "/a": { get: { operationId: "same", responses: {} } } }) }));
    const company = companyRow({
      apis: [
        { type: "openapi", url: DOCUMENT_URL, description: "First" },
        { type: "openapi", url: "https://api.mock.test/specs/second.json", description: "Second" },
      ],
    });
    const index = indexOf(await loadApiIndex(deps, company, alice));
    expect(findOperation(index, "same")).toBe("ambiguous");
    expect(operation({ ...index, operations: index.operations.filter((entry) => entry.api === 1) }, "same").api).toBe(1);
    expect(findOperation(index, "same", 0)).toMatchObject({ api: 0 });
  });
});
