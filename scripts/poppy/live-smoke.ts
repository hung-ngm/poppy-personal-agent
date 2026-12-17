import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const SMOKE_COMPANY = "cliffside-retail.com";
const REFUSED_COMPANY = "printwithpoppy.com";
const MAX_REDIRECTS = 3;
const WAIT_LIMIT_MS = 10 * 60 * 1000;
const MAX_READS = 40;
const TEXT_LIMIT = 8_000;
const PRINTED_TEXT = 500;
const QUESTION = "Which product categories do you sell?";

type CompanyText = { text: string };
type Step = {
  result: { status: string; code?: string; message?: string; reference?: string; data?: Record<string, unknown>; companyText?: CompanyText[] };
  next: "read" | "stop";
  pauseMs: number;
};

if (process.env.POPPY_LIVE_SMOKE !== "1") {
  console.error("live-smoke contacts a real Company. Set POPPY_LIVE_SMOKE=1 to run it.");
  process.exit(2);
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const { values } = parseArgs({
  options: {
    origin: { type: "string" },
    user: { type: "string" },
    company: { type: "string", default: SMOKE_COMPANY },
    preflight: { type: "boolean", default: false },
  },
});

const company = values.company.trim().toLowerCase();
if (company === REFUSED_COMPANY) fail(`live-smoke never contacts ${REFUSED_COMPANY}.`);
if (company !== SMOKE_COMPANY) fail(`live-smoke accepts only ${SMOKE_COMPANY}.`);

async function preflight(): Promise<void> {
  let url = new URL(`https://${SMOKE_COMPANY}/.well-known/poppy.json`);
  for (let hop = 0; ; hop++) {
    const response = await fetch(url, { redirect: "manual", headers: { accept: "application/json" } });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      if (hop >= MAX_REDIRECTS) fail(`More than ${MAX_REDIRECTS} redirects from ${url.href}`);
      const next = new URL(location, url);
      if (next.protocol !== "https:") fail(`Redirect to a non-HTTPS URL: ${next.href}`);
      url = next;
      continue;
    }
    if (!response.ok) fail(`${url.href} answered ${response.status}`);
    const document = await response.json() as {
      protocol_version?: unknown;
      organization?: { domain?: unknown };
      agent?: { protocols?: { type?: unknown; endpoint?: unknown }[] };
    };
    const hasPoppy = (document.agent?.protocols ?? []).some((protocol) => protocol.type === "poppy" && typeof protocol.endpoint === "string");
    console.log(`final url: ${url.href}`);
    console.log(`protocol_version: ${String(document.protocol_version)}`);
    console.log(`organization.domain: ${String(document.organization?.domain)}`);
    console.log(`poppy endpoint: ${hasPoppy ? "yes" : "no"}`);
    return;
  }
}

async function converse(origin: string, userId: string, secret: string): Promise<void> {
  const scope = { userId, eveSessionId: `smoke-${randomBytes(8).toString("hex")}`, callId: `smoke-${randomBytes(8).toString("hex")}`, company };
  const post = async (route: "message" | "read" | "commit", body: Record<string, unknown>): Promise<Step> => {
    const started = performance.now();
    const response = await fetch(`${origin}/api/internal/poppy/${route}`, {
      method: "POST",
      headers: { "authorization": `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ ...scope, ...body }),
    });
    const wallMs = performance.now() - started;
    const companyMs = Number(/company;dur=([\d.]+)/.exec(response.headers.get("server-timing") ?? "")?.[1] ?? 0);
    console.log(`${route} http ${response.status} hop_ms: ${Math.round(wallMs - companyMs)}`);
    if (!response.ok) fail(`${route} answered ${response.status}: ${await response.text()}`);
    return await response.json() as Step;
  };

  const deadline = Date.now() + WAIT_LIMIT_MS;
  let budget = TEXT_LIMIT;
  const texts: string[] = [];
  const take = (step: Step) => {
    for (const item of step.result.companyText ?? []) {
      texts.push(item.text);
      budget = Math.max(0, budget - item.text.length);
    }
    return step;
  };

  let step = take(await post("message", { text: QUESTION, conversation: null, readIndex: 0, deadline, textBudget: budget }));
  const conversation = step.result.data?.conversation;
  let readIndex = 0;
  while (step.result.status === "ok" && step.next === "read" && readIndex < MAX_READS && typeof conversation === "string") {
    if (step.pauseMs > 0) await sleep(step.pauseMs);
    readIndex++;
    step = take(await post("read", { conversation, commitIndex: readIndex - 1, readIndex, deadline, textBudget: budget }));
  }
  const committed = typeof conversation === "string"
    ? await post("commit", { conversation, commitIndex: readIndex, close: true })
    : undefined;

  const { result } = step;
  console.log(`status: ${result.status}`);
  if (result.status !== "ok") console.log(`code: ${result.code ?? ""} ${result.message ?? ""} ${result.reference ?? ""}`.trim());
  console.log(`stoppedBecause: ${String(step.next === "read" ? "time_limit" : result.data?.stoppedBecause)}`);
  console.log(`companyText: ${texts.join("\n").slice(0, PRINTED_TEXT)}`);
  console.log(`working: ${String(result.data?.working)}`);
  console.log(`closed: ${String(committed?.result.data?.closed ?? result.data?.closed)}`);
}

if (values.preflight) {
  await preflight();
}
else {
  if (!values.origin || !values.user) fail("usage: node scripts/poppy/live-smoke.ts --origin <identity origin> --user <app user id> [--preflight]");
  const secret = process.env.INTERNAL_API_SECRET;
  if (!secret) fail("Set INTERNAL_API_SECRET to the identity origin deployment's value.");
  await converse(values.origin.replace(/\/+$/, ""), values.user, secret);
}
