import { eq } from "drizzle-orm";
import { decodeJwt } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { poppySessions } from "../../server/db/schema/poppy";
import { callApi } from "../../server/utils/poppy/api-call";
import { discoverCompany } from "../../server/utils/poppy/discovery";
import { offersOperations } from "../../server/utils/poppy/operations";
import { expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import type { MockKnobs } from "./mock-company/knobs";
import { fakeClock } from "./helpers/clock";
import { companyWithAgent } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";

const OPERATIONS = "\"operations\";v=\"3\"";

let mock: MockCompany | undefined;
let env: Awaited<ReturnType<typeof withPoppyEnv>>;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => {
  if (mock) expectNoViolations(mock);
  mock = undefined;
});

async function setup(knobs: Partial<MockKnobs> = {}) {
  const made = await companyWithAgent({ knobs: { links: false, disclosures: false, ...knobs }, clock: fakeClock() });
  mock = made.mock;
  const { deps } = made;
  const alice = await insertUser(deps.db, "alice");
  await markAdded(deps, alice, "mock.test");
  let calls = 0;
  const call = (operation: string, params: Record<string, string> = {}, body?: Record<string, unknown>) =>
    callApi(deps, { userId: alice, eveSessionId: "eve_1", callId: `call_${++calls}` }, {
      domain: "mock.test", operation, params, ...(body === undefined ? {} : { body }),
    });
  const shop = () => made.mock.ledger().requests.filter((request) => new URL(request.url).pathname.startsWith("/shop/"));
  return { deps, alice, call, shop, mock: made.mock };
}

const sessionSids = (mockCompany: MockCompany) =>
  mockCompany.requests.filter((entry) => entry.path.startsWith("/shop/")).map((entry) => ({
    sid: decodeJwt(entry.headers["poppy-session"]!).sid as string,
    extensions: entry.headers["poppy-extensions"] ?? null,
  }));

describe("offersOperations", () => {
  it("is true only when the Session value declares operations version 3", () => {
    expect(offersOperations(OPERATIONS)).toBe(true);
    expect(offersOperations(`"example.com/gift-wrap";v="1", ${OPERATIONS}`)).toBe(true);
    expect(offersOperations("")).toBe(false);
    expect(offersOperations("\"operations\";v=\"2\"")).toBe(false);
    expect(offersOperations("\"operations\";v=3")).toBe(false);
    expect(offersOperations("\"example.com/operations\";v=\"3\"")).toBe(false);
  });
});

describe("Operations negotiation", () => {
  it("declares operations version 3 on every request to a Company that lists it", async () => {
    const { call, shop } = await setup();
    await call("listProducts");
    await call("getProduct", { id: "sku-1" });
    const sent = shop();
    expect(sent.length).toBeGreaterThanOrEqual(2);
    for (const request of sent) expect(request.extensions).toBe(OPERATIONS);
  });

  it("moves the next request to a new Session without the header when the Company drops operations", async () => {
    const { deps, call, mock: company } = await setup();
    await call("listProducts");
    company.knobs.operations = false;
    expect(await discoverCompany(deps, "mock.test", { fresh: true, userId: null })).toMatchObject({ ok: true });
    await call("listProducts");
    await call("getProduct", { id: "sku-1" });
    const [first, ...later] = sessionSids(company);
    expect(first).toEqual({ sid: expect.any(String), extensions: OPERATIONS });
    expect(later).toHaveLength(2);
    for (const request of later) expect(request).toEqual({ sid: later[0]!.sid, extensions: null });
    expect(later[0]!.sid).not.toBe(first!.sid);
    const rows = await deps.db.select().from(poppySessions).where(eq(poppySessions.poppyExtensions, OPERATIONS));
    expect(rows).toMatchObject([{ endReason: "extensions_changed" }]);
  });

  it("rediscovers once on extension_required and sends again in a new Session when the Company now lists operations", async () => {
    const { call, mock: company } = await setup({ operations: false });
    company.knobs.operations = true;
    const result = await call("requestExchange", { order_id: "ord_1" }, { item_id: "itm_ok", replacement_sku: "stormline-insulated-m" });
    expect(result).not.toMatchObject({ code: "extension_required" });
    const exchanges = sessionSids(company);
    expect(exchanges.map((request) => request.extensions)).toEqual([null, OPERATIONS]);
    expect(exchanges[1]!.sid).not.toBe(exchanges[0]!.sid);
    const discoveries = company.requests.filter((entry) => entry.path === "/.well-known/poppy.json");
    expect(discoveries.length).toBeGreaterThanOrEqual(2);
  });

  it("answers extension_required after one rediscovery when the Company still does not list operations", async () => {
    const { call, mock: company } = await setup({ operations: false });
    const before = company.requests.filter((entry) => entry.path === "/.well-known/poppy.json").length;
    const result = await call("requestExchange", { order_id: "ord_1" }, { item_id: "itm_ok", replacement_sku: "stormline-insulated-m" });
    expect(result).toMatchObject({ status: "error", code: "extension_required" });
    expect(sessionSids(company)).toHaveLength(1);
    expect(company.requests.filter((entry) => entry.path === "/.well-known/poppy.json").length).toBe(before + 1);
    expect(company.ledger().operations).toEqual([]);
  });
});
