import { poppySignInParamsSchema } from "~~/server/schemas/poppy";
import { signInPageCaller } from "~~/server/utils/poppy/login-session";
import { cancelSignIn, readSignInForPage } from "~~/server/utils/poppy/sign-in";

export default defineEventHandler(async (event) => {
  const { deps, userId } = await signInPageCaller(event);
  const { id } = await getValidatedRouterParams(event, poppySignInParamsSchema.parse);
  if (!await readSignInForPage(deps, userId, id)) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  await cancelSignIn(deps, userId, id);
  return readSignInForPage(deps, userId, id);
});
