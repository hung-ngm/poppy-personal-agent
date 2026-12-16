import { poppyOperationParamsSchema } from "~~/server/schemas/poppy";
import { requireOperationCaller } from "~~/server/utils/poppy/login-session";
import { resolveUnknown } from "~~/server/utils/poppy/operation-lookups";
import { readOperationForUser } from "~~/server/utils/poppy/operations";
import { buildApprovalPageView } from "~~/server/utils/poppy/operation-view";

export default defineEventHandler(async (event) => {
  const { deps, userId } = await requireOperationCaller(event, "act");
  const { id } = await getValidatedRouterParams(event, poppyOperationParamsSchema.parse);
  const row = await readOperationForUser(deps, userId, id);
  if (!row) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  const resolved = await resolveUnknown(deps, row.id);
  return { view: await buildApprovalPageView(deps, resolved), settled: resolved.state !== "unknown" };
});
