import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";

const USAGE = "usage: node scripts/poppy/perf-api.ts search --user <appUserId> [--runs 50] [--domain localhost:4010]\n"
  + "       node scripts/poppy/perf-api.ts call --user <appUserId> [--runs 50] [--domain localhost:4010]";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    user: { type: "string" },
    runs: { type: "string", default: "50" },
    domain: { type: "string", default: "localhost:4010" },
  },
});

const command = positionals[0];
const secret = process.env.INTERNAL_API_SECRET;
if ((command !== "search" && command !== "call") || !values.user || !secret) {
  console.error(USAGE);
  console.error("Set INTERNAL_API_SECRET, and APP_ORIGIN when the app is not on http://localhost:3000.");
  process.exit(2);
}

const appOrigin = (process.env.APP_ORIGIN ?? "http://localhost:3000").replace(/\/+$/, "");
const headers = { "authorization": `Bearer ${secret}`, "content-type": "application/json" };
const scope = { userId: values.user, eveSessionId: `perf-${randomBytes(6).toString("hex")}` };

function percentile(samples: number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

function report(name: string, samples: number[]) {
  const round = (ms: number) => Math.round(ms * 10) / 10;
  console.log(`${name}: n=${samples.length} p50=${round(percentile(samples, 50))}ms p95=${round(percentile(samples, 95))}ms`);
}

async function timed(route: "search" | "call", input: Record<string, unknown>, run: number) {
  const started = performance.now();
  const response = await fetch(`${appOrigin}/api/internal/poppy/api/${route}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...scope, callId: `perf-${route}-${run}`, domain: values.domain, ...input }),
  });
  const result = await response.json() as { status?: string; code?: string };
  const routeMs = performance.now() - started;
  if (!response.ok || result.status !== "ok") throw new Error(`${route} answered ${response.status} ${result.status ?? ""} ${result.code ?? ""}`);
  const companyMs = Number(/company;dur=([\d.]+)/.exec(response.headers.get("server-timing") ?? "")?.[1] ?? 0);
  return { routeMs, companyMs };
}

const runs = Number(values.runs);
const route: number[] = [];
const overhead: number[] = [];
const input = command === "search" ? { query: "product" } : { operation: "getProduct", params: { id: "sku-1" } };

await timed(command, input, -1);
for (let run = 0; run < runs; run++) {
  const { routeMs, companyMs } = await timed(command, input, run);
  route.push(routeMs);
  overhead.push(routeMs - companyMs);
}
report(`${command} route`, route);
if (command === "call") report("call engine overhead", overhead);
