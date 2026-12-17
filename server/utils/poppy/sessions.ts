import { and, eq, isNull } from "drizzle-orm";
import { poppyAddedCompanies, poppyCompanies, poppySessions } from "../../db/schema/poppy";
import type { SessionRow } from "../../db/schema/poppy";
import type { PoppyDeps } from "./deps";
import { newLocalId, randomToken } from "./ids";
import { declaredExtensionsFor, serializeExtensionsHeader } from "./versions";
import type { ImplementedVersion } from "./versions";

export type SessionScope = { userId: string; addedCompanyId: string; eveSessionId: string; accountId: string | null };

export type SessionEndReason = NonNullable<SessionRow["endReason"]>;

async function liveSession(deps: PoppyDeps, scope: SessionScope): Promise<SessionRow | undefined> {
  const [row] = await deps.db
    .select()
    .from(poppySessions)
    .where(and(
      eq(poppySessions.userId, scope.userId),
      eq(poppySessions.addedCompanyId, scope.addedCompanyId),
      eq(poppySessions.eveSessionId, scope.eveSessionId),
      scope.accountId === null ? isNull(poppySessions.accountId) : eq(poppySessions.accountId, scope.accountId),
      isNull(poppySessions.endedAt),
    ))
    .limit(1);
  return row;
}

async function extensionsHeaderFor(deps: PoppyDeps, addedCompanyId: string): Promise<string> {
  const [row] = await deps.db
    .select({ document: poppyCompanies.document })
    .from(poppyAddedCompanies)
    .innerJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(eq(poppyAddedCompanies.id, addedCompanyId))
    .limit(1);
  if (!row) throw new Error("a Session needs an Added Company with a discovered Company");
  return serializeExtensionsHeader(declaredExtensionsFor(row.document.extensions));
}

export async function endSession(deps: PoppyDeps, sessionId: string, reason: SessionEndReason): Promise<void> {
  await deps.db
    .update(poppySessions)
    .set({ endedAt: new Date(deps.now()), endReason: reason })
    .where(and(eq(poppySessions.id, sessionId), isNull(poppySessions.endedAt)));
}

export async function ensureSession(deps: PoppyDeps, scope: SessionScope, version: ImplementedVersion): Promise<SessionRow> {
  const poppyExtensions = await extensionsHeaderFor(deps, scope.addedCompanyId);
  const live = await liveSession(deps, scope);
  if (live?.poppyExtensions === poppyExtensions) return live;
  if (live) await endSession(deps, live.id, "extensions_changed");

  await deps.db
    .insert(poppySessions)
    .values({ id: newLocalId("pss"), ...scope, sid: randomToken(), poppyVersion: version, poppyExtensions })
    .onConflictDoNothing();
  const started = await liveSession(deps, scope);
  if (!started) throw new Error("the Session row is missing right after its insert");
  return started;
}
