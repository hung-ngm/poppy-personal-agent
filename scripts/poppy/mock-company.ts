import { parseArgs } from "node:util";
import { createMockCompany } from "../../test/poppy/mock-company/index.ts";
import type { MockCompany, ResolveAgent } from "../../test/poppy/mock-company/index.ts";
import { serveMockCompany } from "../../test/poppy/mock-company/http.ts";
import { DEFAULT_KNOBS } from "../../test/poppy/mock-company/knobs.ts";
import type { MockKnobs } from "../../test/poppy/mock-company/knobs.ts";
import { MOCK_PROFILES } from "../../test/poppy/mock-company/fixtures/injection.ts";

const COMPANY_CONVERSATION_SEGMENT = /\/conversations\/[^/]+/;

function knobValue(raw: string | undefined): unknown {
  if (raw === undefined) return true;
  try {
    return JSON.parse(raw);
  }
  catch {
    return raw;
  }
}

function parseKnobs(list: string | undefined): Partial<MockKnobs> {
  const knobs: Record<string, unknown> = {};
  for (const entry of (list ?? "").split(",").map((item) => item.trim()).filter(Boolean)) {
    const [name, ...rest] = entry.split("=");
    if (!name || !(name in DEFAULT_KNOBS)) throw new Error(`Unknown knob: ${name}`);
    knobs[name] = knobValue(rest.length > 0 ? rest.join("=") : undefined);
  }
  return knobs as Partial<MockKnobs>;
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { redirect: "error" });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

function agentResolver(identityOrigin: string): ResolveAgent {
  return async () => {
    const metadata = await fetchJson(`${identityOrigin}/poppy/agent.json`);
    const jwksUri = (metadata as { jwks_uri?: unknown }).jwks_uri;
    if (typeof jwksUri !== "string") throw new Error("agent.json has no jwks_uri");
    return { metadata, jwks: await fetchJson(jwksUri) };
  };
}

function pathTemplate(path: string): string {
  return path.replace(COMPANY_CONVERSATION_SEGMENT, "/conversations/{conversation}");
}

function withRequestLog(mock: MockCompany): MockCompany {
  return {
    ...mock,
    transport: async (url, init) => {
      const before = mock.violations.length;
      try {
        return await mock.transport(url, init);
      }
      finally {
        const request = mock.requests.at(-1);
        const ids = mock.violations.slice(before).map((violation) => violation.id);
        const status = request?.status ?? "dropped";
        const session = request?.headers["poppy-session"] === undefined ? [] : ["session"];
        console.log([init.method, pathTemplate(url.pathname), status, ...session, ...ids].join(" "));
      }
    },
  };
}

const { values } = parseArgs({
  options: {
    "port": { type: "string", default: "4010" },
    "identity-origin": { type: "string", default: "http://localhost:3000" },
    "knobs": { type: "string" },
    "profile": { type: "string" },
  },
});

function profileKnob(name: string | undefined): Partial<MockKnobs> {
  if (name === undefined) return {};
  const profile = MOCK_PROFILES[name];
  if (!profile) throw new Error(`Unknown profile: ${name}`);
  return { profile };
}

const port = Number(values.port);
const identityOrigin = values["identity-origin"].replace(/\/+$/, "");
const mock = createMockCompany({
  origin: `http://localhost:${port}`,
  resolveAgent: agentResolver(identityOrigin),
  knobs: { issuer: true, ...parseKnobs(values.knobs), ...profileKnob(values.profile) },
});
const server = await serveMockCompany(withRequestLog(mock), { port });
console.log(`listening on ${server.origin}`);

process.once("SIGINT", () => {
  console.log(`violations: ${mock.violations.length}`);
  for (const violation of mock.violations) console.log(`  ${violation.id} on request ${violation.request}: ${violation.detail}`);
  void server.close().finally(() => process.exit(0));
});
