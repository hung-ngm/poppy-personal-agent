export type CompanyText = { source: "company"; company: string; text: string; truncated: boolean };

export type PoppyAct = "add" | "sign_in" | "approval";

export type PoppyToolResult<T> =
  | { status: "ok"; company: string | null; data: T; companyText: CompanyText[] }
  | { status: "needs_user"; act: PoppyAct; url: string }
  | { status: "unknown_outcome"; reference: string }
  | { status: "error"; code: string; message: string };

export type PoppyWait = { act: PoppyAct; id: string; url: string };

export type PoppyNeedsUser = Extract<PoppyToolResult<never>, { status: "needs_user" }>;

export type PoppyWaitState = { state: "open" | "settled" };

export type PoppyWakePrompt = { displayName: string; instructions: string };

export type PoppyAddData = { domain: string; added: true };

export type PoppyProposeResponse =
  | { kind: "result"; result: PoppyToolResult<PoppyAddData> }
  | { kind: "wait"; wait: PoppyWait };

export type PoppyOffers = { agent: boolean; apis: Array<"openapi" | "mcp">; web: boolean };

export type PoppyAccountSummary = {
  id: string;
  label: string | null;
  status: "signed_in" | "signed_out";
  signedOutBy: "user" | "company" | null;
  scopes: string[];
};

export type PoppySignInErrorCode =
  | "sign_in_unsupported"
  | "sign_in_refused"
  | "sign_in_declined"
  | "sign_in_failed"
  | "sign_in_expired"
  | "signed_out"
  | "account_choice_needed"
  | "scope_not_granted"
  | "scope_unknown"
  | "company_unavailable";

export type PoppySignInStatus = "pending" | "exchanging" | "completed" | "denied" | "expired";

export type PoppySignInPage = {
  id: string;
  domain: string;
  companyName: string | null;
  scopes: string[];
  status: PoppySignInStatus;
  errorCode: string | null;
  existingAccount: boolean;
  accountLabel: string | null;
  expiresAt: string;
};

export type PoppySignInStartAnswer =
  | { authorizationUrl: string }
  | { status: "completed" | "denied" | "expired" | "exchanging" };

export type PoppySignInState = {
  status: "pending" | "completed" | "denied" | "expired";
  errorCode: string | null;
  account: PoppyAccountSummary | null;
  flow: { request: "par" | "plain"; proof: "DPoP" | "Bearer" } | null;
  tokenType: "DPoP" | "Bearer" | null;
};

export type PoppyPark = { status: "park"; act: "sign_in"; signInId: string; url: string };

export type PoppyApprovalPark = { status: "park"; act: "approval"; operationRowId: string; url: string };

export type PoppyInternalAnswer<T, P extends PoppyPark | PoppyApprovalPark = PoppyPark> = PoppyToolResult<T> | P;

export type PoppyCompaniesData = {
  added: Array<{ domain: string; addedAt: string; offers: PoppyOffers | null; accounts: PoppyAccountSummary[] }>;
  waiting: Array<{ act: PoppyAct; domain: string; url: string }>;
  allowed: string[];
};

export type PoppyAddView = {
  id: string;
  status: "proposed" | "added" | "declined";
  domain: string;
  requestedDomain: string;
  name: string | null;
  nonAscii: boolean;
};

export type PoppyAccountRow = PoppyAccountSummary & { name: string; signOutUnconfirmed: boolean };

export type PoppyCompanyRow = {
  id: string;
  domain: string;
  name: string | null;
  status: "added" | "proposed";
  addedAt: string | null;
  url: string;
  accounts: PoppyAccountRow[];
};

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
  operationNote?: string;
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
  account?: string;
};

export type PoppyReadRequest = PoppyCallScope & {
  company: string;
  conversation: string;
  commitIndex: number | null;
  readIndex: number;
  deadline: EpochMilliseconds;
  textBudget: number;
  account?: string;
};

export type PoppyCommitRequest = PoppyCallScope & {
  company: string;
  conversation: string;
  commitIndex: number | null;
  close: boolean;
  account?: string;
};

export type PoppyMessageStep = {
  result: PoppyToolResult<PoppyMessageData>;
  next: "read" | "stop";
  pauseMs: number;
  park?: PoppyPark;
};

export type PoppyDiscoverResult =
  | { status: "ok"; company: string; name: string; identifier: string; documentVersion: string; conversations: boolean }
  | { status: "error"; code: string; message: string };

export type PoppyApiSearchInput = { domain: string; query?: string; operation?: string; api?: number };

export type PoppyApiCallInput = {
  domain: string;
  operation: string;
  api?: number;
  params?: Record<string, string | number | boolean>;
  body?: Record<string, unknown> | unknown[];
  account?: string;
};

export type PoppyApiSearchData = { apis: number; total: number; matched: number; shown: number; detail: boolean };

export type PoppyApiCallData = {
  httpStatus: number;
  contentType: string | null;
  bytes: number;
  truncated: boolean;
  resent: number;
};

export const OPERATION_STATES = [
  "awaiting_approval", "approved", "performed", "declined", "expired", "unknown",
] as const;
export type OperationState = (typeof OPERATION_STATES)[number];
export const FINAL_OPERATION_STATES = ["performed", "declined", "expired"] as const satisfies readonly OperationState[];

export type OperationOutcome =
  | "performed" | "declined_by_user" | "declined_by_company" | "expired" | "replaced" | "unknown";

export type OperationModelView = {
  id: string;
  company: string;
  state: OperationState;
  expiresAt: string;
  approvedAt: string | null;
  approvalUrl: string | null;
  replacedBy: string | null;
  outcome: OperationOutcome | null;
};

export type TermsRow = { path: string; label: string; value: string };
export type MoneyRow = { path: string; label: string; amount: string; currency: string };
export type TermsChange = { path: string; label: string; before: string | null; after: string | null };

export type ApprovalBlock = "expired" | "sign_in_required" | "operations_not_offered";

export type ApprovalPageView = {
  id: string;
  state: OperationState;
  company: { name: string; domain: string };
  account: { label: string } | null;
  summary: string | null;
  termsRows: TermsRow[];
  money: MoneyRow[];
  termsJson: string;
  revision: string;
  expiresAt: string;
  undo: "company_says_reversible" | "not_stated";
  changes: TermsChange[];
  replacedBy: string | null;
  unknownAtCompany: { id: string; summaryFirstLine: string | null }[];
  approval: { approvedAt: string; reference: string } | null;
  outcome: { kind: OperationOutcome; reason: string | null; alternative: string | null } | null;
  canApprove: boolean;
  blockedBecause: ApprovalBlock | null;
  checkAvailable: boolean;
};

export type ApprovalResult = { view: ApprovalPageView; settled: boolean };

export type OperationListItem = {
  id: string;
  company: { name: string; domain: string };
  summaryFirstLine: string | null;
  state: OperationState;
  updatedAt: string;
  account: { label: string } | null;
  checkAvailable: boolean;
};
