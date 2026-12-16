import { poppyOperationParamsSchema } from "~~/server/schemas/poppy";
import { operationHttpError, requireOperationCaller } from "~~/server/utils/poppy/login-session";
import { approveOperation } from "~~/server/utils/poppy/operations";

export default defineEventHandler(async (event) => {
  const { deps, userId } = await requireOperationCaller(event, "act");
  const { id } = await getValidatedRouterParams(event, poppyOperationParamsSchema.parse);
  try {
    return await approveOperation(deps, userId, id);
  }
  catch (error) {
    throw operationHttpError(error);
  }
});
