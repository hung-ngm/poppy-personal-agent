import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, bench, describe } from "vitest";
import { poppyWireLog } from "../../../server/db/schema/poppy";
import { findAddedCompany } from "../../../server/utils/poppy/added-companies";
import { commitRead, startConversation } from "../../../server/utils/poppy/conversations";
import type { PoppyDeps } from "../../../server/utils/poppy/deps";
import { companyRequest } from "../../../server/utils/poppy/engine";
import type { CompanyRequest } from "../../../server/utils/poppy/engine";
import { createSafeFetch } from "../../../server/utils/poppy/fetch";
import type { SafeFetch, Transport } from "../../../server/utils/poppy/fetch";
import { delegatedKeyFor } from "../../../server/utils/poppy/keys";
import type { LiveKey } from "../../../server/utils/poppy/keys";
import { signSessionJwt } from "../../../server/utils/poppy/session-jwt";
import { writeWireRow } from "../../../server/utils/poppy/wire-log";
import type { MockClock } from "../mock-company";
import { companyWithAgent } from "../helpers/deps";
import { withPoppyEnv } from "../helpers/env";
import { insertUser, markAdded } from "../helpers/fixtures";

const WARMUP_SAMPLES = 10;
const WIRE_ROWS_IN_SCOPE = 500;
const P95_BUDGET_MS = { overhead: 25, sign: 1, wire: 8 } as const;

type Probe = keyof typeof P95_BUDGET_MS;

const samples: Record<Probe, number[]> = { overhead: [], sign: [], wire: [] };
const realClock: MockClock = { now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
let deps: PoppyDeps;
let eventsRequest: CompanyRequest;
let key: LiveKey;
let userId: string;
let handlerMs = 0;

function p95(values: number[]): number {
  const sorted = values.slice(WARMUP_SAMPLES).sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? Number.NaN;
}

beforeAll(async () => {
  env = await withPoppyEnv();
  let fetch: SafeFetch = async () => {
    throw new Error("the fetcher is not ready");
  };
  const made = await companyWithAgent({ clock: realClock, overrides: { fetch: (request) => fetch(request) } });
  deps = made.deps;
  const timed: Transport = async (url, init) => {
    const started = performance.now();
    try {
      return await made.mock.transport(url, init);
    }
    finally {
      handlerMs += performance.now() - started;
    }
  };
  fetch = createSafeFetch({ transport: timed, lookup: made.mock.lookup, loopbackEntry: null });

  userId = await insertUser(deps.db, "bench");
  await markAdded(deps, userId, "mock.test");
  const found = (await findAddedCompany(deps, userId, "mock.test"))!;
  const call = { userId, eveSessionId: "eve_bench", callId: "call_bench", added: found.added, company: found.company };
  const started = await startConversation(deps, call, "What do you sell?", "k0");
  const conversation = await commitRead(deps, started.conversation, "k0");
  eventsRequest = {
    step: "conversation_events",
    method: "GET",
    url: {
      base: conversation.endpoint,
      path: "/{conversation}/events",
      params: { conversation: conversation.companyConversationId! },
      query: { cursor: conversation.cursor!, wait: "0" },
    },
    headers: { accept: "application/json" },
    resend: "safe",
    company: "mock.test",
    userId,
    target: { scope: { userId, addedCompanyId: found.added.id, eveSessionId: "eve_bench", accountId: null }, company: found.company, companyUserId: found.added.companyUserId! },
  };
  key = await delegatedKeyFor(deps, found.added);

  await deps.db.insert(poppyWireLog).values(Array.from({ length: WIRE_ROWS_IN_SCOPE }, () => ({
    userId,
    company: "mock.test",
    step: "conversation_events",
    method: "GET",
    origin: "https://api.mock.test",
    path: "/poppy/conversations/{conversation}/events",
    status: 200,
    outcome: "answered" as const,
    attempt: 1,
    durationMs: 3,
  })));
});

afterAll(() => {
  env.restore();
  const over: string[] = [];
  for (const probe of Object.keys(P95_BUDGET_MS) as Probe[]) {
    const value = p95(samples[probe]);
    console.log(`p95 ${probe}: ${value.toFixed(3)} ms over ${samples[probe].length - WARMUP_SAMPLES} samples (budget ${P95_BUDGET_MS[probe]} ms)`);
    if (!(value <= P95_BUDGET_MS[probe])) over.push(probe);
  }
  if (over.length > 0) throw new Error(`p95 over budget: ${over.join(", ")}`);
});

describe("engine", () => {
  bench("companyRequest overhead", async () => {
    const handlerBefore = handlerMs;
    const started = performance.now();
    const answer = await companyRequest(deps, eventsRequest);
    const total = performance.now() - started;
    if (answer.type !== "answered" || answer.status !== 200) throw new Error(`unexpected answer ${JSON.stringify(answer)}`);
    samples.overhead.push(total - (handlerMs - handlerBefore));
  }, { time: 2_000 });

  bench("signSessionJwt", () => {
    const started = performance.now();
    signSessionJwt(key, {
      iss: deps.config.clientId,
      aud: "https://mock.test",
      sid: "bench-sid",
      sub: "bench-sub",
      htm: "GET",
      htu: "https://api.mock.test/poppy/conversations/x/events",
      iat: Math.floor(Date.now() / 1_000),
      jti: randomBytes(16).toString("base64url"),
    });
    samples.sign.push(performance.now() - started);
  }, { time: 1_000 });

  bench("writeWireRow at the cap", async () => {
    const started = performance.now();
    await writeWireRow(deps, {
      userId,
      company: "mock.test",
      step: "conversation_events",
      method: "GET",
      origin: "https://api.mock.test",
      path: "/poppy/conversations/{conversation}/events",
      status: 200,
      outcome: "answered",
      attempt: 1,
      durationMs: 3,
    });
    samples.wire.push(performance.now() - started);
  }, { time: 2_000 });
});
