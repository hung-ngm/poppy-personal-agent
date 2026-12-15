import { z } from "zod";
import { requireInternalRequest } from "~~/server/utils/internal-api";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { poppyCommit, timedDeps } from "~~/server/utils/poppy/message";

const commitBody = z.object({
  userId: z.string().trim().min(1),
  eveSessionId: z.string().trim().min(1).max(200),
  callId: z.string().trim().min(1).max(200),
  company: z.string().trim().min(1).max(253),
  conversation: z.string().regex(/^pcv_[A-Za-z0-9_-]{22}$/),
  commitIndex: z.number().int().min(0).max(100).nullable(),
  close: z.boolean(),
});

export default defineEventHandler(async (event) => {
  requireInternalRequest(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 503, statusMessage: "Poppy is not configured", data: { code: "poppy_not_configured" } });
  const body = await readValidatedBody(event, commitBody.parse);
  const timed = timedDeps(deps);
  const step = await poppyCommit(timed.deps, body);
  setResponseHeader(event, "Server-Timing", `company;dur=${timed.companyMs()}`);
  return step;
});
