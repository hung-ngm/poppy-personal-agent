import { poppyOperationParamsSchema } from "~~/server/schemas/poppy";
import { requireOperationCaller } from "~~/server/utils/poppy/login-session";
import { readOperationForUser, sweepOperations } from "~~/server/utils/poppy/operations";
import { buildApprovalPageView } from "~~/server/utils/poppy/operation-view";

export default defineEventHandler(async (event) => {
  const { deps, userId } = await requireOperationCaller(event, "read");
  const { id } = await getValidatedRouterParams(event, poppyOperationParamsSchema.parse);
  await sweepOperations(deps, userId);
  const row = await readOperationForUser(deps, userId, id);
  if (!row) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  return buildApprovalPageView(deps, row);
});
