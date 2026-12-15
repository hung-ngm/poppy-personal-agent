import { randomBytes } from "node:crypto";
import type { PoppyConfig } from "../../../server/utils/poppy/config";
import type { PoppyDeps } from "../../../server/utils/poppy/deps";
import { createSafeFetch } from "../../../server/utils/poppy/fetch";
import type { SafeFetch } from "../../../server/utils/poppy/fetch";
import { parseRootKeys } from "../../../server/utils/poppy/root-key";
import { createRootSigner } from "../../../server/utils/poppy/signer";
import type { MockCompany, ResolveAgent } from "../mock-company";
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
