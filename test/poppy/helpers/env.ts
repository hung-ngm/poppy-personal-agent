import { randomBytes } from "node:crypto";
import { calculateJwkThumbprint, exportJWK, generateKeyPair } from "jose";
import type { JWK } from "jose";

export type PoppyVariable = "POPPY_IDENTITY_ORIGIN" | "POPPY_ROOT_KEY" | "POPPY_KEK" | "POPPY_COMPANY_ALLOWLIST";

export type GeneratedRootKey = JWK & { kty: "EC"; crv: "P-256"; x: string; y: string; d: string; kid: string };

export async function generateRootKey(): Promise<GeneratedRootKey> {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const { x, y, d } = await exportJWK(privateKey);
  if (!x || !y || !d) throw new Error("generated key has no coordinates");
  const publicMembers = { kty: "EC", crv: "P-256", x, y } as const;
  return { ...publicMembers, d, kid: await calculateJwkThumbprint(publicMembers, "sha256"), alg: "ES256", use: "sig" };
}

export function newKek(): string {
  return randomBytes(32).toString("base64");
}

// BETTER_AUTH_URL and VERCEL are managed too, because the config reads them.
export async function withPoppyEnv(
  overrides: Partial<Record<PoppyVariable, string | undefined>> = {},
): Promise<{ kid: string; restore(): void }> {
  const key = await generateRootKey();
  const values: Record<string, string | undefined> = {
    POPPY_IDENTITY_ORIGIN: "http://localhost:3000",
    POPPY_ROOT_KEY: JSON.stringify({ keys: [key] }),
    POPPY_KEK: newKek(),
    POPPY_COMPANY_ALLOWLIST: "localhost:4010",
    BETTER_AUTH_URL: "http://localhost:3000",
    VERCEL: undefined,
    ...overrides,
  };
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  const apply = (entries: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(entries)) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  };
  apply(values);
  return { kid: key.kid, restore: () => apply(saved) };
}
