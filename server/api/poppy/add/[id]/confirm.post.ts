import { poppyRowParamsSchema } from "~~/server/schemas/poppy";
import { confirmAdd, getAddView } from "~~/server/utils/poppy/added-companies";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { requireLoginSessionUser } from "~~/server/utils/poppy/login-session";

export default defineEventHandler(async (event) => {
  const userId = await requireLoginSessionUser(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  const { id } = await getValidatedRouterParams(event, poppyRowParamsSchema.parse);
  const outcome = await confirmAdd(deps, userId, id);
  if (outcome === "not_found") throw createError({ statusCode: 404, statusMessage: "Not Found" });
  if (outcome === "not_allowed") {
    throw createError({ statusCode: 409, statusMessage: "This deployment no longer allows this Company", data: { code: "company_not_allowed" } });
  }
  console.info(`poppy.add.confirmed ${id} ${Date.now()}`);
  const view = await getAddView(deps, userId, id);
  return { status: outcome, domain: view?.domain ?? null };
});
