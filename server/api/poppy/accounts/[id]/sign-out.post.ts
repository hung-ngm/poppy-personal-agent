import { poppyAccountParamsSchema } from "~~/server/schemas/poppy";
import { signOutAccount } from "~~/server/utils/poppy/accounts";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { requireLoginSessionUser } from "~~/server/utils/poppy/login-session";

export default defineEventHandler(async (event) => {
  const userId = await requireLoginSessionUser(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  const { id } = await getValidatedRouterParams(event, poppyAccountParamsSchema.parse);
  const outcome = await signOutAccount(deps, userId, id);
  if (outcome === null) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  return outcome;
});
