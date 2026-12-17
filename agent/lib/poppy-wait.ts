import {
  ConnectionAuthorizationFailedError,
  ConnectionAuthorizationRequiredError,
  defineInteractiveAuthorization,
  isConnectionAuthorizationFailedError,
} from "eve/connections";
import type { ConnectionPrincipal, TokenResult } from "eve/connections";
import type { ToolContext } from "eve/tools";
import type { PoppyAct, PoppyNeedsUser, PoppyWait } from "../../shared/types/poppy.js";
import { putPoppyCallbackUrl, readPoppyWait } from "./poppy-internal.js";

export const POPPY_WAIT_CAP_MS = 3_600_000;

const CONNECTION = "poppy";
const CALL_KEY_LENGTH = 40;
const PAGE_PATH = /^\/poppy\/(add|sign-in|approve)\/([A-Za-z0-9_-]+)$/;
const ACTS_BY_PAGE: Record<string, PoppyAct> = { "add": "add", "sign-in": "sign_in", "approve": "approval" };

type WaitTarget = { act: PoppyAct; id: string; pageUrl: string; eveSessionId: string; callId: string };

const failed = (reason: string) => new ConnectionAuthorizationFailedError(CONNECTION, { reason });

export function waitTarget(connectionUrl: string): WaitTarget {
  let url: URL;
  try {
    url = new URL(connectionUrl);
  }
  catch {
    throw failed("poppy_connection_invalid");
  }
  const page = PAGE_PATH.exec(url.pathname);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const eveSessionId = fragment.get("session");
  const callId = fragment.get("call");
  if (!page || !eveSessionId || !callId) throw failed("poppy_connection_invalid");
  url.hash = "";
  return { act: ACTS_BY_PAGE[page[1]!]!, id: page[2]!, pageUrl: url.href, eveSessionId, callId };
}

function userIdOf(principal: ConnectionPrincipal): string {
  if (principal.type !== "user") throw failed("principal_required");
  return principal.id;
}

async function reaching<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  }
  catch {
    throw failed("poppy_unavailable");
  }
}

async function settledMarker(principal: ConnectionPrincipal, target: WaitTarget, openIsSettled: boolean): Promise<TokenResult> {
  const userId = userIdOf(principal);
  const state = await reaching(() => readPoppyWait(userId, target.act, target.id));
  if (!state) throw failed("poppy_row_missing");
  if (state.state === "open" && !openIsSettled) throw new ConnectionAuthorizationRequiredError(CONNECTION);
  return { token: `poppy:${target.act}:${target.id}:settled` };
}

export const poppyWait = defineInteractiveAuthorization({
  async getToken({ principal, connection }) {
    return settledMarker(principal, waitTarget(connection.url), false);
  },
  async startAuthorization({ principal, connection, callbackUrl }) {
    const target = waitTarget(connection.url);
    const userId = userIdOf(principal);
    const prompt = await reaching(() => putPoppyCallbackUrl({
      userId,
      eveSessionId: target.eveSessionId,
      callId: target.callId,
      act: target.act,
      id: target.id,
      callbackUrl,
    }));
    return {
      challenge: {
        url: target.pageUrl,
        expiresAt: new Date(Date.now() + POPPY_WAIT_CAP_MS).toISOString(),
        displayName: prompt.displayName,
        instructions: prompt.instructions,
      },
    };
  },
  async completeAuthorization({ principal, connection }) {
    return settledMarker(principal, waitTarget(connection.url), true);
  },
});

export function callKey(callId: string): string {
  return callId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, CALL_KEY_LENGTH);
}

export function waitAuthKey(wait: PoppyWait, callId: string): string {
  return `poppy.${wait.act}.${wait.id}.${callKey(callId)}`;
}

export async function awaitUser(
  ctx: Pick<ToolContext, "getToken" | "callId" | "session">,
  wait: PoppyWait,
): Promise<"settled" | PoppyNeedsUser> {
  const fragment = `#session=${encodeURIComponent(ctx.session.id)}&call=${encodeURIComponent(ctx.callId)}`;
  try {
    await ctx.getToken(poppyWait, { authKey: waitAuthKey(wait, ctx.callId), connection: { url: `${wait.url}${fragment}` } });
    return "settled";
  }
  catch (error) {
    if (isConnectionAuthorizationFailedError(error)) return { status: "needs_user", act: wait.act, url: wait.url };
    throw error;
  }
}
