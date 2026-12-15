import { sql } from "drizzle-orm";
import { poppyWireLog } from "../../db/schema/poppy";
import type { PoppyDeps } from "./deps";

export const WIRE_LOG_KEPT_ROWS = 500;

export type WireRow = Omit<typeof poppyWireLog.$inferInsert, "id">;

export async function writeWireRow(deps: PoppyDeps, row: WireRow): Promise<void> {
  await deps.db.transaction(async (tx) => {
    await tx.insert(poppyWireLog).values(row);
    await tx.execute(sql`
      delete from ${poppyWireLog}
      where ${poppyWireLog.id} < (
        select ${poppyWireLog.id} from ${poppyWireLog}
        order by ${poppyWireLog.id} desc
        offset ${WIRE_LOG_KEPT_ROWS - 1} limit 1
      )`);
  });
}
