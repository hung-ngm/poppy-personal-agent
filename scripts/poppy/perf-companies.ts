import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import postgres from "postgres";

const USAGE = "usage: node scripts/poppy/perf-companies.ts propose [--users 20] [--domain localhost:4010]\n"
  + "       node scripts/poppy/perf-companies.ts list [--rows 50] [--runs 200]";
const USER_PREFIX = "perf-p4-";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    users: { type: "string", default: "20" },
    rows: { type: "string", default: "50" },
    runs: { type: "string", default: "200" },
    domain: { type: "string", default: "localhost:4010" },
  },
});

const command = positionals[0];
const databaseUrl = process.env.DATABASE_URL;
const secret = process.env.INTERNAL_API_SECRET;
if ((command !== "propose" && command !== "list") || !databaseUrl || !secret) {
  console.error(USAGE);
  console.error("Set DATABASE_URL and INTERNAL_API_SECRET, and APP_ORIGIN when the app is not on http://localhost:3000.");
  process.exit(2);
}

const appOrigin = (process.env.APP_ORIGIN ?? "http://localhost:3000").replace(/\/+$/, "");
const sql = postgres(databaseUrl, { max: 2 });
const headers = { "authorization": `Bearer ${secret}`, "content-type": "application/json" };

const localId = (prefix: string) => `${prefix}_${randomBytes(16).toString("base64url").slice(0, 22)}`;

function percentile(samples: number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

function report(name: string, samples: number[]) {
  const round = (ms: number) => Math.round(ms * 10) / 10;
  console.log(`${name}: n=${samples.length} p50=${round(percentile(samples, 50))}ms p95=${round(percentile(samples, 95))}ms`);
}

async function seedUser(n: number): Promise<string> {
  const id = `${USER_PREFIX}${n}-${randomBytes(4).toString("hex")}`;
  await sql`insert into "user" (id, name, email) values (${id}, ${id}, ${`${id}@perf.test`})`;
  return id;
}

async function timed(request: () => Promise<Response>): Promise<number> {
  const started = performance.now();
  const response = await request();
  await response.text();
  if (!response.ok) throw new Error(`answered ${response.status}`);
  return performance.now() - started;
}

async function propose() {
  const samples: number[] = [];
  for (let n = 0; n < Number(values.users); n++) {
    const userId = await seedUser(n);
    const body = JSON.stringify({ userId, eveSessionId: "perf", callId: `propose-${n}`, domain: values.domain });
    samples.push(await timed(() => fetch(`${appOrigin}/api/internal/poppy/companies/propose`, { method: "POST", headers, body })));
  }
  report("propose", samples);
}

async function list() {
  const userId = await seedUser(0);
  const companyIds: string[] = [];
  for (let k = 0; k < Number(values.rows); k++) {
    const companyId = localId("pco");
    const domain = `${USER_PREFIX}${k}-${randomBytes(3).toString("hex")}.test`;
    const document = { organization: { name: `Perf Company ${k}`, domain }, agent: { protocols: [{ type: "poppy", description: "Perf" }] } };
    await sql`insert into poppy_companies (id, identifier, domain, name, document, fetched_at, expires_at)
      values (${companyId}, ${`https://${domain}`}, ${domain}, ${`Perf Company ${k}`}, ${sql.json(document)}, now(), now() + interval '1 hour')`;
    await sql`insert into poppy_added_companies (id, user_id, requested_domain, company_id, status, company_user_id, decided_at)
      values (${localId("pac")}, ${userId}, ${domain}, ${companyId}, 'added', ${localId("usr")}, now())`;
    companyIds.push(companyId);
  }
  const query = new URLSearchParams({ userId, eveSessionId: "perf", callId: "list" });
  const samples: number[] = [];
  try {
    for (let run = 0; run < Number(values.runs); run++) {
      samples.push(await timed(() => fetch(`${appOrigin}/api/internal/poppy/companies?${query}`, { headers })));
    }
  }
  finally {
    await sql`delete from poppy_companies where id in ${sql(companyIds)}`;
  }
  report("list", samples);
}

try {
  await (command === "propose" ? propose() : list());
}
finally {
  await sql`delete from "user" where id like ${`${USER_PREFIX}%`}`;
  await sql.end();
}
