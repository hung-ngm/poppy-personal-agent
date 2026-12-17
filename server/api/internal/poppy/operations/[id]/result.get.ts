import { poppyOperationParamsSchema, poppyOperationResultQuerySchema } from "~~/server/schemas/poppy";
import { requireInternalRequest } from "~~/server/utils/internal-api";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { operationResult } from "~~/server/utils/poppy/operation-view";

export default defineEventHandler(async (event) => {
  requireInternalRequest(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 503, statusMessage: "Poppy is not configured", data: { code: "poppy_not_configured" } });
  const { id } = await getValidatedRouterParams(event, poppyOperationParamsSchema.parse);
  const { userId } = await getValidatedQuery(event, poppyOperationResultQuerySchema.parse);
  const result = await operationResult(deps, userId, id);
  if (!result) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  return result;
});
