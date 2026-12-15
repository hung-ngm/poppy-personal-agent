import { poppyRowParamsSchema } from "~~/server/schemas/poppy";
import { declineAdd } from "~~/server/utils/poppy/added-companies";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { requireLoginSessionUser } from "~~/server/utils/poppy/login-session";

export default defineEventHandler(async (event) => {
  const userId = await requireLoginSessionUser(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  const { id } = await getValidatedRouterParams(event, poppyRowParamsSchema.parse);
  const outcome = await declineAdd(deps, userId, id);
  if (outcome === "not_found") throw createError({ statusCode: 404, statusMessage: "Not Found" });
  if (outcome === "already_added") {
    throw createError({ statusCode: 409, statusMessage: "This Company is already added", data: { code: "already_added" } });
  }
  return { status: outcome };
});
