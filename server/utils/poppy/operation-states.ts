import type { OperationState } from "../../../shared/types/poppy";
import type { ApprovalHeader } from "./approval-header";
import type { LoginSessionUserId } from "./login-session-brand";

export const OPERATION_EVENTS = {
  user_approved: { from: "awaiting_approval", to: "approved" },
  user_declined: { from: "awaiting_approval", to: "declined" },
  lapsed: { from: "awaiting_approval", to: "expired" },
  superseded: { from: "awaiting_approval", to: "expired" },
  company_performed: { from: "approved", to: "performed" },
  outcome_lost: { from: "approved", to: "unknown" },
  company_declined: { from: "approved", to: "declined" },
  company_replaced: { from: "approved", to: "expired" },
  resend_performed: { from: "unknown", to: "performed" },
  resend_declined: { from: "unknown", to: "declined" },
  lookup_performed: { from: "unknown", to: "performed" },
  lookup_not_performed: { from: "unknown", to: "expired" },
} as const satisfies Record<string, { from: OperationState; to: OperationState }>;

export type OperationEventKind = keyof typeof OPERATION_EVENTS;

export type UnknownReason =
  | "no_response" | "unclear_status" | "attempts_spent" | "window_ended"
  | "named_revision_returned" | "retry_got_new_revision" | "stale_lease";

export type SettledOutcome = { status: number; body: Uint8Array };

export type OperationEvent =
  | { kind: "user_approved"; userId: LoginSessionUserId; approval: ApprovalHeader; idempotencyKey: string }
  | { kind: "user_declined"; userId: LoginSessionUserId }
  | { kind: "lapsed" }
  | { kind: "superseded" }
  | { kind: "company_performed"; outcome: SettledOutcome }
  | { kind: "outcome_lost"; reason: UnknownReason }
  | { kind: "company_declined"; outcome: SettledOutcome }
  | { kind: "company_replaced"; outcome: SettledOutcome }
  | { kind: "resend_performed"; outcome: SettledOutcome }
  | { kind: "resend_declined"; outcome: SettledOutcome }
  | { kind: "lookup_performed" }
  | { kind: "lookup_not_performed" };

export class IllegalTransitionError extends Error {}

export class OperationConflictError extends Error {
  constructor(readonly current: OperationState) {
    super(`operation is ${current}`);
  }
}

export function edgesOf(events: typeof OPERATION_EVENTS = OPERATION_EVENTS): Set<string> {
  return new Set(Object.values(events).map(({ from, to }) => `${from}->${to}`));
}
