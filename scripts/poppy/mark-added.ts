import { parseArgs } from "node:util";
import postgres from "postgres";
import { newCompanyUserId, newLocalId } from "../../server/utils/poppy/ids.ts";

const USAGE = "usage: node scripts/poppy/mark-added.ts --origin <identity origin> --email <app user email> --domain <company domain>";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const { values } = parseArgs({
  options: {
    origin: { type: "string" },
    email: { type: "string" },
    domain: { type: "string" },
  },
});

if (!values.origin || !values.email || !values.domain) fail(USAGE);
const databaseUrl = process.env.DATABASE_URL;
const internalSecret = process.env.INTERNAL_API_SECRET;
if (!databaseUrl) fail("Set DATABASE_URL to the identity origin deployment's database.");
if (!internalSecret) fail("Set INTERNAL_API_SECRET to the identity origin deployment's value.");

const origin = values.origin.replace(/\/+$/, "");
const email = values.email.trim().toLowerCase();
const domain = values.domain.trim().toLowerCase();
const sql = postgres(databaseUrl, { max: 1 });

try {
  const [appUser] = await sql<{ id: string }[]>`select id from "user" where lower(email) = ${email}`;
  if (!appUser) fail(`No app user has the email ${email}.`);

  await sql`
    insert into poppy_added_companies (id, user_id, requested_domain, status)
    values (${newLocalId("pac")}, ${appUser.id}, ${domain}, 'proposed')
    on conflict (user_id, requested_domain) do nothing`;

  const started = performance.now();
  const response = await fetch(`${origin}/api/internal/poppy/discover`, {
    method: "POST",
    headers: { "authorization": `Bearer ${internalSecret}`, "content-type": "application/json" },
    body: JSON.stringify({ userId: appUser.id, company: domain }),
  });
  const discoveryMs = Math.round(performance.now() - started);
  const result = await response.json() as { status?: string; name?: string; code?: string; message?: string };
  if (!response.ok || result.status !== "ok") {
    fail(`Discovery failed after ${discoveryMs} ms: ${response.status} ${result.code ?? ""} ${result.message ?? ""}`.trim());
  }

  const [company] = await sql<{ id: string }[]>`
    select id from poppy_companies
    where domain = ${domain} or ${domain} = any(requested_domains)
    order by fetched_at desc limit 1`;
  if (!company) fail(`Discovery succeeded but no Company row matches ${domain}.`);

  await sql`
    update poppy_added_companies
    set status = 'added',
        company_id = ${company.id},
        decided_at = now(),
        company_user_id = coalesce(company_user_id, ${newCompanyUserId()}),
        updated_at = now()
    where user_id = ${appUser.id} and requested_domain = ${domain}`;

  console.log(`added: ${result.name}`);
  console.log(`discovery_ms: ${discoveryMs}`);
}
finally {
  await sql.end();
}
