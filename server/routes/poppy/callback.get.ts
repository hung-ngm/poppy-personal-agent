import { agent } from "~~/shared/agent";
import { readLoginSession } from "~~/server/utils/session";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { guardIdentityOrigin } from "~~/server/utils/poppy/identity";
import { finishSignIn } from "~~/server/utils/poppy/sign-in";
import type { FinishAnswer } from "~~/server/utils/poppy/sign-in";

const PLAIN_TEXT: Record<Extract<FinishAnswer, { kind: "plain" }>["message"], string> = {
  sign_in_to_app: `Sign in to ${agent.name} in this browser, then open the link from your chat again.`,
  not_valid: "This sign-in link is not valid. Ask in your chat again.",
  other_browser: "This sign-in was started in another browser. Finish it there.",
};

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export default defineEventHandler(async (event) => {
  setResponseHeader(event, "cache-control", "no-store");
  setResponseHeader(event, "referrer-policy", "no-referrer");
  const config = await guardIdentityOrigin(getRequestURL(event).origin);
  const deps = config && await poppyDeps();
  if (!deps) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  const session = await readLoginSession(event);
  const query = Object.fromEntries(Object.entries(getQuery(event)).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const answer = await finishSignIn(deps, { userId: session?.userId ?? null, loginSessionId: session?.sessionId ?? null, query });
  if (answer.kind === "page") return sendRedirect(event, `/poppy/sign-in/${answer.signInId}`, 303);
  setResponseHeader(event, "content-type", "text/html; charset=utf-8");
  setResponseHeader(event, "content-security-policy", "default-src 'none'; style-src 'unsafe-inline'");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(agent.name)}</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><p>${escapeHtml(PLAIN_TEXT[answer.message])}</p></body></html>`;
});
