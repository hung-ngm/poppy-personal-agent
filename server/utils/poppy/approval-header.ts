import { randomBytes } from "node:crypto";

export type CompanyIdString = string & { readonly __brand: "CompanyIdString" };
export type ApprovalReference = string & { readonly __brand: "ApprovalReference" };

export type ApprovalHeader = {
  operationId: CompanyIdString;
  revision: CompanyIdString;
  approver: "user";
  approvedAt: number;
  inputType: "tap";
  reference: ApprovalReference;
};

const COMPANY_ID = /^[A-Za-z0-9_-]{1,256}$/;
const PRINTABLE_ASCII = /^[\x20-\x7E]*$/;
const LARGEST_INTEGER = 999_999_999_999_999;
const REFERENCE_PREFIX = "apr_";

export function toCompanyIdString(value: string): CompanyIdString | null {
  return COMPANY_ID.test(value) ? value as CompanyIdString : null;
}

export function newApprovalReference(): ApprovalReference {
  return `${REFERENCE_PREFIX}${randomBytes(16).toString("base64url")}` as ApprovalReference;
}

function sfString(value: string): string {
  if (!PRINTABLE_ASCII.test(value)) throw new RangeError("an RFC 9651 String holds printable ASCII only");
  return `"${value.replace(/[\\"]/g, (character) => `\\${character}`)}"`;
}

function sfInteger(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0 || value > LARGEST_INTEGER) throw new RangeError("approved_at must be a whole number of seconds");
  return String(value);
}

function companyId(value: string, name: string): string {
  if (!COMPANY_ID.test(value)) throw new RangeError(`${name} must use 1 to 256 URL-safe base64 characters`);
  return sfString(value);
}

export function serializeApprovalHeader(approval: ApprovalHeader): string {
  return [
    `operation_id=${companyId(approval.operationId, "operation_id")}`,
    `revision=${companyId(approval.revision, "revision")}`,
    `approver=${sfString(approval.approver)}`,
    `approved_at=${sfInteger(approval.approvedAt)}`,
    `input_type=${sfString(approval.inputType)}`,
    `reference=${sfString(approval.reference)}`,
  ].join(", ");
}
