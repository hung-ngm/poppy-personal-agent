import { poppyApiSearchBodySchema } from "~~/server/schemas/poppy";
import { requireInternalRequest } from "~~/server/utils/internal-api";
import { API_BODY_LIMIT, searchApi } from "~~/server/utils/poppy/api-call";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { timedDeps } from "~~/server/utils/poppy/message";

export default defineEventHandler(async (event) => {
  requireInternalRequest(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 503, statusMessage: "Poppy is not configured", data: { code: "poppy_not_configured" } });
  const declared = Number(getRequestHeader(event, "content-length") ?? 0);
  const raw = declared > API_BODY_LIMIT ? undefined : await readRawBody(event, false);
  if (raw === undefined || raw.byteLength > API_BODY_LIMIT) throw createError({ statusCode: 413, statusMessage: "Payload Too Large" });
  const { userId, eveSessionId, callId, ...input } = await readValidatedBody(event, poppyApiSearchBodySchema.parse);
  const timed = timedDeps(deps);
  const result = await searchApi(timed.deps, { userId, eveSessionId, callId }, input);
  setResponseHeader(event, "Server-Timing", `company;dur=${timed.companyMs()}`);
  return result;
});
