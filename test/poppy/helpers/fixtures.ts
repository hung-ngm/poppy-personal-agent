import { user } from "../../../server/db/schema/auth";
import { poppyAddedCompanies } from "../../../server/db/schema/poppy";
import type { AddedCompanyRow } from "../../../server/db/schema/poppy";
import type { PoppyDb } from "../../../server/utils/poppy/deps";
import { newLocalId } from "../../../server/utils/poppy/ids";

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
