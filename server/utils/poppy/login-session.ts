import type { H3Event } from "h3";
import { readLoginSession, requireSessionUserId } from "../session";
import { poppyConfig } from "./config";
import { poppyDeps } from "./deps";
import type { PoppyDeps } from "./deps";
import { guardIdentityOrigin } from "./identity";
import type { LoginSessionUserId } from "./login-session-brand";

export type { LoginSessionUserId } from "./login-session-brand";

export async function requireLoginSessionUser(event: H3Event): Promise<LoginSessionUserId> {
  const config = await poppyConfig();
  if (!config) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  const origin = getRequestHeader(event, "origin");
  if (origin !== undefined && origin !== config.identityOrigin) {
    throw createError({ statusCode: 403, statusMessage: "Forbidden" });
  }
  return await requireSessionUserId(event) as LoginSessionUserId;
}

export async function signInPageCaller(event: H3Event): Promise<{ deps: PoppyDeps; userId: string; sessionId: string }> {
  const notFound = () => createError({ statusCode: 404, statusMessage: "Not Found" });
  const config = await guardIdentityOrigin(getRequestURL(event).origin);
  if (!config) throw notFound();
  const origin = getRequestHeader(event, "origin");
  if (origin !== undefined && origin !== config.identityOrigin) throw notFound();
  const deps = await poppyDeps();
  if (!deps) throw notFound();
  const session = await readLoginSession(event);
  if (!session) throw notFound();
  return { deps, ...session };
}
