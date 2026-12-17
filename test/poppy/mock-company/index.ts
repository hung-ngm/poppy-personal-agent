import { TransportFailure } from "../../../server/utils/poppy/fetch";
import type { LookupAll, Transport, TransportInit } from "../../../server/utils/poppy/fetch";
import { DEFAULT_ORIGIN, discoveryResponse, mockHosts, OTHER_COMPANY_HOSTS } from "./discovery";
import type { MockHosts, MockResponse } from "./discovery";
import { DEFAULT_KNOBS } from "./knobs";
import type { MockKnobs } from "./knobs";
import type { Violation, ViolationId } from "./violations";

export type ResolveAgent = (clientId: string) => Promise<{ metadata: unknown; jwks: unknown }>;

export type RecordedRequest = {
  method: string;
  url: string;
  host: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  body: string | undefined;
};

export type MockCompany = {
  origin: string;
  hosts: MockHosts;
  transport: Transport;
  lookup: LookupAll;
  requests: RecordedRequest[];
  violations: Violation[];
  knobs: MockKnobs;
  resolveAgent: ResolveAgent;
};

export const INTERNAL_ADDRESS = "10.0.0.5";
const TEST_NET_PREFIX = "203.0.113.";

function testHosts(hosts: MockHosts): string[] {
  return [...new Set([hosts.company, hosts.www, hosts.api, hosts.cdn, hosts.auth, ...OTHER_COMPANY_HOSTS].map((host) => host.split(":")[0]!))];
}

function lowercaseHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
}

function bodyText(body: TransportInit["body"]): string | undefined {
  if (body === undefined) return undefined;
  return typeof body === "string" ? body : new TextDecoder().decode(body);
}

function streamOf(text: string): AsyncIterable<Uint8Array> {
  return (async function* () {
    yield new TextEncoder().encode(text);
  })();
}

export function createMockCompany(options: {
  resolveAgent: ResolveAgent;
  knobs?: Partial<MockKnobs>;
  origin?: string;
}): MockCompany {
  const origin = options.origin ?? DEFAULT_ORIGIN;
  const hosts = mockHosts(origin);
  const knobs: MockKnobs = { ...DEFAULT_KNOBS, ...options.knobs };
  const requests: RecordedRequest[] = [];
  const violations: Violation[] = [];
  const knownHosts = testHosts(hosts);

  const lookup: LookupAll = async (host) => {
    if (host === "internal.test") return [INTERNAL_ADDRESS];
    if (host === "localhost") return ["127.0.0.1"];
    const index = knownHosts.indexOf(host);
    if (index === -1) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
    return [`${TEST_NET_PREFIX}${10 + index}`];
  };

  const violate = (id: ViolationId, request: number, detail: string) => {
    violations.push({ id, request, detail });
  };

  const respond = (url: URL, recorded: RecordedRequest, index: number): MockResponse => {
    const discovery = discoveryResponse(knobs, hosts, url);
    if (discovery) {
      const poppyHeaders = Object.keys(recorded.headers).filter((name) => name.startsWith("poppy-"));
      if (poppyHeaders.length > 0) violate("discovery.poppy_header", index, `${url.pathname} carried ${poppyHeaders.join(", ")}`);
      return discovery;
    }
    return { kind: "answer", status: 404, headers: { "content-type": "application/json" }, body: "{\"error\":\"not_found\"}" };
  };

  const transport: Transport = async (url, init) => {
    init.onConnect();
    const recorded: RecordedRequest = {
      method: init.method,
      url: url.href,
      host: url.host,
      path: url.pathname,
      query: url.search,
      headers: lowercaseHeaders(init.headers),
      body: bodyText(init.body),
    };
    const index = requests.push(recorded) - 1;
    const response = respond(url, recorded, index);
    if (response.kind === "timeout") throw new TransportFailure("timeout");
    return { status: response.status, headers: new Headers(response.headers), body: streamOf(response.body) };
  };

  return { origin, hosts, transport, lookup, requests, violations, knobs, resolveAgent: options.resolveAgent };
}

function describeViolations(violations: readonly Violation[]): string {
  return violations.map((violation) => `${violation.id} on request ${violation.request}: ${violation.detail}`).join("; ");
}

export function expectNoViolations(mock: MockCompany): void {
  if (mock.violations.length > 0) {
    throw new Error(`the Mock Company recorded protocol violations: ${describeViolations(mock.violations)}`);
  }
}

export function expectViolations(mock: MockCompany, ids: ViolationId[]): void {
  const recorded = [...new Set(mock.violations.map((violation) => violation.id))].sort();
  const expected = [...new Set(ids)].sort();
  if (recorded.join(",") !== expected.join(",")) {
    throw new Error(`expected the violations ${expected.join(", ") || "none"}, recorded ${describeViolations(mock.violations) || "none"}`);
  }
}
