import { poppyCallbackUrlBodySchema, poppyWaitParamsSchema } from "~~/server/schemas/poppy";
import { requireInternalRequest } from "~~/server/utils/internal-api";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { isPoppyCallbackUrl, storeCallbackUrl } from "~~/server/utils/poppy/waits";

export default defineEventHandler(async (event) => {
  requireInternalRequest(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 503, statusMessage: "Poppy is not configured", data: { code: "poppy_not_configured" } });
  const { act, id } = await getValidatedRouterParams(event, poppyWaitParamsSchema.parse);
  const body = await readValidatedBody(event, poppyCallbackUrlBodySchema.parse);
  if (!isPoppyCallbackUrl(deps.config, body.callbackUrl)) {
    throw createError({ statusCode: 400, statusMessage: "Bad Request", data: { code: "invalid_callback_url" } });
  }
  const prompt = await storeCallbackUrl(deps, { ...body, act, id });
  if (!prompt) throw createError({ statusCode: 404, statusMessage: "Not Found" });
  return prompt;
});
