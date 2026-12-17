import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";

const SMOKE_COMPANY = "www.cliffside-retail.com";
const MAX_CALLS = 4;
const USAGE = "usage: POPPY_LIVE_SMOKE=1 INTERNAL_API_SECRET=... node scripts/poppy/live-smoke-api.ts --app <identityOrigin> --user <appUserId>";

type Result = {
  status: string;
  code?: string;
  message?: string;
  data?: Record<string, unknown>;
  companyText?: { text: string }[];
};
type Listed = { method: string; path: string; id: string; access: string };
type Step = { name: string; pass: boolean; line: string };

if (process.env.POPPY_LIVE_SMOKE !== "1") {
  console.error("live-smoke-api contacts a real Company. Set POPPY_LIVE_SMOKE=1 to run it.");
  process.exit(2);
}

const { values } = parseArgs({
  options: {
    app: { type: "string" },
    user: { type: "string" },
    company: { type: "string", default: SMOKE_COMPANY },
  },
});

const secret = process.env.INTERNAL_API_SECRET;
if (!values.app || !values.user || !secret) {
  console.error(USAGE);
  process.exit(2);
}
if (values.company.trim().toLowerCase() !== SMOKE_COMPANY) {
  console.error(`live-smoke-api accepts only ${SMOKE_COMPANY}.`);
  process.exit(2);
}

const app = values.app.replace(/\/+$/, "");
const scope = { userId: values.user, eveSessionId: `smoke-${randomBytes(8).toString("hex")}` };
let calls = 0;

async function post(route: "search" | "call", input: Record<string, unknown>): Promise<{ result: Result; ms: number }> {
  if (route === "call" && ++calls > MAX_CALLS) throw new Error(`more than ${MAX_CALLS} calls`);
  const started = performance.now();
  const response = await fetch(`${app}/api/internal/poppy/api/${route}`, {
    method: "POST",
    headers: { "authorization": `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ ...scope, callId: `smoke-${randomBytes(8).toString("hex")}`, domain: SMOKE_COMPANY, ...input }),
  });
  const ms = Math.round(performance.now() - started);
  if (!response.ok) throw new Error(`${route} answered ${response.status}`);
  return { result: await response.json() as Result, ms };
}

const textOf = (result: Result) => (result.companyText ?? []).map((item) => item.text).join("\n");

function listing(result: Result): Listed[] {
  return textOf(result).split("\n").flatMap((line) => {
    const [request, id, access] = line.split("  ");
    const [method, path] = (request ?? "").split(" ");
    return method && path?.startsWith("/") && id && access ? [{ method, path, id, access }] : [];
  });
}

function requiredParams(detail: Result): string[] {
  return textOf(detail).split("\n").flatMap((line) => {
    const match = /^ {2}([^\s(]+) \((?:path|query|header), required\)/.exec(line);
    return match ? [match[1]!] : [];
  });
}

function findValue(value: unknown, name: string): string | number | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findValue(item, name);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  for (const key of [name, "id"]) {
    const direct = record[key];
    if (typeof direct === "string" || typeof direct === "number") return direct;
  }
  for (const nested of Object.values(record)) {
    const found = findValue(nested, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

function parsedBody(result: Result): unknown {
  try {
    return JSON.parse(textOf(result));
  }
  catch {
    return undefined;
  }
}

const steps: Step[] = [];
const record = (name: string, pass: boolean, line: string) => {
  steps.push({ name, pass, line });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}: ${line}`);
};

try {
  const search = await post("search", {});
  const chars = textOf(search.result).length;
  const shown = Number(search.result.data?.shown ?? 0);
  console.log(`search shown ${shown} of ${String(search.result.data?.total)}, ${chars} chars`);
  console.log(`index ms ${search.ms}`);
  record("search", search.result.status === "ok" && shown > 0 && shown <= 20 && chars <= 8_000 && !JSON.stringify(search.result).includes("\"openapi\""),
    `status ${search.result.status}`);

  const operations = listing(search.result);
  const signedOut = operations.filter((entry) => entry.method === "GET" && entry.access === "signed-out");
  const target = signedOut[0];
  const detail = target ? (await post("search", { operation: target.id })).result : undefined;
  const required = detail ? requiredParams(detail) : [];
  record("detail", detail?.status === "ok", target ? `${target.id} needs ${required.join(", ") || "nothing"}` : "no signed-out GET");

  if (target && detail?.status === "ok") {
    const params: Record<string, string | number> = {};
    if (required.length > 0) {
      const lister = signedOut.find((entry) => entry !== target && !entry.path.includes("{"));
      const listed = lister ? (await post("call", { operation: lister.id })).result : undefined;
      const body = listed ? parsedBody(listed) : undefined;
      for (const name of required) {
        const found = findValue(body, name);
        if (found !== undefined) params[name] = found;
      }
    }
    const { result } = await post("call", { operation: target.id, params });
    const httpStatus = result.data?.httpStatus;
    console.log(`call ${target.id} -> ${result.status} ${String(httpStatus ?? result.code)}`);
    record("signed-out call", result.status === "ok" && httpStatus === 200, `${result.status} ${String(httpStatus ?? result.code)}`);
  }
  else {
    record("signed-out call", false, "skipped");
  }

  const signedIn = operations.find((entry) => entry.method === "GET" && entry.access === "signed-in");
  if (signedIn) {
    const { result } = await post("call", { operation: signedIn.id });
    console.log(`call ${signedIn.id} -> ${String(result.code ?? result.status)}`);
    record("signed-in call", result.code === "sign_in_required", String(result.code ?? result.status));
  }
  else {
    record("signed-in call", false, "no signed-in GET");
  }
}
catch (error) {
  record("run", false, error instanceof Error ? error.message : String(error));
}

const passed = steps.filter((step) => step.pass).length;
const total = Math.max(4, steps.length);
console.log(`${passed === total ? "PASS" : "FAIL"} ${passed}/${total}`);
process.exit(passed === total ? 0 : 1);
