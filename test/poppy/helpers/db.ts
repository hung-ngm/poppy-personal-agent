import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { PoppyDb } from "../../../server/utils/poppy/deps";

const MIGRATIONS = join(import.meta.dirname, "..", "..", "..", "server", "db", "migrations", "postgresql");

let migratedTemplate: Promise<PGlite> | undefined;

function template(): Promise<PGlite> {
  migratedTemplate ??= (async () => {
    const client = new PGlite();
    await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS });
    return client;
  })();
  return migratedTemplate;
}

export async function createTestDb(): Promise<PoppyDb> {
  const client = await (await template()).clone();
  if (!(client instanceof PGlite)) throw new TypeError("PGlite clone returned another client type");
  return drizzle({ client });
}
