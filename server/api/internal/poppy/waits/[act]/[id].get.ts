import { poppyWaitParamsSchema, poppyWaitQuerySchema } from "~~/server/schemas/poppy";
import { requireInternalRequest } from "~~/server/utils/internal-api";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { waitState } from "~~/server/utils/poppy/waits";

export default defineEventHandler(async (event) => {
  requireInternalRequest(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 503, statusMessage: "Poppy is not configured", data: { code: "poppy_not_configured" } });
  const { act, id } = await getValidatedRouterParams(event, poppyWaitParamsSchema.parse);
  const { userId } = await getValidatedQuery(event, poppyWaitQuerySchema.parse);
  const state = await waitState(deps, act, id, userId);
  if (!state) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  return state;
});
