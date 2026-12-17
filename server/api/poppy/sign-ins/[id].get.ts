import { poppySignInParamsSchema } from "~~/server/schemas/poppy";
import { signInPageCaller } from "~~/server/utils/poppy/login-session";
import { readSignInForPage } from "~~/server/utils/poppy/sign-in";

export default defineEventHandler(async (event) => {
  const { deps, userId } = await signInPageCaller(event);
  const { id } = await getValidatedRouterParams(event, poppySignInParamsSchema.parse);
  setResponseHeader(event, "cache-control", "no-store");
  const page = await readSignInForPage(deps, userId, id);
  if (!page) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  return page;
});
