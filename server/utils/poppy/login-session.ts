import type { H3Event } from "h3";
import { requireSessionUserId } from "../session";
import { poppyConfig } from "./config";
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
