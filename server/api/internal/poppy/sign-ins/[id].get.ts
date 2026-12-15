import { poppySignInParamsSchema, poppyWaitQuerySchema } from "~~/server/schemas/poppy";
import { requireInternalRequest } from "~~/server/utils/internal-api";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { readSignInState } from "~~/server/utils/poppy/sign-in";

export default defineEventHandler(async (event) => {
  requireInternalRequest(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 503, statusMessage: "Poppy is not configured", data: { code: "poppy_not_configured" } });
  const { id } = await getValidatedRouterParams(event, poppySignInParamsSchema.parse);
  const { userId } = await getValidatedQuery(event, poppyWaitQuerySchema.parse);
  const state = await readSignInState(deps, userId, id);
  if (!state) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  return state;
});
