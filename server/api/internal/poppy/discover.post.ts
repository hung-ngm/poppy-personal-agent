import { z } from "zod";
import { requireInternalRequest } from "~~/server/utils/internal-api";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { poppyDiscover, timedDeps } from "~~/server/utils/poppy/message";

const discoverBody = z.object({
  userId: z.string().trim().min(1),
  company: z.string().trim().min(1).max(253),
});

export default defineEventHandler(async (event) => {
  requireInternalRequest(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 503, statusMessage: "Poppy is not configured", data: { code: "poppy_not_configured" } });
  const body = await readValidatedBody(event, discoverBody.parse);
  const timed = timedDeps(deps);
  const result = await poppyDiscover(timed.deps, body);
  setResponseHeader(event, "Server-Timing", `company;dur=${timed.companyMs()}`);
  return result;
});
