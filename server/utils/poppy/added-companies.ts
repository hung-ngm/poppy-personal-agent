import { and, eq, or, sql } from "drizzle-orm";
import { poppyAddedCompanies, poppyCompanies } from "../../db/schema/poppy";
import type { AddedCompanyRow, CompanyRow } from "../../db/schema/poppy";
import type { PoppyDeps } from "./deps";
import { discoverCompany, normalizeDomain } from "./discovery";
import { newCompanyUserId, newLocalId } from "./ids";

export async function findAddedCompany(
  deps: PoppyDeps,
  userId: string,
  requestedDomain: string,
): Promise<{ added: AddedCompanyRow; company: CompanyRow } | null> {
  const domain = requestedDomain.toLowerCase();
  const [row] = await deps.db
    .select({ added: poppyAddedCompanies, company: poppyCompanies })
    .from(poppyAddedCompanies)
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(and(
      eq(poppyAddedCompanies.userId, userId),
      eq(poppyAddedCompanies.status, "added"),
      or(eq(poppyCompanies.domain, domain), sql`${domain} = any(${poppyCompanies.requestedDomains})`),
    ))
    .limit(1);
  return row ?? null;
}

export async function setAddedCompany(
  deps: PoppyDeps,
  input: { userId: string; requestedDomain: string },
): Promise<AddedCompanyRow> {
  const requestedDomain = normalizeDomain(input.requestedDomain);
  if (requestedDomain === null) throw new TypeError(`${input.requestedDomain} is not a Company domain`);

  const [proposed] = await deps.db
    .insert(poppyAddedCompanies)
    .values({ id: newLocalId("pac"), userId: input.userId, requestedDomain, status: "proposed" })
    .onConflictDoUpdate({
      target: [poppyAddedCompanies.userId, poppyAddedCompanies.requestedDomain],
      set: { status: sql`case when ${poppyAddedCompanies.status} = 'added' then 'added' else 'proposed' end` },
    })
    .returning();

  const discovered = await discoverCompany(deps, requestedDomain, { fresh: false, userId: input.userId });
  if (!discovered.ok) throw new Error(`discovery of ${requestedDomain} failed with ${discovered.code}`);

  const [added] = await deps.db
    .update(poppyAddedCompanies)
    .set({
      companyId: discovered.company.id,
      status: "added",
      decidedAt: new Date(deps.now()),
      companyUserId: sql`coalesce(${poppyAddedCompanies.companyUserId}, ${newCompanyUserId()})`,
    })
    .where(eq(poppyAddedCompanies.id, proposed!.id))
    .returning();
  return added!;
}
