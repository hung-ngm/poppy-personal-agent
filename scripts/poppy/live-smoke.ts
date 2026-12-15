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
const SIGN_IN_POLL_MS = 2_000;
const SIGN_IN_WAIT_MS = 10 * 60 * 1000;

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

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "origin": { type: "string" },
    "user": { type: "string" },
    "app-user": { type: "string" },
    "company": { type: "string", default: SMOKE_COMPANY },
    "scope": { type: "string", multiple: true },
    "operation": { type: "string" },
    "preflight": { type: "boolean", default: false },
  },
});

const mode = positionals[0] ?? "conversation";
if (mode !== "conversation" && mode !== "sign-in") fail(`live-smoke has no mode ${mode}.`);
const company = values.company.trim().toLowerCase();
if (company === REFUSED_COMPANY) fail(`live-smoke never contacts ${REFUSED_COMPANY}.`);
if (mode === "conversation" && company !== SMOKE_COMPANY) fail(`live-smoke accepts only ${SMOKE_COMPANY}.`);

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

type SignInState = {
  status: "pending" | "completed" | "denied" | "expired";
  errorCode: string | null;
  account: { id: string; scopes: string[] } | null;
  flow: { request: "par" | "plain"; proof: "DPoP" | "Bearer" } | null;
  tokenType: "DPoP" | "Bearer" | null;
};
type InternalAnswer = {
  status: string;
  code?: string;
  signInId?: string;
  url?: string;
  data?: { httpStatus?: number };
};

async function signIn(origin: string, userId: string, secret: string, scopes: string[], operation: string): Promise<void> {
  const startedAt = Date.now();
  const eveSessionId = `live-smoke-session-${startedAt}`;
  const internal = async <T>(path: string, body?: Record<string, unknown>): Promise<T> => {
    const response = await fetch(`${origin}/api/internal/poppy/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "authorization": `Bearer ${secret}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) fail(`${path.split("?")[0]} answered http ${response.status}`);
    return await response.json() as T;
  };
  const readState = (signInId: string) =>
    internal<SignInState>(`sign-ins/${encodeURIComponent(signInId)}?${new URLSearchParams({ userId })}`);

  const opened = await internal<InternalAnswer>("sign-ins", {
    userId,
    eveSessionId,
    callId: `live-smoke-sign-in-${startedAt}`,
    company,
    scopes,
    account: "new",
  });
  if (opened.status !== "park" || !opened.signInId || !opened.url) fail(`sign-in ${opened.code ?? opened.status}`);
  console.log(`sign-in page: ${opened.url}`);
  let state = await readState(opened.signInId);
  console.log(`path: ${state.flow?.request ?? "unknown"} ${state.flow?.proof ?? "unknown"}`);

  const deadline = startedAt + SIGN_IN_WAIT_MS;
  while (state.status === "pending" && Date.now() < deadline) {
    await sleep(SIGN_IN_POLL_MS);
    state = await readState(opened.signInId);
  }
  console.log(`sign-in ${state.status === "pending" ? "still pending" : state.status}`);
  if (state.errorCode) console.log(`error: ${state.errorCode}`);
  if (state.status !== "completed" || !state.account) process.exit(1);
  console.log(`granted scopes: ${state.account.scopes.join(" ")}`);
  console.log(`token type: ${state.tokenType ?? "unknown"}`);

  const answer = await internal<InternalAnswer>("api/call", {
    userId,
    eveSessionId,
    callId: `live-smoke-operation-${startedAt}`,
    domain: company,
    operation,
    account: state.account.id,
  });
  if (answer.status === "ok") console.log(`operation http status: ${String(answer.data?.httpStatus)}`);
  else console.log(`operation ${answer.status}${answer.code ? ` ${answer.code}` : ""}`);
}

if (mode === "sign-in") {
  const userId = values["app-user"] ?? values.user;
  const scopes = values.scope ?? [];
  if (!values.origin || !userId || scopes.length === 0 || !values.operation) {
    fail("usage: node scripts/poppy/live-smoke.ts sign-in --origin <identity origin> --company <domain> --app-user <app user id> --scope <scope> --operation <operationId>");
  }
  const secret = process.env.INTERNAL_API_SECRET;
  if (!secret) fail("Set INTERNAL_API_SECRET to the identity origin deployment's value.");
  await signIn(values.origin.replace(/\/+$/, ""), userId, secret, scopes, values.operation);
}
else if (values.preflight) {
  await preflight();
}
else {
  if (!values.origin || !values.user) fail("usage: node scripts/poppy/live-smoke.ts --origin <identity origin> --user <app user id> [--preflight]");
  const secret = process.env.INTERNAL_API_SECRET;
  if (!secret) fail("Set INTERNAL_API_SECRET to the identity origin deployment's value.");
  await converse(values.origin.replace(/\/+$/, ""), values.user, secret);
}
