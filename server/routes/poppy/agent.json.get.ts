import { getRequestOrigin } from "~~/server/utils/h3-node";
import { poppyIdentityResponse } from "~~/server/utils/poppy/identity";

export default defineEventHandler(async (event) => {
  const response = await poppyIdentityResponse("agent", getRequestOrigin(event));
  setResponseStatus(event, response.status);
  setResponseHeaders(event, response.headers);
  return response.body;
});
