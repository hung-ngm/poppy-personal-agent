import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { PoppyDb } from "../../../server/utils/poppy/deps";

const MIGRATIONS = join(import.meta.dirname, "..", "..", "..", "server", "db", "migrations", "postgresql");

export async function createTestDb(): Promise<PoppyDb> {
  const db = drizzle({ client: new PGlite() });
  await migrate(db, { migrationsFolder: MIGRATIONS });
  return db;
}
