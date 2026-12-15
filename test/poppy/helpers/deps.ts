import { randomBytes } from "node:crypto";
import type { PoppyConfig } from "../../../server/utils/poppy/config";
import type { PoppyDeps } from "../../../server/utils/poppy/deps";
import { createSafeFetch } from "../../../server/utils/poppy/fetch";
import type { SafeFetch } from "../../../server/utils/poppy/fetch";
import { parseRootKeys } from "../../../server/utils/poppy/root-key";
import { createRootSigner } from "../../../server/utils/poppy/signer";
import { createMockCompany } from "../mock-company";
import type { MockClock, MockCompany, ResolveAgent } from "../mock-company";
import type { MockKnobs } from "../mock-company/knobs";
import { createTestDb } from "./db";
import { generateRootKey } from "./env";

export const TEST_IDENTITY_ORIGIN = "https://agent.test";

export const TEST_ALLOWLIST = [
  "mock.test",
  "www.mock.test",
  "api.mock.test",
  "cdn.mock.test",
  "auth.mock.test",
  "other.test",
  "internal.test",
] as const;

export function testConfig(overrides: Partial<PoppyConfig> = {}): PoppyConfig {
  return {
    identityOrigin: TEST_IDENTITY_ORIGIN,
    clientId: `${TEST_IDENTITY_ORIGIN}/poppy/agent.json`,
    jwksUri: `${TEST_IDENTITY_ORIGIN}/poppy/jwks.json`,
    redirectUri: `${TEST_IDENTITY_ORIGIN}/poppy/callback`,
    companyAllowlist: TEST_ALLOWLIST,
    loopbackEntry: null,
    ...overrides,
  };
}

export const TEST_CLIENT_NAME = "Test Agent";

export function testClientMetadata(config: PoppyConfig) {
  return {
    client_id: config.clientId,
    client_name: TEST_CLIENT_NAME,
    jwks_uri: config.jwksUri,
    redirect_uris: [config.redirectUri],
    token_endpoint_auth_method: "private_key_jwt",
  };
}

const unreachable: SafeFetch = async () => ({ type: "never_sent", reason: "connect" });

export async function baseDeps(overrides: Partial<PoppyDeps> = {}): Promise<PoppyDeps> {
  const config = overrides.config ?? testConfig();
  const keys = await parseRootKeys(JSON.stringify({ keys: [await generateRootKey()] }));
  return {
    config,
    db: await createTestDb(),
    fetch: unreachable,
    signer: createRootSigner(keys, config.clientId),
    requestIdKey: new Uint8Array(randomBytes(32)),
    now: Date.now,
    sleep: async () => {},
    ...overrides,
  };
}

export const resolveNoAgent: ResolveAgent = async () => {
  throw new Error("this test sends no Session header");
};

export function mockFetch(mock: MockCompany, loopbackEntry: string | null = null): SafeFetch {
  return createSafeFetch({ transport: mock.transport, lookup: mock.lookup, loopbackEntry });
}

export async function testDeps(mock: MockCompany, overrides: Partial<PoppyDeps> = {}): Promise<PoppyDeps> {
  const loopbackEntry = overrides.config?.loopbackEntry ?? null;
  return baseDeps({ fetch: mockFetch(mock, loopbackEntry), ...overrides });
}

export async function companyWithAgent(options: {
  knobs?: Partial<MockKnobs>;
  clock: MockClock;
  overrides?: Partial<PoppyDeps>;
}): Promise<{ mock: MockCompany; deps: PoppyDeps }> {
  const agent: { deps?: PoppyDeps } = {};
  const resolveAgent: ResolveAgent = async (clientId) => {
    const { deps } = agent;
    if (!deps || clientId !== deps.config.clientId) throw new Error(`no client metadata at ${clientId}`);
    return { metadata: testClientMetadata(deps.config), jwks: await deps.signer.publicJwks() };
  };
  const mock = createMockCompany({ resolveAgent, knobs: options.knobs, clock: options.clock });
  const deps = await testDeps(mock, { now: options.clock.now, sleep: options.clock.sleep, ...options.overrides });
  agent.deps = deps;
  return { mock, deps };
}
