import { user } from "../../../server/db/schema/auth";
import type { PoppyDb } from "../../../server/utils/poppy/deps";

export async function insertUser(db: PoppyDb, id: string): Promise<string> {
  await db.insert(user).values({ id, name: id, email: `${id}@example.test` });
  return id;
}
