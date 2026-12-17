import { createHmac, randomBytes } from "node:crypto";

export const PROTOCOL_ID = /^[A-Za-z0-9_-]{1,256}$/;

export type LocalIdPrefix = "pco" | "pac" | "pky" | "pss" | "pcv" | "pwt" | "psi" | "pau" | "opr";

export type RequestIdPurpose = "message" | "close" | "api_call" | "follow_up";

export type CallScope = { eveSessionId: string; callId: string };

const REQUEST_ID_PREFIXES: Record<RequestIdPurpose, string> = { message: "msg", close: "cls", api_call: "api", follow_up: "fup" };
const TOKEN_LENGTH = 22;

export function randomToken(): string {
  return randomBytes(16).toString("base64url");
}

export function newCompanyUserId(): string {
  return `usr_${randomToken()}`;
}

export function newLocalId(prefix: LocalIdPrefix): string {
  return `${prefix}_${randomToken()}`;
}

function callMac(key: Uint8Array, scope: CallScope, label: string): Buffer {
  return createHmac("sha256", key).update(`${scope.eveSessionId}\n${scope.callId}\n${label}`).digest();
}

export function requestIdFor(key: Uint8Array, scope: CallScope, purpose: RequestIdPurpose): string {
  return `${REQUEST_ID_PREFIXES[purpose]}_${callMac(key, scope, purpose).toString("base64url").slice(0, TOKEN_LENGTH)}`;
}

export function idempotencyKeyFor(key: Uint8Array, scope: CallScope): string {
  const bytes = callMac(key, scope, "idempotency").subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
