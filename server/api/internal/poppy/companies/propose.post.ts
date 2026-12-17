import { poppyProposeBodySchema } from "~~/server/schemas/poppy";
import { requireInternalRequest } from "~~/server/utils/internal-api";
import { proposeCompany } from "~~/server/utils/poppy/added-companies";
import { poppyDeps } from "~~/server/utils/poppy/deps";

export default defineEventHandler(async (event) => {
  requireInternalRequest(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 503, statusMessage: "Poppy is not configured", data: { code: "poppy_not_configured" } });
  const { domain, ...scope } = await readValidatedBody(event, poppyProposeBodySchema.parse);
  return proposeCompany(deps, scope, domain);
});
