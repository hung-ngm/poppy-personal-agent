import { and, eq } from "drizzle-orm";
import { poppyAddedCompanies, poppyCompanies, poppyWaits } from "../../db/schema/poppy";
import type { WaitRow } from "../../db/schema/poppy";
import type { PoppyAct, PoppyCallScope, PoppyWaitState, PoppyWakePrompt } from "../../../shared/types/poppy";
import { isValidEveResumeUrl } from "../connect";
import type { PoppyConfig } from "./config";
import type { PoppyDeps } from "./deps";
import { newLocalId } from "./ids";
import { openSecret, sealSecret } from "./kek";
import { readApprovalAct } from "./operations";
import { readSignInAct } from "./sign-in";

export const WAIT_CAP_MS = 3_600_000;
export const WAKE_TIMEOUT_MS = 5_000;

export type ActReader = (deps: PoppyDeps, id: string) =>
  Promise<{ userId: string; open: boolean; prompt: PoppyWakePrompt } | undefined>;

const ACT_PAGES: Record<PoppyAct, string> = { add: "add", sign_in: "sign-in", approval: "approve" };

const readAddRow: ActReader = async (deps, id) => {
  const [row] = await deps.db
    .select({ userId: poppyAddedCompanies.userId, status: poppyAddedCompanies.status, requestedDomain: poppyAddedCompanies.requestedDomain, domain: poppyCompanies.domain })
    .from(poppyAddedCompanies)
    .leftJoin(poppyCompanies, eq(poppyAddedCompanies.companyId, poppyCompanies.id))
    .where(eq(poppyAddedCompanies.id, id))
    .limit(1);
  if (!row) return undefined;
  return {
    userId: row.userId,
    open: row.status === "proposed",
    prompt: {
      displayName: `Add ${row.domain ?? row.requestedDomain}`,
      instructions: "Open this page while signed in to add or decline this Company.",
    },
  };
};

const readSignInRow: ActReader = (deps, id) => readSignInAct(deps, id);

const readApprovalRow: ActReader = (deps, id) => readApprovalAct(deps, id);

export const actReaders: Record<PoppyAct, ActReader> = { add: readAddRow, sign_in: readSignInRow, approval: readApprovalRow };

export function actPageUrl(config: PoppyConfig, act: PoppyAct, id: string): string {
  return `${config.identityOrigin}/poppy/${ACT_PAGES[act]}/${id}`;
}

export async function waitState(deps: PoppyDeps, act: PoppyAct, id: string, userId: string): Promise<PoppyWaitState | undefined> {
  const row = await actReaders[act](deps, id);
  if (!row || row.userId !== userId) return undefined;
  return { state: row.open ? "open" : "settled" };
}

function callbackOrigins(config: PoppyConfig): string[] {
  const production = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  return production ? [config.identityOrigin, `https://${production}`] : [config.identityOrigin];
}

const EVE_DEV_HOST = "127.0.0.1";

function isEveDevHost(config: PoppyConfig, url: URL): boolean {
  return new URL(config.identityOrigin).protocol === "http:" && url.protocol === "http:" && url.hostname === EVE_DEV_HOST;
}

export function isPoppyCallbackUrl(config: PoppyConfig, url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  }
  catch {
    return false;
  }
  if (!isValidEveResumeUrl(url, parsed.origin)) return false;
  return callbackOrigins(config).includes(parsed.origin) || isEveDevHost(config, parsed);
}

const sealContext = (id: string) => `poppy_waits.sealed_callback_url:${id}`;

export async function storeCallbackUrl(
  deps: PoppyDeps,
  input: PoppyCallScope & { act: PoppyAct; id: string; callbackUrl: string },
): Promise<PoppyWakePrompt | undefined> {
  if (!isPoppyCallbackUrl(deps.config, input.callbackUrl)) return undefined;
  const row = await actReaders[input.act](deps, input.id);
  if (!row || row.userId !== input.userId || !row.open) return undefined;

  const call = and(
    eq(poppyWaits.act, input.act),
    eq(poppyWaits.rowId, input.id),
    eq(poppyWaits.eveSessionId, input.eveSessionId),
    eq(poppyWaits.callId, input.callId),
  );
  const deadline = new Date(deps.now() + WAIT_CAP_MS);
  const id = newLocalId("pwt");
  const [inserted] = await deps.db
    .insert(poppyWaits)
    .values({
      id,
      userId: input.userId,
      act: input.act,
      rowId: input.id,
      eveSessionId: input.eveSessionId,
      callId: input.callId,
      sealedCallbackUrl: sealSecret(input.callbackUrl, sealContext(id)),
      deadline,
    })
    .onConflictDoNothing({ target: [poppyWaits.act, poppyWaits.rowId, poppyWaits.eveSessionId, poppyWaits.callId] })
    .returning({ id: poppyWaits.id });
  if (!inserted) {
    const [existing] = await deps.db.select({ id: poppyWaits.id }).from(poppyWaits).where(call).limit(1);
    if (!existing) return undefined;
    await deps.db
      .update(poppyWaits)
      .set({ sealedCallbackUrl: sealSecret(input.callbackUrl, sealContext(existing.id)), deadline })
      .where(eq(poppyWaits.id, existing.id));
  }
  return row.prompt;
}

async function wakeOne(row: WaitRow): Promise<void> {
  try {
    const url = openSecret(row.sealedCallbackUrl, sealContext(row.id));
    await fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(WAKE_TIMEOUT_MS) });
  }
  catch (error) {
    console.error(`[poppy] wake ${row.id} failed: ${error instanceof Error ? error.name : "unknown error"}`);
  }
}

export async function wake(deps: PoppyDeps, act: PoppyAct, id: string): Promise<void> {
  const rows = await deps.db
    .delete(poppyWaits)
    .where(and(eq(poppyWaits.act, act), eq(poppyWaits.rowId, id)))
    .returning();
  const now = deps.now();
  await Promise.all(rows.filter((row) => row.deadline.getTime() > now).map(wakeOne));
}
