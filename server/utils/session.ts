import type { H3Event } from "h3";
import { fromNodeHeaders } from "better-auth/node";
import { auth } from "~~/auth";
import { getNodeRequest } from "~~/server/utils/h3-node";

export async function requireSessionUserId(event: H3Event): Promise<string> {
  const session = await auth.api.getSession({
    headers: fromNodeHeaders(getNodeRequest(event).headers),
  });

  if (!session?.user?.id) {
    throw createError({
      statusCode: 401,
      statusMessage: "Unauthorized",
    });
  }

  return session.user.id;
}

export async function readLoginSession(event: H3Event): Promise<{ userId: string; sessionId: string } | null> {
  const session = await auth.api.getSession({
    headers: fromNodeHeaders(getNodeRequest(event).headers),
  });
  if (!session?.user?.id || !session.session?.id) return null;
  return { userId: session.user.id, sessionId: session.session.id };
}
