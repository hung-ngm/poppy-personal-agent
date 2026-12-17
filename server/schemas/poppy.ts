import { z } from "zod";
import { OPERATION_STATES } from "../../shared/types/poppy";

export const poppyCallScopeSchema = z.object({
  userId: z.string().trim().min(1),
  eveSessionId: z.string().trim().min(1).max(200),
  callId: z.string().trim().min(1).max(200),
});

const actRowId = z.string().regex(/^[a-z]{3}_[A-Za-z0-9_-]{22}$/);
const companyDomain = z.string().trim().min(1).max(253);
const conversationId = z.string().regex(/^pcv_[A-Za-z0-9_-]{22}$/);
const accountId = z.string().regex(/^pau_[A-Za-z0-9_-]{22}$/);
const poppyAccountInput = accountId.optional();
const readCursor = { commitIndex: z.number().int().min(0).max(100).nullable() };
const readWindow = {
  readIndex: z.number().int().min(0).max(100),
  deadline: z.number().int().positive(),
  textBudget: z.number().int().min(0).max(8_000),
};

export const poppyProposeBodySchema = poppyCallScopeSchema.extend({ domain: z.string().min(1).max(253) });
export const poppyWaitParamsSchema = z.object({ act: z.enum(["add", "sign_in", "approval"]), id: actRowId });
export const poppyWaitQuerySchema = z.object({ userId: z.string().trim().min(1) });
export const poppyCallbackUrlBodySchema = poppyCallScopeSchema.extend({ callbackUrl: z.url().max(2048) });
export const poppyRowParamsSchema = z.object({ id: z.string().regex(/^pac_[A-Za-z0-9_-]{22}$/) });
export const poppyAccountParamsSchema = z.object({ id: accountId });
export const poppyOperationParamsSchema = z.object({ id: z.string().regex(/^opr_[A-Za-z0-9_-]{22}$/) });
export const poppyOperationsQuerySchema = poppyCallScopeSchema.extend({
  company: companyDomain.optional(),
  state: z.enum(OPERATION_STATES).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export const poppyOperationResultQuerySchema = poppyCallScopeSchema;
export const poppySignInParamsSchema = z.object({ id: z.string().regex(/^psi_[A-Za-z0-9_-]{22}$/) });
export const poppySignInStartBodySchema = z.object({ label: z.string().max(200).nullish() }).nullish();
export const poppySignInBodySchema = poppyCallScopeSchema.extend({
  company: companyDomain,
  scopes: z.array(z.string().trim().min(1).max(200).regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/)).min(1).max(20),
  account: z.union([z.literal("new"), accountId]).optional(),
  userAskedAgain: z.boolean().optional(),
});

export const poppyMessageBodySchema = poppyCallScopeSchema.extend({
  company: companyDomain,
  text: z.string().trim().min(1).max(4_000),
  conversation: conversationId.nullable(),
  ...readWindow,
  account: poppyAccountInput,
});

export const poppyReadBodySchema = poppyCallScopeSchema.extend({
  company: companyDomain,
  conversation: conversationId,
  ...readCursor,
  ...readWindow,
  account: poppyAccountInput,
});

export const poppyCommitBodySchema = poppyCallScopeSchema.extend({
  company: companyDomain,
  conversation: conversationId,
  ...readCursor,
  close: z.boolean(),
  account: poppyAccountInput,
});

export const poppyDiscoverBodySchema = z.object({
  userId: poppyCallScopeSchema.shape.userId,
  company: companyDomain,
});

const apiDomain = z.string().min(1).max(253);
const apiIndex = z.number().int().min(0).max(19).optional();

export const poppyApiSearchBodySchema = poppyCallScopeSchema.extend({
  domain: apiDomain,
  query: z.string().max(200).optional(),
  operation: z.string().max(300).optional(),
  api: apiIndex,
});

export const poppyApiCallBodySchema = poppyCallScopeSchema.extend({
  domain: apiDomain,
  operation: z.string().min(1).max(300),
  api: apiIndex,
  params: z.record(z.string().max(100), z.union([z.string().max(2000), z.number(), z.boolean()])).optional(),
  body: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional(),
  account: poppyAccountInput,
});
