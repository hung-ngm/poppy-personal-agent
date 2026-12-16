import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { callApi } from "../../server/utils/poppy/api-call";
import type { PoppyDeps } from "../../server/utils/poppy/deps";
import { readOperationRow } from "../../server/utils/poppy/operations";
import { fakeClock } from "./helpers/clock";
import type { FakeClock } from "./helpers/clock";
import { companyWithAgent } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";

type FakeEvent = { headers: Record<string, string>; params: Record<string, string> };
type Handler = (event: FakeEvent) => Promise<unknown>;

const state = vi.hoisted(() => ({ deps: null as unknown }));

vi.mock("../../server/utils/session", () => ({
  requireSessionUserId: async (event: FakeEvent) => {
    const user = event.headers["x-test-user"];
    if (!user) throw Object.assign(new Error("Unauthorized"), { statusCode: 401 });
    return user;
  },
  readLoginSession: async () => null,
}));

vi.mock("../../server/utils/poppy/deps", async (importOriginal) => ({
  ...await importOriginal<object>(),
  poppyDeps: async () => state.deps,
}));

vi.stubGlobal("defineEventHandler", (handler: Handler) => handler);
vi.stubGlobal("createError", (input: { statusCode: number; statusMessage?: string; data?: unknown }) =>
  Object.assign(new Error(input.statusMessage ?? String(input.statusCode)), { statusCode: input.statusCode, data: input.data }));
vi.stubGlobal("getRequestHeader", (event: FakeEvent, name: string) => event.headers[name.toLowerCase()]);
vi.stubGlobal("getValidatedRouterParams", async (event: FakeEvent, parse: (value: unknown) => unknown) => parse(event.params));

const ORIGIN = "http://localhost:3000";

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
let routes: Record<"list" | "view" | "approve" | "decline" | "check", Handler>;

beforeAll(async () => {
  env = await withPoppyEnv({ POPPY_IDENTITY_ORIGIN: ORIGIN });
  const load = async (path: string) => (await import(path) as { default: Handler }).default;
  routes = {
    list: await load("../../server/api/poppy/operations.get"),
    view: await load("../../server/api/poppy/operations/[id].get"),
    approve: await load("../../server/api/poppy/operations/[id]/approve.post"),
    decline: await load("../../server/api/poppy/operations/[id]/decline.post"),
    check: await load("../../server/api/poppy/operations/[id]/check.post"),
  };
});
afterAll(() => env.restore());

let deps: PoppyDeps;
let clock: FakeClock;
let calls = 0;

beforeEach(async () => {
  clock = fakeClock();
  const made = await companyWithAgent({ clock });
  deps = made.deps;
  state.deps = deps;
  await insertUser(deps.db, "alice");
  await insertUser(deps.db, "bob");
  await markAdded(deps, "alice", "mock.test");
});

async function park(item: string): Promise<string> {
  const result = await callApi(deps, { userId: "alice", eveSessionId: "eve_1", callId: `call_${++calls}` }, {
    domain: "mock.test", operation: "requestExchange", params: { order_id: "ord_1" }, body: { item_id: item, replacement_sku: "stormline-insulated-m" },
  });
  if (result.status !== "park" || result.act !== "approval") throw new Error("expected an approval park");
  return result.operationRowId;
}

const event = (id: string | null, headers: Record<string, string> = {}): FakeEvent => ({ headers, params: id === null ? {} : { id } });
const as = (user: string, extra: Record<string, string> = {}) => ({ "x-test-user": user, origin: ORIGIN, ...extra });

async function statusOf(run: Promise<unknown>): Promise<number> {
  try {
    await run;
    return 200;
  }
  catch (error) {
    return (error as { statusCode?: number }).statusCode ?? 500;
  }
}

describe("the Operation routes", () => {
  it("answer 401 without a login session, the internal bearer secret included", async () => {
    const id = await park("itm_ok");
    for (const headers of [{}, { authorization: "Bearer internal-secret", origin: ORIGIN }] as Record<string, string>[]) {
      expect(await statusOf(routes.list(event(null, headers)))).toBe(401);
      for (const route of [routes.view, routes.approve, routes.decline, routes.check]) expect(await statusOf(route(event(id, headers)))).toBe(401);
    }
    expect((await readOperationRow(deps, id))!.state).toBe("awaiting_approval");
  });

  it("answer 404 to another app user and list nothing for them", async () => {
    const id = await park("itm_ok");
    for (const route of [routes.view, routes.approve, routes.decline, routes.check]) expect(await statusOf(route(event(id, as("bob"))))).toBe(404);
    expect(await routes.list(event(null, as("bob")))).toEqual([]);
    expect((await readOperationRow(deps, id))!.state).toBe("awaiting_approval");
  });

  it("answer 403 to a POST without the identity origin", async () => {
    const id = await park("itm_ok");
    for (const route of [routes.approve, routes.decline, routes.check]) {
      expect(await statusOf(route(event(id, { "x-test-user": "alice" })))).toBe(403);
      expect(await statusOf(route(event(id, as("alice", { origin: "https://evil.test" }))))).toBe(403);
    }
    expect((await readOperationRow(deps, id))!.state).toBe("awaiting_approval");
  });

  it("answer 404 when Poppy is off", async () => {
    const id = await park("itm_ok");
    state.deps = null;
    expect(await statusOf(routes.list(event(null, as("alice"))))).toBe(404);
    expect(await statusOf(routes.view(event(id, as("alice"))))).toBe(404);
    state.deps = deps;
  });

  it("serve the page view, approve once, and answer 409 to a second click", async () => {
    const id = await park("itm_ok");
    expect(await routes.view(event(id, as("alice")))).toMatchObject({ id, state: "awaiting_approval", canApprove: true });
    expect(await routes.approve(event(id, as("alice")))).toMatchObject({ settled: true, view: { state: "performed" } });
    const second = routes.approve(event(id, as("alice")));
    await expect(second).rejects.toMatchObject({ statusCode: 409, data: { code: "operation_not_waiting", view: { state: "performed" } } });
    expect(await routes.list(event(null, as("alice")))).toMatchObject([{ id, state: "performed", company: { domain: "mock.test" } }]);
  });

  it("answer 409 to approving an expired row and leave it expired", async () => {
    const id = await park("itm_expiring");
    clock.advance(40_000);
    await expect(routes.approve(event(id, as("alice")))).rejects.toMatchObject({ statusCode: 409, data: { code: "operation_expired" } });
    expect(await readOperationRow(deps, id)).toMatchObject({ state: "expired", lastEvent: "lapsed" });
  });

  it("decline through the route", async () => {
    const id = await park("itm_ok");
    expect(await routes.decline(event(id, as("alice")))).toMatchObject({ settled: true, view: { state: "declined" } });
  });
});
