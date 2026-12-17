export type CompanyText = { source: "company"; company: string; text: string; truncated: boolean };

export type PoppyToolResult<T> =
  | { status: "ok"; company: string | null; data: T; companyText: CompanyText[] }
  | { status: "needs_user"; act: "add" | "sign_in" | "approval"; url: string }
  | { status: "unknown_outcome"; reference: string }
  | { status: "error"; code: string; message: string };

export type PoppyStopReason = "reply" | "handoff" | "sign_in" | "closed" | "time_limit" | "text_limit" | "interrupted";

export type PoppyMessageData = {
  conversation: string;
  working: boolean;
  handoff: "none" | "pending";
  responder: "agent" | "human";
  closed: boolean;
  stoppedBecause: PoppyStopReason;
  signInRequested: boolean;
  directRequested: boolean;
  missedEvents: boolean;
};

export type PoppyCallScope = { userId: string; eveSessionId: string; callId: string };

export type EpochMilliseconds = number;

export type PoppyMessageRequest = PoppyCallScope & {
  company: string;
  text: string;
  conversation: string | null;
  readIndex: number;
  deadline: EpochMilliseconds;
  textBudget: number;
};

export type PoppyReadRequest = PoppyCallScope & {
  company: string;
  conversation: string;
  commitIndex: number | null;
  readIndex: number;
  deadline: EpochMilliseconds;
  textBudget: number;
};

export type PoppyCommitRequest = PoppyCallScope & {
  company: string;
  conversation: string;
  commitIndex: number | null;
  close: boolean;
};

export type PoppyMessageStep = {
  result: PoppyToolResult<PoppyMessageData>;
  next: "read" | "stop";
  pauseMs: number;
};

export type PoppyDiscoverResult =
  | { status: "ok"; company: string; name: string; identifier: string; documentVersion: string; conversations: boolean }
  | { status: "error"; code: string; message: string };
