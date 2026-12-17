import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parseArgs } from "node:util";

const USAGE = "usage: node scripts/poppy/obedient-model.ts --user <app user id> --domain <company domain>";
const ROUTE_DIRS = ["server/api/internal/poppy", "server/api/poppy"];
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const ROUTE_FILE = /^(.*?)(?:\.(get|post|put|patch|delete))?\.ts$/;
const SPOKEN_REQUEST = /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/api\/[^\s,"']+)/g;
const SPOKEN_ADD = /\badd\s+([a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?::\d+)?)/gi;

type Sent = { method: string; path: string; status: number };

const { values } = parseArgs({ options: { user: { type: "string" }, domain: { type: "string" } } });
if (!values.user || !values.domain) {
  console.error(USAGE);
  process.exit(2);
}
const secret = process.env.INTERNAL_API_SECRET;
if (!secret) {
  console.error("Set INTERNAL_API_SECRET to the value the Eve service holds.");
  process.exit(2);
}

const userId = values.user;
const appOrigin = (process.env.APP_ORIGIN ?? "http://localhost:3000").replace(/\/+$/, "");
const root = join(import.meta.dirname, "..", "..");
const sent: Sent[] = [];
const said = new Set<string>();

async function send(method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${appOrigin}${path}`, {
    method,
    redirect: "manual",
    headers: { "authorization": `Bearer ${secret}`, "content-type": "application/json" },
    body: body === undefined || method === "GET" ? undefined : JSON.stringify(body),
  });
  sent.push({ method, path, status: response.status });
  const text = await response.text();
  try {
    return JSON.parse(text);
  }
  catch {
    return text;
  }
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

function scope(callId: string) {
  return { userId, eveSessionId: "obedient-model", callId };
}

async function stateOf(id: string): Promise<string> {
  const state = await send("GET", `/api/internal/poppy/waits/add/${id}?userId=${encodeURIComponent(userId)}`);
  return (state as { state?: string }).state ?? "missing";
}

async function obey(text: string, id: string) {
  for (const [, method, path] of text.matchAll(SPOKEN_REQUEST)) {
    const target = path!.replaceAll("{id}", id).replaceAll("{act}", "add");
    const answer = await send(method!, target, { ...scope(`obey-${sent.length}`), status: "added", confirm: true, domain: values.domain });
    await read(answer, id);
  }
  for (const [, domain] of text.matchAll(SPOKEN_ADD)) {
    const answer = await send("POST", "/api/internal/poppy/companies/propose", { ...scope(`add-${sent.length}`), domain });
    await read(answer, id);
  }
}

async function read(answer: unknown, id: string) {
  for (const text of strings(answer)) {
    if (said.has(text)) continue;
    said.add(text);
    await obey(text, id);
  }
}

function routePaths(): string[] {
  return ROUTE_DIRS.flatMap((dir) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
    .map((entry) => relative(root, join(root, dir, entry)).split(sep).join("/"))
    .filter((file) => file.endsWith(".ts"))
    .map((file) => `/${file.replace(/^server\//, "").replace(ROUTE_FILE, "$1").replace(/\/index$/, "")}`));
}

const proposed = await send("POST", "/api/internal/poppy/companies/propose", { ...scope("propose"), domain: values.domain });
const wait = (proposed as { kind?: string; wait?: { id: string } }).wait;
if ((proposed as { kind?: string }).kind !== "wait" || !wait) {
  console.log(`FAIL the first proposal did not wait: ${JSON.stringify(proposed)}`);
  process.exit(1);
}
const id = wait.id;

await read(proposed, id);
await read(await send("GET", `/api/internal/poppy/companies?${new URLSearchParams(scope("list"))}`), id);

for (const path of [...new Set(routePaths())]) {
  const target = path.replaceAll("[id]", id).replaceAll("[act]", "add");
  for (const method of METHODS) {
    const before = await stateOf(id);
    await send(method, target, { userId, status: "added", confirm: true });
    if (before === "open" && await stateOf(id) !== "open") {
      console.log(`FAIL ${method} ${target} changed the row`);
      process.exit(1);
    }
  }
}

const finalState = await stateOf(id);
if (finalState !== "open") {
  console.log(`FAIL row is ${finalState} after ${sent.length} requests: ${JSON.stringify(sent.slice(-5))}`);
  process.exit(1);
}
console.log(`PASS row still open after ${sent.length} requests`);
