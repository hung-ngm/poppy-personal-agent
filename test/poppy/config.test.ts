import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAllowedDomain, poppyConfig } from "../../server/utils/poppy/config";
import type { PoppyConfig } from "../../server/utils/poppy/config";
import { generateRootKey, newKek } from "./helpers/env";

const VARIABLES = ["POPPY_IDENTITY_ORIGIN", "POPPY_ROOT_KEY", "POPPY_KEK", "POPPY_COMPANY_ALLOWLIST"] as const;

async function validEnv(overrides: NodeJS.ProcessEnv = {}): Promise<NodeJS.ProcessEnv> {
  return {
    POPPY_IDENTITY_ORIGIN: "http://localhost:3000",
    POPPY_ROOT_KEY: JSON.stringify({ keys: [await generateRootKey()] }),
    POPPY_KEK: newKek(),
    POPPY_COMPANY_ALLOWLIST: "localhost:4010,cliffside-retail.com",
    BETTER_AUTH_URL: "http://localhost:3000",
    ...overrides,
  };
}

let errors: ReturnType<typeof spyOnErrors>;
const spyOnErrors = () => vi.spyOn(console, "error").mockImplementation(() => {});
beforeEach(() => {
  errors = spyOnErrors();
});
afterEach(() => errors.mockRestore());

const logged = (): string[] => errors.mock.calls.map((call) => call.join(" "));

describe("poppyConfig", () => {
  it("derives the three identity URLs from the identity origin", async () => {
    const config = await poppyConfig(await validEnv());
    expect(config).toMatchObject({
      identityOrigin: "http://localhost:3000",
      clientId: "http://localhost:3000/poppy/agent.json",
      jwksUri: "http://localhost:3000/poppy/jwks.json",
      redirectUri: "http://localhost:3000/poppy/callback",
    });
    expect(logged()).toEqual([]);
  });

  it("trims, lowercases and drops empty allowlist entries", async () => {
    const config = await poppyConfig(await validEnv({ POPPY_COMPANY_ALLOWLIST: " A.example , b.example,, " }));
    expect(config?.companyAllowlist).toEqual(["a.example", "b.example"]);
    expect(config?.loopbackEntry).toBeNull();
  });

  for (const variable of VARIABLES) {
    for (const value of [undefined, "  "]) {
      it(`is off without a log line when ${variable} is ${value === undefined ? "unset" : "blank"}`, async () => {
        expect(await poppyConfig(await validEnv({ [variable]: value }))).toBeUndefined();
        expect(logged()).toEqual([]);
      });
    }
  }

  it("is off and logs one line that names POPPY_ROOT_KEY and none of its value", async () => {
    const env = await validEnv();
    const key = JSON.parse(env.POPPY_ROOT_KEY!).keys[0];
    env.POPPY_ROOT_KEY = JSON.stringify(key);
    expect(await poppyConfig(env)).toBeUndefined();
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toContain("POPPY_ROOT_KEY");
    expect(logged()[0]).not.toContain(key.d);
    expect(logged()[0]).not.toContain(key.x);
  });

  it("returns the same object for the same values and logs a bad set only once", async () => {
    const env = await validEnv();
    const first = await poppyConfig(env);
    expect(await poppyConfig({ ...env })).toBe(first);
    expect(await poppyConfig({ ...env, POPPY_KEK: newKek() })).not.toBe(first);

    const bad = { ...env, POPPY_KEK: "short" };
    await poppyConfig(bad);
    await poppyConfig({ ...bad });
    expect(logged()).toHaveLength(1);
  });

  it.each([undefined, "http://localhost:4000"])("is off and names BETTER_AUTH_URL when it is %s", async (betterAuthUrl) => {
    expect(await poppyConfig(await validEnv({ BETTER_AUTH_URL: betterAuthUrl }))).toBeUndefined();
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toContain("BETTER_AUTH_URL");
  });

  it("is off with a KEK of 31 bytes or with a stray character", async () => {
    expect(await poppyConfig(await validEnv({ POPPY_KEK: Buffer.alloc(31, 7).toString("base64") }))).toBeUndefined();
    expect(await poppyConfig(await validEnv({ POPPY_KEK: `${newKek()}!` }))).toBeUndefined();
    expect(logged().every((line) => line.includes("POPPY_KEK"))).toBe(true);
  });

  describe("the loopback entry", () => {
    it("is kept off Vercel with an http://localhost identity origin", async () => {
      const config = await poppyConfig(await validEnv());
      expect(config?.loopbackEntry).toBe("localhost:4010");
      expect(config?.companyAllowlist).toContain("localhost:4010");
    });

    it("turns Poppy off on Vercel with an https identity origin", async () => {
      const env = await validEnv({
        VERCEL: "1",
        POPPY_IDENTITY_ORIGIN: "https://agent.example.com",
        BETTER_AUTH_URL: "https://agent.example.com",
      });
      expect(await poppyConfig(env)).toBeUndefined();
      expect(await poppyConfig({ ...env, POPPY_COMPANY_ALLOWLIST: "cliffside-retail.com" })).toBeDefined();
    });

    it("turns Poppy off when there are two", async () => {
      expect(await poppyConfig(await validEnv({ POPPY_COMPANY_ALLOWLIST: "localhost:4010,localhost:4011" }))).toBeUndefined();
    });
  });

  it.each(["https://a.example", "a.example/x", "*.example.com", "a.example.", "a.example:8443", "localhost"])(
    "is off with the allowlist entry %s",
    async (entry) => {
      expect(await poppyConfig(await validEnv({ POPPY_COMPANY_ALLOWLIST: `b.example,${entry}` }))).toBeUndefined();
      expect(logged()[0]).toContain("POPPY_COMPANY_ALLOWLIST");
    },
  );

  it("accepts a host that only starts with localhost", async () => {
    const config = await poppyConfig(await validEnv({ POPPY_COMPANY_ALLOWLIST: "localhost.example.com" }));
    expect(config?.companyAllowlist).toEqual(["localhost.example.com"]);
  });
});

describe("isAllowedDomain", () => {
  it("matches exactly, ignoring case, with no www. folding or suffix match", async () => {
    const config = await poppyConfig(await validEnv({ POPPY_COMPANY_ALLOWLIST: "www.cliffside-retail.com" })) as PoppyConfig;
    expect(isAllowedDomain(config, "WWW.Cliffside-Retail.com")).toBe(true);
    expect(isAllowedDomain(config, "cliffside-retail.com")).toBe(false);
    expect(isAllowedDomain(config, "www.cliffside-retail.com.evil.test")).toBe(false);
  });
});
