import { createHash } from "node:crypto";
import { PoppyConfigError } from "./errors";
import { parseKek } from "./kek";
import { parseRootKeys } from "./root-key";

export type PoppyConfig = {
  identityOrigin: string;
  clientId: string;
  jwksUri: string;
  redirectUri: string;
  companyAllowlist: readonly string[];
  loopbackEntry: string | null;
};

const HOST_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const LOOPBACK_ENTRY = /^localhost:(\d{1,5})$/;

export function parseIdentityOrigin(
  raw: string | undefined,
  runtime: { onVercel: boolean },
): string | undefined {
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  }
  catch {
    return undefined;
  }
  if (url.origin !== raw) return undefined;
  if (url.protocol === "https:") return raw;
  return url.protocol === "http:" && url.hostname === "localhost" && !runtime.onVercel ? raw : undefined;
}

function isBlank(value: string | undefined): value is undefined {
  return value === undefined || value.trim() === "";
}

function originOf(url: string | undefined): string | undefined {
  try {
    return url === undefined ? undefined : new URL(url).origin;
  }
  catch {
    return undefined;
  }
}

function parseAllowlist(raw: string, loopbackAllowed: boolean) {
  const entries = raw.split(",").map((entry) => entry.trim().toLowerCase()).filter((entry) => entry !== "");
  if (entries.length === 0) throw new PoppyConfigError("POPPY_COMPANY_ALLOWLIST", "has no domains");

  const loopbackEntries = entries.filter((entry) => entry === "localhost" || entry.startsWith("localhost:"));
  for (const entry of loopbackEntries) {
    const port = Number(LOOPBACK_ENTRY.exec(entry)?.[1]);
    if (!(port >= 1 && port <= 65_535)) {
      throw new PoppyConfigError("POPPY_COMPANY_ALLOWLIST", "has a localhost entry without a valid port");
    }
  }
  if (loopbackEntries.length > 0 && !loopbackAllowed) {
    throw new PoppyConfigError("POPPY_COMPANY_ALLOWLIST", "has a loopback entry, allowed only with an http://localhost identity origin off Vercel");
  }
  if (loopbackEntries.length > 1) {
    throw new PoppyConfigError("POPPY_COMPANY_ALLOWLIST", "has more than one loopback entry");
  }
  if (entries.some((entry) => !loopbackEntries.includes(entry) && (entry.length > 253 || !HOST_NAME.test(entry)))) {
    throw new PoppyConfigError("POPPY_COMPANY_ALLOWLIST", "has an entry that is not a bare ASCII host name");
  }
  return { companyAllowlist: entries, loopbackEntry: loopbackEntries[0] ?? null };
}

async function buildConfig(env: NodeJS.ProcessEnv): Promise<PoppyConfig | undefined> {
  try {
    const onVercel = env.VERCEL === "1";
    const identityOrigin = parseIdentityOrigin(env.POPPY_IDENTITY_ORIGIN, { onVercel });
    if (identityOrigin === undefined) throw new PoppyConfigError("POPPY_IDENTITY_ORIGIN", "is not an allowed origin");
    if (originOf(env.BETTER_AUTH_URL) !== identityOrigin) {
      throw new PoppyConfigError("POPPY_IDENTITY_ORIGIN", "differs from BETTER_AUTH_URL");
    }
    await parseRootKeys(env.POPPY_ROOT_KEY!);
    parseKek(env.POPPY_KEK!);
    const loopbackAllowed = !onVercel && new URL(identityOrigin).protocol === "http:";
    return {
      identityOrigin,
      clientId: `${identityOrigin}/poppy/agent.json`,
      jwksUri: `${identityOrigin}/poppy/jwks.json`,
      redirectUri: `${identityOrigin}/poppy/callback`,
      ...parseAllowlist(env.POPPY_COMPANY_ALLOWLIST!, loopbackAllowed),
    };
  }
  catch (error) {
    if (!(error instanceof PoppyConfigError)) throw error;
    console.error(`[poppy] off: ${error.variable} ${error.reason}`);
    return undefined;
  }
}

const configsByValuesHash = new Map<string, Promise<PoppyConfig | undefined>>();

function poppyVariables(env: NodeJS.ProcessEnv) {
  return [env.POPPY_IDENTITY_ORIGIN, env.POPPY_ROOT_KEY, env.POPPY_KEK, env.POPPY_COMPANY_ALLOWLIST];
}

export function poppyVariablesPresent(env: NodeJS.ProcessEnv = process.env): boolean {
  return !poppyVariables(env).some(isBlank);
}

export function poppyConfig(env: NodeJS.ProcessEnv = process.env): Promise<PoppyConfig | undefined> {
  const values = poppyVariables(env);
  if (values.some(isBlank)) return Promise.resolve(undefined);

  const valuesHash = createHash("sha256").update(JSON.stringify([...values, env.BETTER_AUTH_URL, env.VERCEL])).digest("hex");
  let config = configsByValuesHash.get(valuesHash);
  if (!config) {
    config = buildConfig(env);
    configsByValuesHash.set(valuesHash, config);
  }
  return config;
}

export function isAllowedDomain(config: PoppyConfig, domain: string): boolean {
  return config.companyAllowlist.includes(domain.toLowerCase());
}

export const BLOCKED_DOMAIN = "printwithpoppy.com";

export function isBlockedDomain(domain: string): boolean {
  const host = domain.toLowerCase();
  return host === BLOCKED_DOMAIN || host.endsWith(`.${BLOCKED_DOMAIN}`);
}
