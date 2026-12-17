import { requireOperationCaller } from "~~/server/utils/poppy/login-session";
import { listOperationItems } from "~~/server/utils/poppy/operation-view";

export default defineEventHandler(async (event) => {
  const { deps, userId } = await requireOperationCaller(event, "read");
  return listOperationItems(deps, userId);
});
