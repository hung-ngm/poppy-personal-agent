import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { poppyAccounts, poppyAddedCompanies, poppyConversations, poppySessions, poppySignIns } from "../../db/schema/poppy";
import type { ConversationRow } from "../../db/schema/poppy";
import type {
  PoppyCommitRequest,
  PoppyDiscoverResult,
  PoppyMessageData,
  PoppyMessageRequest,
  PoppyMessageStep,
  PoppyPark,
  PoppyReadRequest,
  PoppySignInErrorCode,
  PoppyStopReason,
} from "../../../shared/types/poppy";
import { signInError } from "../../../shared/utils/poppy-sign-in";
import { accountsFor, scopeList } from "./accounts";
import { chooseAccount } from "./challenges";
import { requestIdFor } from "./ids";
import { followUpStep, readSignInMetadata, signInForChallenge } from "./sign-in";
import { isAllowedDomain, isBlockedDomain } from "./config";
import {
  closeConversation,
  commitRead,
  CONVERSATION_ERRORS,
  ConversationFailure,
  ConversationNeedsAccount,
  ConversationSignedOut,
  ConversationUnknownOutcome,
  readEvents,
  sendMessage,
  startConversation,
} from "./conversations";
import type { ConversationCall, ConversationStep } from "./conversations";
import type { PoppyDeps } from "./deps";
import { discoverCompany, normalizeDomain } from "./discovery";
import type { DiscoveryFailure } from "./discovery";
import { findAddedCompany } from "./added-companies";
import { endSession } from "./sessions";

export const LONGEST_HOLD_S = 25;
export const EMPTY_READ_PAUSE_MS = 15_000;
export const SHORT_HOLD_MS = 5_000;

export const MESSAGE_ERRORS = {
  ...CONVERSATION_ERRORS,
  invalid_input: "The Company domain or the request is not valid.",
  company_not_added: "The User has not added this Company.",
  company_not_proposed: "The User has not proposed or added this Company.",
  company_identity_changed: "The Company's identity changed. The User needs to add it again.",
  company_unavailable: "The Company's Poppy document could not be read.",
} as const;

export type MessageErrorCode = keyof typeof MESSAGE_ERRORS;

type Checked = { call: ConversationCall; conversation: ConversationRow | null; domain: string };

const errorStep = (code: MessageErrorCode): PoppyMessageStep => ({
  result: { status: "error", code, message: MESSAGE_ERRORS[code] },
  next: "stop",
  pauseMs: 0,
});

class MessageError extends Error {
  readonly code: MessageErrorCode;

  constructor(code: MessageErrorCode) {
    super(MESSAGE_ERRORS[code]);
    this.code = code;
  }
}

function gateDomain(deps: PoppyDeps, company: string): string {
  const domain = normalizeDomain(company);
  if (domain === null) throw new MessageError("invalid_input");
  if (isBlockedDomain(domain)) throw new MessageError("company_blocked");
  if (!isAllowedDomain(deps.config, domain)) throw new MessageError("company_not_allowed");
  return domain;
}

function discoveryError(code: DiscoveryFailure): MessageErrorCode {
  if (code === "blocked") return "company_blocked";
  if (code === "not_allowed") return "company_not_allowed";
  return "company_unavailable";
}

async function endLiveSessions(deps: PoppyDeps, userId: string, addedCompanyId: string): Promise<void> {
  const live = await deps.db
    .select({ id: poppySessions.id })
    .from(poppySessions)
    .where(and(eq(poppySessions.userId, userId), eq(poppySessions.addedCompanyId, addedCompanyId)));
  for (const session of live) await endSession(deps, session.id, "identity_changed");
}

async function checkCall(
  deps: PoppyDeps,
  input: PoppyMessageRequest | PoppyReadRequest | PoppyCommitRequest,
): Promise<Checked> {
  const domain = gateDomain(deps, input.company);
  const found = await findAddedCompany(deps, input.userId, domain);
  if (!found) throw new MessageError("company_not_added");

  let company = found.company;
  if (company.expiresAt.getTime() <= deps.now()) {
    const discovered = await discoverCompany(deps, domain, { fresh: true, userId: input.userId });
    if (!discovered.ok) throw new MessageError(discoveryError(discovered.code));
    if (discovered.company.identifier !== company.identifier) {
      await endLiveSessions(deps, input.userId, found.added.id);
      throw new MessageError("company_identity_changed");
    }
    company = discovered.company;
  }
  if (!company.metadata?.conversationEndpoint) throw new MessageError("no_conversation_endpoint");

  const call: ConversationCall = { userId: input.userId, eveSessionId: input.eveSessionId, callId: input.callId, added: found.added, company };
  if (input.conversation === null) return { call, conversation: null, domain };
  const [conversation] = await deps.db
    .select()
    .from(poppyConversations)
    .where(and(
      eq(poppyConversations.id, input.conversation),
      eq(poppyConversations.userId, input.userId),
      eq(poppyConversations.addedCompanyId, found.added.id),
    ))
    .limit(1);
  if (!conversation) throw new MessageError("conversation_not_found");
  return { call, conversation, domain };
}

const readKey = (input: { eveSessionId: string; callId: string }, index: number) => `${input.eveSessionId}:${input.callId}:${index}`;

function holdSeconds(deps: PoppyDeps, deadline: number): number {
  return Math.max(0, Math.min(LONGEST_HOLD_S, Math.floor((deadline - deps.now()) / 1_000)));
}

function stopReason(deps: PoppyDeps, step: ConversationStep, deadline: number, textBudget: number): PoppyStopReason | null {
  const { conversation } = step;
  if (conversation.closed) return "closed";
  if (step.signInRequested) return "sign_in";
  if (conversation.handoff === "pending" || conversation.responder === "human") return "handoff";
  if (step.deferredText) return "text_limit";
  if (!conversation.working) return "reply";
  if (step.companyText.reduce((sum, item) => sum + item.text.length, 0) >= textBudget) return "text_limit";
  if (deps.now() >= deadline) return "time_limit";
  return null;
}

function messageStep(deps: PoppyDeps, checked: Checked, step: ConversationStep, deadline: number, textBudget: number): PoppyMessageStep {
  const reason = stopReason(deps, step, deadline, textBudget);
  const { conversation } = step;
  const data: PoppyMessageData = {
    conversation: conversation.id,
    working: conversation.working,
    handoff: conversation.handoff,
    responder: conversation.responder,
    closed: conversation.closed,
    stoppedBecause: reason ?? "time_limit",
    signInRequested: step.signInRequested,
    directRequested: step.directRequested,
    missedEvents: step.missedEvents,
  };
  const emptyEarlyRead = step.heldMs < SHORT_HOLD_MS && step.newEvents === 0 && conversation.working;
  return {
    result: { status: "ok", company: checked.domain, data, companyText: step.companyText },
    next: reason === null ? "read" : "stop",
    pauseMs: reason === null && emptyEarlyRead ? EMPTY_READ_PAUSE_MS : 0,
  };
}

async function guarded(
  deps: PoppyDeps,
  input: { userId: string; company: string },
  run: () => Promise<PoppyMessageStep>,
): Promise<PoppyMessageStep> {
  try {
    return await run();
  }
  catch (error) {
    if (error instanceof MessageError) return errorStep(error.code);
    if (error instanceof MessageSignInError) return signInStep(error.code, normalizeDomain(input.company) ?? input.company);
    if (error instanceof ConversationUnknownOutcome) return { result: { status: "unknown_outcome", reference: error.reference }, next: "stop", pauseMs: 0 };
    if (error instanceof ConversationFailure) {
      const company = normalizeDomain(input.company);
      if (error.code === "version_unsupported" && company !== null) await discoverCompany(deps, company, { fresh: true, userId: input.userId });
      return errorStep(error.code);
    }
    throw error;
  }
}

const signInStep = (code: PoppySignInErrorCode, domain: string): PoppyMessageStep =>
  ({ result: signInError(code, domain), next: "stop", pauseMs: 0 });

const parkStep = (park: PoppyPark): PoppyMessageStep =>
  ({ result: { status: "needs_user", act: "sign_in", url: park.url }, next: "stop", pauseMs: 0, park });

type Need = { scopes: string[] | null; sentWith: string | null; accepted: ConversationStep | null };

async function grantedScopes(deps: PoppyDeps, call: ConversationCall, accountId: string | null): Promise<string[]> {
  if (accountId === null) return [];
  const [account] = await deps.db.select({ scopes: poppyAccounts.scopes, status: poppyAccounts.status })
    .from(poppyAccounts)
    .where(and(eq(poppyAccounts.id, accountId), eq(poppyAccounts.userId, call.userId), eq(poppyAccounts.addedCompanyId, call.added.id)))
    .limit(1);
  return account?.status === "signed_in" ? scopeList(account.scopes) : [];
}

async function stepWithAccount(
  deps: PoppyDeps,
  checked: Checked,
  accountId: string | null,
  run: (call: ConversationCall) => Promise<ConversationStep>,
): Promise<ConversationStep | Need> {
  try {
    const step = await run({ ...checked.call, accountId });
    if (!step.signInRequested) return step;
    const granted = await grantedScopes(deps, checked.call, accountId);
    if (accountId !== null && step.signInScopes !== null && step.signInScopes.every((scope) => granted.includes(scope))) {
      return { ...step, signInRequested: false, signInScopes: null };
    }
    return { scopes: step.signInScopes, sentWith: accountId, accepted: step };
  }
  catch (error) {
    if (error instanceof ConversationNeedsAccount) return { scopes: error.scopes, sentWith: error.accountId, accepted: null };
    if (error instanceof ConversationSignedOut) throw new MessageSignInError("signed_out");
    throw error;
  }
}

class MessageSignInError extends Error {
  readonly code: PoppySignInErrorCode;

  constructor(code: PoppySignInErrorCode) {
    super(code);
    this.code = code;
  }
}

async function callAccount(deps: PoppyDeps, userId: string, key: string): Promise<string | null> {
  const [row] = await deps.db
    .select({ accountId: poppySignIns.accountId })
    .from(poppySignIns)
    .where(and(
      eq(poppySignIns.userId, userId),
      eq(poppySignIns.status, "completed"),
      sql`${poppySignIns.followUps} @> ${JSON.stringify([{ key }])}::jsonb`,
    ))
    .orderBy(desc(poppySignIns.createdAt))
    .limit(1);
  return row?.accountId ?? null;
}

async function withNeeds(
  deps: PoppyDeps,
  checked: Checked,
  input: { userId: string; account?: string; deadline: number; textBudget: number },
  followUpKey: string,
  start: { accountId: string | null; chosen: boolean },
  run: (call: ConversationCall) => Promise<ConversationStep>,
): Promise<PoppyMessageStep> {
  let { accountId, chosen } = start;
  for (;;) {
    const step = await stepWithAccount(deps, checked, accountId, run);
    if ("conversation" in step) return messageStep(deps, checked, step, input.deadline, input.textBudget);
    if (chosen) return signInStep("scope_not_granted", checked.domain);
    const meta = readSignInMetadata(checked.call.company);
    if ("refused" in meta) {
      return step.accepted === null
        ? errorStep("sign_in_required")
        : messageStep(deps, checked, step.accepted, input.deadline, input.textBudget);
    }
    const choice = chooseAccount(deps, {
      accounts: await accountsFor(deps, input.userId, checked.call.added.id, meta.issuer),
      needed: step.scopes,
      sentWith: step.sentWith,
      requested: input.account ?? null,
    });
    if (choice.kind === "error") return signInStep(choice.code, checked.domain);
    if (choice.kind === "sign_in") {
      const parked = await signInForChallenge(deps, {
        userId: input.userId,
        addedCompanyId: checked.call.added.id,
        domain: checked.domain,
        needed: step.scopes!,
        target: choice.target,
        followUp: { key: followUpKey, tool: "poppy_message" },
      });
      return parked.status === "park" ? parkStep(parked) : { result: parked, next: "stop", pauseMs: 0 };
    }
    accountId = choice.accountId;
    chosen = true;
  }
}

export async function poppyMessage(deps: PoppyDeps, input: PoppyMessageRequest): Promise<PoppyMessageStep> {
  return guarded(deps, input, async () => {
    const checked = await checkCall(deps, input);
    const key = readKey(input, input.readIndex);
    const followUpKey = requestIdFor(deps.requestIdKey, input, "follow_up");
    const followUp = await followUpStep(deps, input.userId, followUpKey);
    if (followUp.kind === "park") return parkStep(followUp.park);
    if (followUp.kind === "settled") return signInStep(followUp.code, checked.domain);
    const start = followUp.kind === "send"
      ? { accountId: followUp.accountId, chosen: true }
      : { accountId: input.account ?? await callAccount(deps, input.userId, followUpKey), chosen: false };
    return withNeeds(deps, checked, input, followUpKey, start, (call) => checked.conversation === null
      ? startConversation(deps, call, input.text, key, input.textBudget)
      : sendMessage(deps, call, checked.conversation, input.text, key, input.textBudget));
  });
}

export async function poppyRead(deps: PoppyDeps, input: PoppyReadRequest): Promise<PoppyMessageStep> {
  return guarded(deps, input, async () => {
    const checked = await checkCall(deps, input);
    const keys = { commit: input.commitIndex === null ? null : readKey(input, input.commitIndex), read: readKey(input, input.readIndex) };
    const followUpKey = requestIdFor(deps.requestIdKey, input, "follow_up");
    const accountId = input.account ?? await callAccount(deps, input.userId, followUpKey);
    let first = true;
    return withNeeds(deps, checked, input, followUpKey, { accountId, chosen: accountId !== null }, (call) => {
      const commit = first ? keys.commit : null;
      first = false;
      return readEvents(deps, call, checked.conversation!, { commit, read: keys.read }, input.textBudget, holdSeconds(deps, input.deadline));
    });
  });
}

export async function poppyCommit(deps: PoppyDeps, input: PoppyCommitRequest): Promise<PoppyMessageStep> {
  return guarded(deps, input, async () => {
    const checked = await checkCall(deps, input);
    const accountId = input.account ?? await callAccount(deps, input.userId, requestIdFor(deps.requestIdKey, input, "follow_up"));
    checked.call.accountId = accountId;
    let conversation = await commitRead(deps, checked.conversation!, input.commitIndex === null ? null : readKey(input, input.commitIndex));
    if (input.close && !conversation.working) conversation = await closeConversation(deps, checked.call, conversation);
    const step: ConversationStep = {
      conversation,
      companyText: [],
      signInRequested: false,
      signInScopes: null,
      directRequested: false,
      missedEvents: false,
      heldMs: 0,
      newEvents: 0,
      deferredText: false,
    };
    const result = messageStep(deps, checked, step, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
    return { ...result, next: "stop", pauseMs: 0 };
  });
}

async function hasOwnStanding(deps: PoppyDeps, userId: string, domain: string): Promise<boolean> {
  if (await findAddedCompany(deps, userId, domain)) return true;
  const [proposed] = await deps.db
    .select({ id: poppyAddedCompanies.id })
    .from(poppyAddedCompanies)
    .where(and(
      eq(poppyAddedCompanies.userId, userId),
      eq(poppyAddedCompanies.requestedDomain, domain),
      inArray(poppyAddedCompanies.status, ["proposed", "added"]),
    ))
    .limit(1);
  return proposed !== undefined;
}

export async function poppyDiscover(deps: PoppyDeps, input: { userId: string; company: string }): Promise<PoppyDiscoverResult> {
  let domain: string;
  try {
    domain = gateDomain(deps, input.company);
  }
  catch (error) {
    if (error instanceof MessageError) return { status: "error", code: error.code, message: error.message };
    throw error;
  }
  if (!await hasOwnStanding(deps, input.userId, domain)) {
    return { status: "error", code: "company_not_proposed", message: MESSAGE_ERRORS.company_not_proposed };
  }
  const discovered = await discoverCompany(deps, domain, { fresh: false, userId: input.userId });
  if (!discovered.ok) {
    return { status: "error", code: discovered.code, message: `Discovery of the Company failed with ${discovered.code}.` };
  }
  const { company } = discovered;
  return {
    status: "ok",
    company: domain,
    name: company.name,
    identifier: company.identifier,
    documentVersion: company.metadata?.documentVersion ?? String(company.document.protocol_version ?? ""),
    conversations: Boolean(company.metadata?.conversationEndpoint),
  };
}

export function timedDeps(deps: PoppyDeps): { deps: PoppyDeps; companyMs(): number } {
  let total = 0;
  return {
    deps: {
      ...deps,
      fetch: async (request) => {
        const started = Date.now();
        try {
          return await deps.fetch(request);
        }
        finally {
          total += Date.now() - started;
        }
      },
    },
    companyMs: () => total,
  };
}
