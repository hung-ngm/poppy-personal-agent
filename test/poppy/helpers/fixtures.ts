import { user } from "../../../server/db/schema/auth";
import { poppyAddedCompanies } from "../../../server/db/schema/poppy";
import type { AddedCompanyRow } from "../../../server/db/schema/poppy";
import { confirmAdd, findAddedCompany, proposeCompany as proposeForUser } from "../../../server/utils/poppy/added-companies";
import { normalizeProposedDomain } from "../../../server/utils/poppy/allowlist";
import type { PoppyDb, PoppyDeps } from "../../../server/utils/poppy/deps";
import { newLocalId } from "../../../server/utils/poppy/ids";
import type { LoginSessionUserId } from "../../../server/utils/poppy/login-session-brand";

export async function insertUser(db: PoppyDb, id: string): Promise<string> {
  await db.insert(user).values({ id, name: id, email: `${id}@example.test` });
  return id;
}

export async function proposeCompany(db: PoppyDb, userId: string, requestedDomain: string): Promise<AddedCompanyRow> {
  const [row] = await db
    .insert(poppyAddedCompanies)
    .values({ id: newLocalId("pac"), userId, requestedDomain, status: "proposed" })
    .returning();
  return row!;
}

export function asLoginSessionUser(userId: string): LoginSessionUserId {
  return userId as LoginSessionUserId;
}

export async function markAdded(deps: PoppyDeps, userId: string, domain: string): Promise<AddedCompanyRow> {
  const proposed = await proposeForUser(deps, { userId, eveSessionId: "fixture", callId: `add ${domain}` }, domain);
  if (proposed.kind === "result" && proposed.result.status !== "ok") {
    throw new Error(`proposing ${domain} failed with ${proposed.result.status === "error" ? proposed.result.code : proposed.result.status}`);
  }
  if (proposed.kind === "wait") await confirmAdd(deps, asLoginSessionUser(userId), proposed.wait.id);
  const found = await findAddedCompany(deps, userId, normalizeProposedDomain(domain) ?? domain);
  if (!found) throw new Error(`${domain} was not added`);
  return found.added;
}
