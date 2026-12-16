import { poppySignInBodySchema } from "~~/server/schemas/poppy";
import { requireInternalRequest } from "~~/server/utils/internal-api";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { requestSignIn } from "~~/server/utils/poppy/sign-in";

export default defineEventHandler(async (event) => {
  requireInternalRequest(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 503, statusMessage: "Poppy is not configured", data: { code: "poppy_not_configured" } });
  const { company, scopes, account, userAskedAgain, ...scope } = await readValidatedBody(event, poppySignInBodySchema.parse);
  return requestSignIn(deps, scope, { company, scopes, account, userAskedAgain });
});
