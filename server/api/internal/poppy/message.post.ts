import { z } from "zod";
import { requireInternalRequest } from "~~/server/utils/internal-api";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { poppyMessage, timedDeps } from "~~/server/utils/poppy/message";

const messageBody = z.object({
  userId: z.string().trim().min(1),
  eveSessionId: z.string().trim().min(1).max(200),
  callId: z.string().trim().min(1).max(200),
  company: z.string().trim().min(1).max(253),
  text: z.string().trim().min(1).max(4_000),
  conversation: z.string().regex(/^pcv_[A-Za-z0-9_-]{22}$/).nullable(),
  readIndex: z.number().int().min(0).max(100),
  deadline: z.number().int().positive(),
  textBudget: z.number().int().min(0).max(8_000),
});

export default defineEventHandler(async (event) => {
  requireInternalRequest(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 503, statusMessage: "Poppy is not configured", data: { code: "poppy_not_configured" } });
  const body = await readValidatedBody(event, messageBody.parse);
  const timed = timedDeps(deps);
  const step = await poppyMessage(timed.deps, body);
  setResponseHeader(event, "Server-Timing", `company;dur=${timed.companyMs()}`);
  return step;
});
