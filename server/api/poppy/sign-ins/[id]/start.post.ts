import { poppySignInParamsSchema, poppySignInStartBodySchema } from "~~/server/schemas/poppy";
import { signInPageCaller } from "~~/server/utils/poppy/login-session";
import { readSignInForPage, SignInUnavailable, startSignIn } from "~~/server/utils/poppy/sign-in";

export default defineEventHandler(async (event) => {
  const { deps, userId, sessionId } = await signInPageCaller(event);
  const { id } = await getValidatedRouterParams(event, poppySignInParamsSchema.parse);
  const body = await readValidatedBody(event, poppySignInStartBodySchema.parse);
  setResponseHeader(event, "cache-control", "no-store");
  if (!await readSignInForPage(deps, userId, id)) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  try {
    return await startSignIn(deps, { userId, loginSessionId: sessionId, signInId: id, label: body?.label ?? null });
  }
  catch (error) {
    if (error instanceof SignInUnavailable) {
      throw createError({ statusCode: 502, statusMessage: "The Company did not answer", data: { code: "company_unavailable" } });
    }
    throw error;
  }
});
