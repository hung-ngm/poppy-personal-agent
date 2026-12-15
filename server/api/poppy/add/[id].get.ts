import { poppyRowParamsSchema } from "~~/server/schemas/poppy";
import { getAddView } from "~~/server/utils/poppy/added-companies";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { requireLoginSessionUser } from "~~/server/utils/poppy/login-session";

export default defineEventHandler(async (event) => {
  const userId = await requireLoginSessionUser(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  const { id } = await getValidatedRouterParams(event, poppyRowParamsSchema.parse);
  const view = await getAddView(deps, userId, id);
  if (!view) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  return view;
});
