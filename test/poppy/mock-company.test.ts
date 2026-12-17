import { afterEach, describe, expect, it } from "vitest";
import { createSafeFetch } from "../../server/utils/poppy/fetch";
import type { SafeRequest } from "../../server/utils/poppy/fetch";
import { createMockCompany, expectNoViolations, expectViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { VIOLATION_IDS } from "./mock-company/violations";
import type { ViolationId } from "./mock-company/violations";
import { resolveNoAgent } from "./helpers/deps";

function get(url: string, headers: Record<string, string> = {}): SafeRequest {
  return { method: "GET", url: new URL(url), headers, timeoutMs: 5_000, maxBytes: 100_000 };
}

let mock: MockCompany;
let declared: ViolationId[] | undefined;

afterEach(() => {
  if (declared) expectViolations(mock, declared);
  else expectNoViolations(mock);
  declared = undefined;
});

describe("Mock Company discovery half", () => {
  it("serves poppy.json for mock.test to a plain safe fetcher", async () => {
    mock = createMockCompany({ resolveAgent: resolveNoAgent });
    const answer = await createSafeFetch({ transport: mock.transport, lookup: mock.lookup })(get("https://mock.test/.well-known/poppy.json"));
    expect(answer.type).toBe("answered");
    if (answer.type !== "answered") return;
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toMatchObject({
      protocol_version: "1.0",
      organization: { domain: "mock.test" },
      agent: { protocols: expect.arrayContaining([{ type: "poppy", endpoint: "https://api.mock.test/poppy/conversations", description: expect.any(String) }]) },
    });
    expect(mock.requests).toMatchObject([{ method: "GET", host: "mock.test", path: "/.well-known/poppy.json" }]);
  });

  it("resolves internal.test to a private address, so the fetcher sends it nothing", async () => {
    mock = createMockCompany({ resolveAgent: resolveNoAgent });
    const safeFetch = createSafeFetch({ transport: mock.transport, lookup: mock.lookup });
    expect(await safeFetch(get("https://internal.test/poppy/conversations"))).toEqual({ type: "refused", reason: "private_address" });
    expect(mock.requests).toEqual([]);
  });

  it("serves every URL on the loopback origin with organization.domain localhost:4010", async () => {
    mock = createMockCompany({ resolveAgent: resolveNoAgent, origin: "http://localhost:4010" });
    const safeFetch = createSafeFetch({ transport: mock.transport, lookup: mock.lookup, loopbackEntry: "localhost:4010" });
    const answer = await safeFetch(get("http://localhost:4010/.well-known/poppy.json"));
    expect(answer.type === "answered" && JSON.parse(answer.body)).toMatchObject({
      organization: { domain: "localhost:4010" },
      agent: { protocols: expect.arrayContaining([expect.objectContaining({ endpoint: "http://localhost:4010/poppy/conversations" })]) },
    });
  });
});

const TAMPERS: Record<ViolationId, (mock: MockCompany) => Promise<unknown>> = {
  "discovery.poppy_header": (target) =>
    createSafeFetch({ transport: target.transport, lookup: target.lookup })(
      get("https://mock.test/.well-known/poppy.json", { "Poppy-Version": "1.0" }),
    ),
};

describe("Mock Company violation catalogue", () => {
  for (const id of VIOLATION_IDS) {
    it(`records exactly ${id} for its tamper`, async () => {
      mock = createMockCompany({ resolveAgent: resolveNoAgent });
      await TAMPERS[id](mock);
      declared = [id];
    });
  }

  it("has a tamper for every violation id", () => {
    mock = createMockCompany({ resolveAgent: resolveNoAgent });
    expect(Object.keys(TAMPERS).sort()).toEqual([...VIOLATION_IDS].sort());
  });
});

describe("violation helpers", () => {
  it("fail on an undeclared violation and on a missing declared one", async () => {
    mock = createMockCompany({ resolveAgent: resolveNoAgent });
    expect(() => expectViolations(mock, ["discovery.poppy_header"])).toThrow(/expected the violations/);
    await TAMPERS["discovery.poppy_header"](mock);
    expect(() => expectNoViolations(mock)).toThrow(/discovery.poppy_header/);
    declared = ["discovery.poppy_header"];
  });
});
