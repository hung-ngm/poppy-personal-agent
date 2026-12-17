import type { OperationModelView, PoppyToolResult } from "#shared/types/poppy";
import { poppyOperationsQuerySchema } from "~~/server/schemas/poppy";
import { requireInternalRequest } from "~~/server/utils/internal-api";
import { findAddedCompany } from "~~/server/utils/poppy/added-companies";
import { poppyDeps } from "~~/server/utils/poppy/deps";
import { listOperationsForModel } from "~~/server/utils/poppy/operation-view";

export default defineEventHandler(async (event): Promise<PoppyToolResult<{ operations: OperationModelView[] }>> => {
  requireInternalRequest(event);
  const deps = await poppyDeps();
  if (!deps) throw createError({ statusCode: 503, statusMessage: "Poppy is not configured", data: { code: "poppy_not_configured" } });
  const query = await getValidatedQuery(event, poppyOperationsQuerySchema.parse);
  const found = query.company === undefined ? null : await findAddedCompany(deps, query.userId, query.company);
  if (query.company !== undefined && !found) {
    return { status: "error", code: "company_not_added", message: `The user has not added ${query.company}.` };
  }
  const { operations, companyText } = await listOperationsForModel(deps, query, found?.added.id ?? null);
  return { status: "ok", company: found?.company.domain ?? null, data: { operations }, companyText };
});
