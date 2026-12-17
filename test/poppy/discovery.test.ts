import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { poppyAddedCompanies, poppyCompanies, poppyWireLog } from "../../server/db/schema/poppy";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import { cacheSeconds, discoverCompany, normalizeDomain } from "../../server/utils/poppy/discovery";
import type { DiscoveryResult } from "../../server/utils/poppy/discovery";
import { createMockCompany, expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import type { MockKnobs } from "./mock-company/knobs";
import { resolveNoAgent, testConfig, testDeps, TEST_ALLOWLIST } from "./helpers/deps";
import { insertUser, proposeCompany } from "./helpers/fixtures";

const HOUR_MS = 60 * 60 * 1_000;

let mock: MockCompany | undefined;

afterEach(() => {
  if (mock) expectNoViolations(mock);
  mock = undefined;
});

async function setup(knobs: Partial<MockKnobs> = {}, overrides: Partial<PoppyDeps> = {}) {
  const created = createMockCompany({ resolveAgent: resolveNoAgent, knobs });
  mock = created;
  const deps = await testDeps(created, overrides);
  const userId = await insertUser(deps.db, "alice");
  return { deps, userId };
}

async function proposed(knobs: Partial<MockKnobs> = {}, overrides: Partial<PoppyDeps> = {}, domain = "mock.test") {
  const context = await setup(knobs, overrides);
  await proposeCompany(context.deps.db, context.userId, domain);
  return context;
}

function company(result: DiscoveryResult) {
  if (!result.ok) throw new Error(`discovery failed with ${result.code}`);
  return result.company;
}

const requests = () => mock?.requests ?? [];
const hostsRequested = () => requests().map((request) => `${request.host}${request.path}`);

describe("normalizeDomain", () => {
  it.each([
    ["Mock.Test", "mock.test"],
    ["mock.test.", "mock.test"],
    [" mock.test ", "mock.test"],
    ["localhost:4010", "localhost:4010"],
    ["www.cliffside-retail.com", "www.cliffside-retail.com"],
  ])("normalizes %j to %j", (input, expected) => {
    expect(normalizeDomain(input)).toBe(expected);
  });

  it.each([
    "https://mock.test", "mock.test/path", "mock.test:443", "user@mock.test", "127.0.0.1", "[::1]", "::1", "",
    "mock..test", "-mock.test", "mock.test..", "localhost:0", "localhost:70000", "mo ck.test", "mötley.test", "mock.test?x",
  ])("rejects %j", (input) => {
    expect(normalizeDomain(input)).toBeNull();
  });
});

describe("discoverCompany preconditions", () => {
  it("returns not_proposed and sends nothing without a proposed or added row", async () => {
    const { deps } = await setup();
    expect(await discoverCompany(deps, "mock.test", { fresh: false, userId: null })).toEqual({ ok: false, code: "not_proposed" });
    expect(requests()).toEqual([]);
  });

  it("returns blocked for printwithpoppy.com and its subdomains and sends nothing", async () => {
    const { deps, userId } = await setup({}, {
      config: testConfig({ companyAllowlist: [...TEST_ALLOWLIST, "printwithpoppy.com", "shop.printwithpoppy.com"] }),
    });
    await proposeCompany(deps.db, userId, "printwithpoppy.com");
    for (const domain of ["printwithpoppy.com", "shop.printwithpoppy.com", "PrintWithPoppy.com."]) {
      expect(await discoverCompany(deps, domain, { fresh: true, userId })).toEqual({ ok: false, code: "blocked" });
    }
    expect(requests()).toEqual([]);
  });

  it("returns not_allowed off the allowlist and sends nothing", async () => {
    const { deps, userId } = await setup();
    await proposeCompany(deps.db, userId, "evil.test");
    expect(await discoverCompany(deps, "evil.test", { fresh: true, userId })).toEqual({ ok: false, code: "not_allowed" });
    expect(await discoverCompany(deps, "https://mock.test", { fresh: true, userId })).toEqual({ ok: false, code: "not_allowed" });
    expect(requests()).toEqual([]);
  });

  it("lets another app user's added row stand for the shared Company row", async () => {
    const { deps, userId } = await proposed();
    const discovered = company(await discoverCompany(deps, "mock.test", { fresh: false, userId }));
    await deps.db.update(poppyAddedCompanies)
      .set({ status: "added", companyId: discovered.id, companyUserId: "usr_x" })
      .where(eq(poppyAddedCompanies.userId, userId));
    const bob = await insertUser(deps.db, "bob");
    expect(await discoverCompany(deps, "mock.test", { fresh: true, userId: bob })).toMatchObject({ ok: true });
  });
});

describe("discoverCompany documents", () => {
  it("stores the Company with its domain as identifier when the protected resource metadata answers 404", async () => {
    const { deps, userId } = await proposed({ prmStatus: 404 });
    const row = company(await discoverCompany(deps, "mock.test", { fresh: false, userId }));
    expect(row).toMatchObject({
      identifier: "https://mock.test",
      domain: "mock.test",
      requestedDomains: ["mock.test"],
      name: "Mock Company",
      metadata: {
        documentUrl: "https://mock.test/.well-known/poppy.json",
        documentVersion: "1.0",
        issuer: null,
        conversationEndpoint: "https://api.mock.test/poppy/conversations",
        sessionDestinations: ["https://api.mock.test/poppy/conversations"],
        extensions: ["example.com/gift-wrap", "operations", "links", "disclosures"],
        protectedResourceMetadata: null,
        issuerMetadata: null,
      },
    });
    expect(row.id).toMatch(/^pco_[A-Za-z0-9_-]{22}$/);
    expect(row.document).toMatchObject({ organization: { domain: "mock.test" }, unknown_field: { ignored: true } });
    expect(hostsRequested()).toEqual(["mock.test/.well-known/poppy.json", "mock.test/.well-known/oauth-protected-resource"]);
    expect(await deps.db.select().from(poppyAddedCompanies)).toMatchObject([{ status: "proposed", companyId: null }]);
  });

  it("writes Wire log rows for the app user with no Poppy-* header on any request", async () => {
    const { deps, userId } = await proposed();
    await discoverCompany(deps, "mock.test", { fresh: false, userId });
    expect(requests().flatMap((request) => Object.keys(request.headers).filter((name) => name.startsWith("poppy-")))).toEqual([]);
    expect(await deps.db.select().from(poppyWireLog)).toMatchObject([
      { userId, company: "mock.test", step: "poppy_json", status: 200, outcome: "answered" },
      { userId, company: "mock.test", step: "protected_resource", status: 404, outcome: "answered" },
    ]);
  });

  it("follows the apex-to-www redirect when both domains are allowlisted", async () => {
    const { deps, userId } = await proposed({ redirectApexToWww: true });
    const row = company(await discoverCompany(deps, "mock.test", { fresh: false, userId }));
    expect(row).toMatchObject({ identifier: "https://www.mock.test", domain: "www.mock.test", requestedDomains: ["mock.test"] });
    expect(row.metadata?.documentUrl).toBe("https://www.mock.test/.well-known/poppy.json");
    expect(hostsRequested()).toEqual([
      "mock.test/.well-known/poppy.json",
      "www.mock.test/.well-known/poppy.json",
      "www.mock.test/.well-known/oauth-protected-resource",
    ]);
  });

  it("returns not_allowed and sends nothing to www when only the apex is allowlisted", async () => {
    const { deps, userId } = await proposed({ redirectApexToWww: true }, {
      config: testConfig({ companyAllowlist: TEST_ALLOWLIST.filter((domain) => domain !== "www.mock.test") }),
    });
    expect(await discoverCompany(deps, "mock.test", { fresh: false, userId })).toEqual({ ok: false, code: "not_allowed" });
    expect(hostsRequested()).toEqual(["mock.test/.well-known/poppy.json"]);
  });

  it.each([
    [{ redirectToUpload: true }, "redirect_rejected"],
    [{ redirectToHttp: true }, "redirect_rejected"],
    [{ oversizedPoppyJson: true }, "too_large"],
    [{ duplicateMembers: true }, "invalid_document"],
    [{ domainMismatch: true }, "domain_mismatch"],
    [{ issuer: true, issuerNotListing: true }, "issuer_unverified"],
    [{ prmStatus: 500 }, "issuer_unverified"],
    [{ prmStatus: "timeout" }, "issuer_unverified"],
    [{ prmStatus: 403 }, "issuer_unverified"],
    [{ versions: { protocol_version: "0.4" } }, "no_compatible_version"],
  ] as const)("fails with %j as %s and stores no Company", async (knobs, code) => {
    const { deps, userId } = await proposed(knobs);
    expect(await discoverCompany(deps, "mock.test", { fresh: false, userId })).toEqual({ ok: false, code });
    expect(await deps.db.select().from(poppyCompanies)).toEqual([]);
  });

  it("never sends a request to the upload path or the http URL", async () => {
    const upload = await proposed({ redirectToUpload: true });
    await discoverCompany(upload.deps, "mock.test", { fresh: false, userId: upload.userId });
    expect(hostsRequested()).toEqual(["mock.test/.well-known/poppy.json", "mock.test/uploads/poppy.json"]);
    expectNoViolations(mock!);

    const plain = await proposed({ redirectToHttp: true });
    await discoverCompany(plain.deps, "mock.test", { fresh: false, userId: plain.userId });
    expect(hostsRequested()).toEqual(["mock.test/.well-known/poppy.json"]);
  });

  it("does not fall back to the domain after a protected resource timeout", async () => {
    const { deps, userId } = await proposed({ prmStatus: "timeout" });
    await discoverCompany(deps, "mock.test", { fresh: false, userId });
    expect(hostsRequested().filter((request) => request.endsWith("oauth-protected-resource")).length).toBe(3);
    expect(await deps.db.select().from(poppyCompanies)).toEqual([]);
  });

  it("uses the issuer as identifier once the issuer lists the domain", async () => {
    const { deps, userId } = await proposed({ issuer: true });
    const row = company(await discoverCompany(deps, "mock.test", { fresh: false, userId }));
    expect(row.identifier).toBe("https://auth.mock.test");
    expect(row.metadata).toMatchObject({
      issuer: "https://auth.mock.test",
      protectedResourceMetadata: { resource: "https://mock.test", authorization_servers: ["https://auth.mock.test"] },
      issuerMetadata: { issuer: "https://auth.mock.test", token_endpoint: "https://auth.mock.test/oauth/token" },
    });
    expect(hostsRequested()).toContain("auth.mock.test/.well-known/oauth-authorization-server");
  });

  it("never contacts an issuer whose host is off the allowlist", async () => {
    const allowlist = TEST_ALLOWLIST.filter((domain) => domain !== "auth.mock.test");
    const { deps, userId } = await proposed({ issuer: true }, { config: testConfig({ companyAllowlist: allowlist }) });
    expect(await discoverCompany(deps, "mock.test", { fresh: false, userId })).toEqual({ ok: false, code: "issuer_unverified" });
    expect(hostsRequested().filter((request) => request.startsWith("auth.mock.test"))).toEqual([]);
  });

  it("returns domain_conflict when the issuer already belongs to another domain", async () => {
    const { deps, userId } = await proposed({ issuer: true });
    await deps.db.insert(poppyCompanies).values({
      id: "pco_other",
      identifier: "https://auth.mock.test",
      domain: "other.test",
      name: "Other",
      document: {},
      fetchedAt: new Date(),
      expiresAt: new Date(),
    });
    expect(await discoverCompany(deps, "mock.test", { fresh: false, userId })).toEqual({ ok: false, code: "domain_conflict" });
    expect(await deps.db.select().from(poppyCompanies)).toHaveLength(1);
  });

  it("uses a compatible supported_versions document on the same host", async () => {
    const { deps, userId } = await proposed({
      versions: { protocol_version: "2.0", supported_versions: { "1.0": "https://mock.test/poppy/1.0.json" } },
    });
    const row = company(await discoverCompany(deps, "mock.test", { fresh: false, userId }));
    expect(row.metadata).toMatchObject({ documentUrl: "https://mock.test/poppy/1.0.json", documentVersion: "1.0" });
    expect(row.document).toMatchObject({ protocol_version: "1.0" });
    expect(row.document).not.toHaveProperty("supported_versions");
  });

  it("refuses a supported_versions document on another host and sends it nothing", async () => {
    const { deps, userId } = await proposed({
      versions: { protocol_version: "2.0", supported_versions: { "1.0": "https://cdn.mock.test/poppy/1.0.json" } },
    });
    expect(await discoverCompany(deps, "mock.test", { fresh: false, userId })).toEqual({ ok: false, code: "no_compatible_version" });
    expect(requests().map((request) => request.host)).toEqual(["mock.test"]);
  });

  it("discovers the Mock Company on the loopback entry over plain HTTP", async () => {
    const loopback = createMockCompany({ resolveAgent: resolveNoAgent, origin: "http://localhost:4010" });
    mock = loopback;
    const deps = await testDeps(loopback, {
      config: testConfig({ companyAllowlist: ["localhost:4010"], loopbackEntry: "localhost:4010", identityOrigin: "http://localhost:3000" }),
    });
    const userId = await insertUser(deps.db, "alice");
    await proposeCompany(deps.db, userId, "localhost:4010");
    const row = company(await discoverCompany(deps, "localhost:4010", { fresh: false, userId }));
    expect(row).toMatchObject({
      identifier: "http://localhost:4010",
      domain: "localhost:4010",
      metadata: { conversationEndpoint: "http://localhost:4010/poppy/conversations" },
    });
  });
});

describe("discoverCompany cache", () => {
  it("serves a second discovery inside the cache time without a request", async () => {
    let clock = Date.parse("2026-12-15T10:00:00Z");
    const { deps, userId } = await proposed({}, { now: () => clock });
    const first = company(await discoverCompany(deps, "mock.test", { fresh: false, userId }));
    expect(first.expiresAt.getTime()).toBe(clock + HOUR_MS);
    const sent = requests().length;

    clock += HOUR_MS - 1_000;
    expect(company(await discoverCompany(deps, "mock.test", { fresh: false, userId })).id).toBe(first.id);
    expect(requests()).toHaveLength(sent);

    expect(company(await discoverCompany(deps, "mock.test", { fresh: true, userId })).id).toBe(first.id);
    expect(requests().length).toBeGreaterThan(sent);

    const afterFresh = requests().length;
    clock += 2 * HOUR_MS;
    await discoverCompany(deps, "mock.test", { fresh: false, userId });
    expect(requests().length).toBeGreaterThan(afterFresh);
    expect(await deps.db.select().from(poppyCompanies)).toHaveLength(1);
  });

  it("clamps Cache-Control max-age to a minute and a day", async () => {
    let clock = Date.parse("2026-12-15T10:00:00Z");
    const { deps, userId } = await proposed({ cacheControl: "public, max-age=5" }, { now: () => clock });
    expect(company(await discoverCompany(deps, "mock.test", { fresh: false, userId })).expiresAt.getTime()).toBe(clock + 60_000);
    mock!.knobs.cacheControl = "max-age=9999999";
    clock += 1;
    expect(company(await discoverCompany(deps, "mock.test", { fresh: true, userId })).expiresAt.getTime()).toBe(clock + 24 * HOUR_MS);
  });

  it("reads max-age and falls back to an hour", () => {
    expect(cacheSeconds(null)).toBe(3_600);
    expect(cacheSeconds("no-store")).toBe(3_600);
    expect(cacheSeconds("s-maxage=10, max-age=600")).toBe(600);
    expect(cacheSeconds("max-age=\"120\"")).toBe(120);
  });
});
