import { z } from "zod";

export const poppyCallScopeSchema = z.object({
  userId: z.string().trim().min(1),
  eveSessionId: z.string().trim().min(1).max(200),
  callId: z.string().trim().min(1).max(200),
});

const actRowId = z.string().regex(/^[a-z]{3}_[A-Za-z0-9_-]{22}$/);
const companyDomain = z.string().trim().min(1).max(253);
const conversationId = z.string().regex(/^pcv_[A-Za-z0-9_-]{22}$/);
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

export const poppyMessageBodySchema = poppyCallScopeSchema.extend({
  company: companyDomain,
  text: z.string().trim().min(1).max(4_000),
  conversation: conversationId.nullable(),
  ...readWindow,
});

export const poppyReadBodySchema = poppyCallScopeSchema.extend({
  company: companyDomain,
  conversation: conversationId,
  ...readCursor,
  ...readWindow,
});

export const poppyCommitBodySchema = poppyCallScopeSchema.extend({
  company: companyDomain,
  conversation: conversationId,
  ...readCursor,
  close: z.boolean(),
});

export const poppyDiscoverBodySchema = z.object({
  userId: poppyCallScopeSchema.shape.userId,
  company: companyDomain,
});
