import { poppyMessageBodySchema } from "~~/server/schemas/poppy";
import { requireInternalRequest } from "~~/server/utils/internal-api";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { poppyMessage, timedDeps } from "~~/server/utils/poppy/message";

export default defineEventHandler(async (event) => {
  requireInternalRequest(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 503, statusMessage: "Poppy is not configured", data: { code: "poppy_not_configured" } });
  const body = await readValidatedBody(event, poppyMessageBodySchema.parse);
  const timed = timedDeps(deps);
  const step = await poppyMessage(timed.deps, body);
  setResponseHeader(event, "Server-Timing", `company;dur=${timed.companyMs()}`);
  return step;
});
