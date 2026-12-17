import { z } from "zod";
import type { CompanyIdString } from "./approval-header";

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type OperationChallenge = {
  operationId: CompanyIdString;
  revision: CompanyIdString;
  summary: string | null;
  terms: JsonObject;
  expiresAt: Date;
};

export type CompanyDecline = { operationId: string; revision: string; reason: string | null; alternative: unknown };

export const TERMS_LIMIT_BYTES = 64 * 1024;
export const SUMMARY_LIMIT_CHARS = 4_000;

const COMPANY_ID = /^[A-Za-z0-9_-]{1,256}$/;
const RFC_3339 = /^[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt][0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?([Zz]|[+-][0-9]{2}:[0-9]{2})$/;

const companyId = z.string().regex(COMPANY_ID);

const operationSchema = z.object({
  operation_id: companyId,
  revision: companyId,
  summary: z.string().min(1).optional(),
  terms: z.record(z.string(), z.unknown()),
  expires_at: z.string().regex(RFC_3339),
});

const approvalRequiredSchema = z.object({ error: z.literal("approval_required"), operation: operationSchema });

const approvalDeclinedSchema = z.object({
  error: z.literal("approval_declined"),
  operation_id: companyId,
  revision: companyId,
  reason: z.string().min(1).optional(),
  alternative: z.unknown().optional(),
});

function isApprovalRequired(body: unknown): boolean {
  return typeof body === "object" && body !== null && (body as { error?: unknown }).error === "approval_required";
}

export function parseApprovalRequired(status: number, body: unknown): OperationChallenge | "not_a_challenge" | "invalid" {
  if (status !== 403 || !isApprovalRequired(body)) return "not_a_challenge";
  const parsed = approvalRequiredSchema.safeParse(body);
  if (!parsed.success) return "invalid";
  const { operation } = parsed.data;
  const expiresAt = new Date(operation.expires_at);
  if (Number.isNaN(expiresAt.getTime())) return "invalid";
  if (Buffer.byteLength(JSON.stringify(operation.terms)) > TERMS_LIMIT_BYTES) return "invalid";
  if (operation.summary !== undefined && operation.summary.length > SUMMARY_LIMIT_CHARS) return "invalid";
  return {
    operationId: operation.operation_id as CompanyIdString,
    revision: operation.revision as CompanyIdString,
    summary: operation.summary ?? null,
    terms: operation.terms as JsonObject,
    expiresAt,
  };
}

export function parseApprovalDeclined(status: number, body: unknown): CompanyDecline | null {
  if (status !== 403) return null;
  const parsed = approvalDeclinedSchema.safeParse(body);
  if (!parsed.success) return null;
  return {
    operationId: parsed.data.operation_id,
    revision: parsed.data.revision,
    reason: parsed.data.reason ?? null,
    alternative: parsed.data.alternative ?? null,
  };
}
