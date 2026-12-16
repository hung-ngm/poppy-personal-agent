import { and, eq, isNull, sql } from "drizzle-orm";
import { poppyConversations } from "../../db/schema/poppy";
import type { AddedCompanyRow, CompanyRow, ConversationRow, LastRequest } from "../../db/schema/poppy";
import type { CompanyText, PoppyCallScope } from "../../../shared/types/poppy";
import { budgetCompanyText, COMPANY_TEXT_LIMIT, messageText, toCompanyText } from "./company-text";
import type { CompanyMessage } from "./company-text";
import type { PoppyDeps } from "./deps";
import { challengeScope, parseChallenges } from "./challenges";
import { ACCOUNT_NOT_THE_CALLERS, companyErrorCode, companyRequest } from "./engine";
import type { CompanyAnswer, CompanyUrl, SessionTarget, WireStep } from "./engine";
import { parseJsonStrict } from "./fetch";
import { newLocalId, PROTOCOL_ID, requestIdFor } from "./ids";
import { disclosureCompanyText, linksCompanyText, readMessageExtensions } from "./message-extensions";
import type { CompanyLabel } from "./message-extensions";
import { ensureSession } from "./sessions";
import { declaredExtensionsFor, implementedFor, OPERATIONS_EXTENSION, serializeExtensionsHeader, SUPPORTED_EXTENSIONS } from "./versions";
import type { DeclaredExtension } from "./versions";

export type ConversationCall = PoppyCallScope & { added: AddedCompanyRow; company: CompanyRow; accountId?: string | null };

export type ConversationStep = {
  conversation: ConversationRow;
  companyText: CompanyText[];
  signInRequested: boolean;
  signInScopes: string[] | null;
  directRequested: boolean;
  missedEvents: boolean;
  heldMs: number;
  newEvents: number;
  deferredText: boolean;
  operationAsked: boolean;
};

export const CONVERSATION_OPERATION_NOTE = "The Company asked for the User's Approval inside the conversation. "
  + "This deployment approves only API requests, so nothing was approved and nothing was performed.";

export const POST_WAIT_S = 20;
export const MAX_PAGES = 10;
export const HANDLED_EVENTS_KEPT = 200;
export const SENT_REQUESTS_KEPT = 50;
export const STALE_SENDING_MS = 60_000;

export const CONVERSATION_ERRORS = {
  conversation_busy: "An earlier message in this conversation has no answer yet. Read the conversation before sending another.",
  conversation_not_found: "The Company does not know this conversation.",
  conversation_not_started: "The Company has not confirmed that this conversation started. Start a new conversation.",
  conversation_closed: "The conversation is closed. Start a new conversation.",
  version_mismatch: "The Company does not continue this conversation in the current protocol version. Start a new conversation.",
  request_id_conflict: "The Company already holds a different request with this id.",
  direct_conversation_open: "The User is talking with the Company directly in this conversation.",
  company_rejected: "The Company rejected the request.",
  sign_in_required: "The Company asks the User to sign in first.",
  company_unreachable: "The Company could not be reached.",
  company_not_allowed: "The Company is not on this deployment's Company allowlist.",
  company_blocked: "This deployment never contacts that Company.",
  request_refused: "The request was refused before it was sent.",
  account_unknown: "That account is not one of the User's accounts at this Company. poppy_companies lists them.",
  no_compatible_version: "The Company does not support a protocol version this deployment speaks.",
  no_conversation_endpoint: "The Company does not offer conversations.",
  invalid_session: "The Company rejected this deployment's Session. The Operator needs to check the identity.",
  session_ended: "The Company ended the Session twice in a row.",
  version_unsupported: "The Company no longer supports the protocol version in use.",
  rate_limited: "The Company asked to wait before the next request.",
  too_large: "The Company's answer was too large.",
  extensions_changed: "The Company's Poppy extensions changed since this conversation started, so nothing was sent. Start a new conversation.",
} as const;

export type ConversationErrorCode = keyof typeof CONVERSATION_ERRORS;

export class ConversationFailure extends Error {
  readonly code: ConversationErrorCode;

  constructor(code: ConversationErrorCode) {
    super(CONVERSATION_ERRORS[code]);
    this.name = "ConversationFailure";
    this.code = code;
  }
}

export class ConversationNeedsAccount extends Error {
  readonly scopes: string[] | null;
  readonly accountId: string | null;

  constructor(scopes: string[] | null, accountId: string | null) {
    super("The Company asks for the User's account before it accepts this request.");
    this.name = "ConversationNeedsAccount";
    this.scopes = scopes;
    this.accountId = accountId;
  }
}

export class ConversationSignedOut extends Error {
  constructor() {
    super("The account this conversation uses is signed out.");
    this.name = "ConversationSignedOut";
  }
}

export class ConversationUnknownOutcome extends Error {
  readonly reference: string;

  constructor(reference: string) {
    super("The Company may or may not have received the request.");
    this.name = "ConversationUnknownOutcome";
    this.reference = reference;
  }
}

type JsonObject = Record<string, unknown>;

type ReadPage = {
  events: unknown[];
  cursor: string | null;
  hasMore: boolean;
  working: boolean;
  handoff: "none" | "pending";
  responder: "agent" | "human";
  closed: boolean;
  conversationId: string | null;
};

type Pages = { pages: ReadPage[]; startCursor: string | null; missed: boolean };

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const protocolId = (value: unknown): string | null =>
  typeof value === "string" && PROTOCOL_ID.test(value) ? value : null;

const newest = (ids: readonly string[], added: readonly string[], kept: number) =>
  [...ids.filter((id) => !added.includes(id)), ...added].slice(-kept);

function parseBody(body: string): JsonObject | null {
  try {
    const parsed = parseJsonStrict(body);
    return isObject(parsed) ? parsed : null;
  }
  catch {
    return null;
  }
}

function parsePage(body: string): ReadPage | null {
  const parsed = parseBody(body);
  if (!parsed || !Array.isArray(parsed.events)) return null;
  return {
    events: parsed.events,
    cursor: protocolId(parsed.cursor),
    hasMore: parsed.has_more === true,
    working: parsed.working === true,
    handoff: parsed.handoff === undefined || parsed.handoff === "none" ? "none" : "pending",
    responder: parsed.responder === undefined || parsed.responder === "agent" ? "agent" : "human",
    closed: parsed.closed === true,
    conversationId: protocolId(parsed.conversation_id),
  };
}

function isError(answer: CompanyAnswer, status: number, code: string): boolean {
  return answer.type === "answered" && answer.status === status && companyErrorCode(answer.body) === code;
}

export function failureFor(answer: CompanyAnswer): ConversationFailure | ConversationNeedsAccount | ConversationSignedOut {
  switch (answer.type) {
    case "answered": {
      const code = companyErrorCode(answer.body);
      if (answer.status >= 500) return new ConversationFailure("company_unreachable");
      if (answer.status === 404 && code === "conversation_not_found") return new ConversationFailure("conversation_not_found");
      if (answer.status === 409 && code !== null && code !== "unrecognized" && code in CONVERSATION_ERRORS) {
        return new ConversationFailure(code as ConversationErrorCode);
      }
      if (answer.status === 401 || (answer.status === 403 && code === "insufficient_scope")) return new ConversationFailure("sign_in_required");
      return new ConversationFailure("company_rejected");
    }
    case "redirect":
      return new ConversationFailure("company_rejected");
    case "refused":
      if (answer.reason === "not_allowed") return new ConversationFailure("company_not_allowed");
      if (answer.reason === "blocked") return new ConversationFailure("company_blocked");
      if (answer.reason === ACCOUNT_NOT_THE_CALLERS) return new ConversationFailure("account_unknown");
      return new ConversationFailure("request_refused");
    case "never_sent":
    case "maybe_sent":
      return new ConversationFailure("company_unreachable");
    case "stopped":
      return new ConversationFailure(answer.code);
    case "challenge":
      return new ConversationNeedsAccount(answer.scopes, answer.accountId);
    case "signed_out":
      return new ConversationSignedOut();
  }
}

function targetFor(call: ConversationCall): SessionTarget {
  if (call.added.companyUserId === null) throw new TypeError("a conversation needs an Added Company");
  return {
    scope: { userId: call.userId, addedCompanyId: call.added.id, eveSessionId: call.eveSessionId, accountId: null },
    company: call.company,
    companyUserId: call.added.companyUserId,
  };
}

function conversationUrl(conversation: ConversationRow, path: string | undefined, query: Record<string, string>): CompanyUrl {
  if (path === undefined) return { base: conversation.endpoint, query };
  return { base: conversation.endpoint, path, params: { conversation: conversation.companyConversationId ?? "" }, query };
}

function readQuery(cursor: string | null, waitSeconds: number): Record<string, string> {
  return { ...(cursor === null ? {} : { cursor }), wait: String(Math.max(0, Math.floor(waitSeconds))) };
}

function request(
  deps: PoppyDeps,
  call: ConversationCall,
  conversation: ConversationRow,
  input: { step: WireStep; url: CompanyUrl; body?: string; holdSeconds?: number },
) {
  return companyRequest(deps, {
    step: input.step,
    method: input.body === undefined ? "GET" : "POST",
    url: input.url,
    headers: input.body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
    body: input.body,
    holdSeconds: input.holdSeconds,
    resend: "safe",
    company: call.added.requestedDomain,
    userId: call.userId,
    target: targetFor(call),
    extensions: conversation.poppyExtensions,
    ...(call.accountId ? { auth: { kind: "account" as const, accountId: call.accountId } } : {}),
  });
}

async function updateConversation(deps: PoppyDeps, id: string, values: Partial<typeof poppyConversations.$inferInsert>): Promise<ConversationRow> {
  const [row] = await deps.db.update(poppyConversations).set(values).where(eq(poppyConversations.id, id)).returning();
  if (!row) throw new Error("the conversation row is gone");
  return row;
}

async function swapLastRequest(deps: PoppyDeps, row: ConversationRow, next: LastRequest | null): Promise<ConversationRow | undefined> {
  const guard = row.lastRequest === null
    ? isNull(poppyConversations.lastRequest)
    : sql`${poppyConversations.lastRequest} = ${JSON.stringify(row.lastRequest)}::jsonb`;
  const [updated] = await deps.db
    .update(poppyConversations)
    .set({ lastRequest: next })
    .where(and(eq(poppyConversations.id, row.id), guard))
    .returning();
  return updated;
}

async function settleLastRequest(deps: PoppyDeps, row: ConversationRow, requestId: string, next: LastRequest | null): Promise<ConversationRow> {
  const [updated] = await deps.db
    .update(poppyConversations)
    .set({ lastRequest: next })
    .where(and(eq(poppyConversations.id, row.id), sql`${poppyConversations.lastRequest}->>'id' = ${requestId}`))
    .returning();
  return updated ?? row;
}

async function readPages(
  deps: PoppyDeps,
  call: ConversationCall,
  conversation: ConversationRow,
  holdSeconds: number,
  first?: { page: ReadPage; startCursor: string | null; missed: boolean },
): Promise<Pages & { heldMs: number }> {
  let startCursor = first?.startCursor ?? conversation.cursor;
  let missed = first?.missed ?? false;
  const pages: ReadPage[] = first ? [first.page] : [];
  let heldMs = 0;
  while (pages.length < MAX_PAGES && (pages.length === 0 || pages.at(-1)!.hasMore)) {
    const cursor = pages.at(-1)?.cursor ?? startCursor;
    const started = deps.now();
    const answer = await request(deps, call, conversation, {
      step: "conversation_events",
      url: conversationUrl(conversation, "/{conversation}/events", readQuery(cursor, pages.length === 0 ? holdSeconds : 0)),
      holdSeconds: pages.length === 0 ? holdSeconds : 0,
    });
    if (pages.length === 0) heldMs = deps.now() - started;
    if (cursor !== null && !missed && isError(answer, 410, "cursor_expired")) {
      startCursor = null;
      missed = true;
      pages.length = 0;
      continue;
    }
    if (answer.type !== "answered" || answer.status !== 200) throw failureFor(answer);
    const page = parsePage(answer.body);
    if (!page) throw new ConversationFailure("company_rejected");
    pages.push(page);
  }
  return { pages, startCursor, missed, heldMs };
}

type EventEntry = {
  id: string;
  known: boolean;
  disclosures: CompanyText[];
  texts: CompanyText[];
  signIn: boolean;
  signInScopes: string[] | null;
  direct: boolean;
  operation: boolean;
};

const textLength = (items: readonly CompanyText[]) => items.reduce((sum, item) => sum + item.text.length, 0);

export function declaredInSession(poppyExtensions: string): DeclaredExtension[] {
  const members = poppyExtensions.split(", ");
  return SUPPORTED_EXTENSIONS.filter((entry) => members.includes(serializeExtensionsHeader([entry])));
}

function declaresOperations(company: CompanyRow): boolean {
  return declaredExtensionsFor(company.document.extensions).some(({ name }) => name === OPERATIONS_EXTENSION.name);
}

function carriesOperation(message: JsonObject): boolean {
  const extensions = message.extensions;
  return isObject(extensions) && isObject(extensions.operations) && isObject(extensions.operations.operation);
}

function entriesFor(deps: PoppyDeps, call: ConversationCall, conversation: ConversationRow, pages: readonly ReadPage[]): EventEntry[] {
  const known = new Set(conversation.handledEventIds);
  const sent = new Set(conversation.sentRequestIds);
  const company = call.added.requestedDomain;
  const label: CompanyLabel = { name: call.company.name, domain: company };
  const declared = declaredInSession(conversation.poppyExtensions);
  const operations = declaresOperations(call.company);
  const entries: EventEntry[] = [];
  for (const event of pages.flatMap((page) => page.events)) {
    if (!isObject(event)) continue;
    const id = protocolId(event.id);
    if (id === null) continue;
    const entry: EventEntry = {
      id, known: known.has(id), disclosures: [], texts: [], signIn: false, signInScopes: null, direct: false, operation: false,
    };
    known.add(id);
    entries.push(entry);
    if (entry.known) continue;
    if (event.type === "message" && isObject(event.message) && !sent.has(String(event.message.id))) {
      const extensions = readMessageExtensions(event.message, declared, company, deps.config.loopbackEntry);
      const links = linksCompanyText(label, extensions.links);
      entry.disclosures = disclosureCompanyText(label, extensions.disclosures);
      entry.texts = [toCompanyText(company, messageText(event.message as CompanyMessage)), ...(links === null ? [] : [links])];
      entry.operation = operations && carriesOperation(event.message);
    }
    if (event.type === "authorization") {
      entry.signIn = true;
      entry.signInScopes = typeof event.scope === "string" ? event.scope.split(" ").filter((scope) => scope !== "") : null;
    }
    if (event.type === "user_requested") {
      entry.direct = true;
      const reason = typeof event.reason === "string" ? event.reason : "";
      entry.texts = [toCompanyText(company, `Company request to talk with the User directly: ${reason}`)];
    }
  }
  return entries;
}

function cutToFairShares(items: readonly CompanyText[], limit: number): CompanyText[] {
  const shortestFirst = [...items.keys()].sort((a, b) => items[a]!.text.length - items[b]!.text.length);
  const cut = [...items];
  let left = Math.max(0, limit);
  for (const [rank, index] of shortestFirst.entries()) {
    const item = items[index]!;
    const share = Math.floor(left / (items.length - rank));
    if (item.text.length > share) cut[index] = { ...item, text: item.text.slice(0, share), truncated: true };
    left -= cut[index]!.text.length;
  }
  return cut;
}

function budgetEntries(entries: readonly EventEntry[], textBudget: number): { kept: Map<EventEntry, CompanyText[]>; deferred: Set<EventEntry> } {
  const kept = new Map<EventEntry, CompanyText[]>();
  const withText = entries.filter((entry) => entry.disclosures.length + entry.texts.length > 0);
  const deferFrom = (index: number) => ({ kept, deferred: new Set(withText.slice(index)) });
  let left = Math.max(0, textBudget);
  for (const [index, entry] of withText.entries()) {
    const disclosureLength = textLength(entry.disclosures);
    const needed = disclosureLength + textLength(entry.texts);
    if (needed <= left) {
      kept.set(entry, [...entry.disclosures, ...entry.texts]);
      left -= needed;
      continue;
    }
    const wholeBudget = textBudget >= COMPANY_TEXT_LIMIT;
    if (index > 0 || left === 0 || (disclosureLength >= left && !wholeBudget)) return deferFrom(index);
    const items = disclosureLength < left
      ? [...entry.disclosures, ...budgetCompanyText(entry.texts, left - disclosureLength).filter((item) => item !== null)]
      : cutToFairShares([...entry.disclosures, ...entry.texts], left);
    kept.set(entry, items);
    left -= textLength(items);
  }
  return { kept, deferred: new Set() };
}

async function handleRead(
  deps: PoppyDeps,
  call: ConversationCall,
  conversation: ConversationRow,
  read: Pages & { heldMs: number },
  readKey: string,
  textBudget: number,
  answerNeed: string[] | null = null,
): Promise<ConversationStep> {
  const entries = entriesFor(deps, call, conversation, read.pages);
  const { kept, deferred } = budgetEntries(entries, textBudget);
  const deferredIndex = entries.findIndex((entry) => deferred.has(entry));
  const handled = entries.filter((entry) => !entry.known && !deferred.has(entry));

  const last = read.pages.at(-1)!;
  const cursor = deferredIndex === -1
    ? last.cursor ?? entries.at(-1)?.id ?? read.startCursor
    : entries[deferredIndex - 1]?.id ?? read.startCursor;

  const row = await updateConversation(deps, conversation.id, {
    pendingRead: { key: readKey, cursor, eventIds: [...new Set(handled.map((entry) => entry.id))] },
    working: last.working,
    handoff: last.handoff,
    responder: last.responder,
    closed: last.closed,
  });
  return {
    conversation: row,
    companyText: handled.flatMap((entry) => kept.get(entry) ?? []),
    signInRequested: answerNeed !== null || handled.some((entry) => entry.signIn),
    signInScopes: neededScopes(answerNeed, handled),
    directRequested: handled.some((entry) => entry.direct),
    missedEvents: read.missed,
    heldMs: read.heldMs,
    newEvents: handled.length,
    deferredText: deferredIndex !== -1,
    operationAsked: handled.some((entry) => entry.operation),
  };
}

function neededScopes(answerNeed: string[] | null, handled: readonly EventEntry[]): string[] | null {
  const scopes = [...(answerNeed ?? []), ...handled.flatMap((entry) => entry.signInScopes ?? [])];
  return scopes.length === 0 ? null : [...new Set(scopes)];
}

export async function commitRead(deps: PoppyDeps, conversation: ConversationRow, key: string | null): Promise<ConversationRow> {
  const pending = conversation.pendingRead;
  if (key === null || pending?.key !== key) return conversation;
  const [row] = await deps.db
    .update(poppyConversations)
    .set({
      cursor: pending.cursor,
      handledEventIds: newest(conversation.handledEventIds, pending.eventIds, HANDLED_EVENTS_KEPT),
      pendingRead: null,
    })
    .where(and(eq(poppyConversations.id, conversation.id), sql`${poppyConversations.pendingRead}->>'key' = ${key}`))
    .returning();
  if (row) return row;
  const [fresh] = await deps.db.select().from(poppyConversations).where(eq(poppyConversations.id, conversation.id)).limit(1);
  return fresh ?? conversation;
}

export async function readEvents(
  deps: PoppyDeps,
  call: ConversationCall,
  conversation: ConversationRow,
  keys: { commit: string | null; read: string },
  textBudget: number,
  holdSeconds: number,
): Promise<ConversationStep> {
  const row = await commitRead(deps, conversation, keys.commit);
  if (row.companyConversationId === null) throw new ConversationFailure("conversation_not_started");
  const read = await readPages(deps, call, row, holdSeconds);
  return handleRead(deps, call, row, read, keys.read, textBudget);
}

function messageBody(requestId: string, text: string, cursor: string | null): string {
  return JSON.stringify({
    id: requestId,
    message: { author: { type: "agent" }, text, ...(cursor === null ? {} : { as_of_cursor: cursor }) },
  });
}

export async function sendMessage(
  deps: PoppyDeps,
  call: ConversationCall,
  conversation: ConversationRow,
  text: string,
  readKey: string,
  textBudget: number = COMPANY_TEXT_LIMIT,
): Promise<ConversationStep> {
  const requestId = requestIdFor(deps.requestIdKey, call, "message");
  const starting = conversation.startRequestId === requestId;
  if (!starting && conversation.companyConversationId === null) throw new ConversationFailure("conversation_not_started");

  const previous = conversation.lastRequest;
  if (previous?.id === requestId && previous.state === "accepted") {
    return readEvents(deps, call, conversation, { commit: null, read: readKey }, textBudget, POST_WAIT_S);
  }
  if (previous?.id !== requestId && previous?.state === "sending" && deps.now() - Date.parse(previous.at) < STALE_SENDING_MS) {
    throw new ConversationFailure("conversation_busy");
  }
  const sending = await swapLastRequest(deps, conversation, {
    id: requestId,
    kind: "message",
    state: "sending",
    at: new Date(deps.now()).toISOString(),
  });
  if (!sending) throw new ConversationFailure("conversation_busy");

  const body = messageBody(requestId, text, sending.cursor);
  const post = (cursor: string | null) => request(deps, call, sending, {
    step: starting ? "conversation_start" : "conversation_message",
    url: conversationUrl(sending, starting ? undefined : "/{conversation}/messages", readQuery(cursor, POST_WAIT_S)),
    body,
    holdSeconds: POST_WAIT_S,
  });

  const started = deps.now();
  let answer = await post(sending.cursor);
  let missed = false;
  if (sending.cursor !== null && isError(answer, 410, "cursor_expired")) {
    missed = true;
    answer = await post(null);
  }
  const heldMs = deps.now() - started;

  if (answer.type === "maybe_sent") {
    await settleLastRequest(deps, sending, requestId, { id: requestId, kind: "message", state: "unknown", at: new Date(deps.now()).toISOString() });
    throw new ConversationUnknownOutcome(sending.id);
  }
  if (answer.type !== "answered" || (answer.status !== 201 && answer.status !== 202)) {
    const cleared = await settleLastRequest(deps, sending, requestId, null);
    if (isError(answer, 409, "conversation_closed")) await updateConversation(deps, cleared.id, { closed: true, working: false });
    throw failureFor(answer);
  }

  const page = parsePage(answer.body);
  const challenges = parseChallenges(answer.headers.get("www-authenticate"));
  const answerNeed = challenges.length === 0 ? null : challengeScope(challenges) ?? [];
  const companyConversationId = sending.companyConversationId ?? protocolId(parseBody(answer.body)?.conversation_id);
  if (companyConversationId === null) {
    await settleLastRequest(deps, sending, requestId, null);
    throw new ConversationFailure("company_rejected");
  }
  const accepted = await updateConversation(deps, sending.id, {
    companyConversationId,
    lastRequest: { id: requestId, kind: "message", state: "accepted", at: new Date(deps.now()).toISOString() },
    sentRequestIds: newest(sending.sentRequestIds, [requestId], SENT_REQUESTS_KEPT),
  });
  const startCursor = missed ? null : sending.cursor;
  const read = page
    ? await readPages(deps, call, accepted, 0, { page, startCursor, missed })
    : await readPages(deps, call, accepted, 0);
  return handleRead(deps, call, accepted, { ...read, heldMs: page ? heldMs : read.heldMs }, readKey, textBudget, answerNeed);
}

export async function startConversation(
  deps: PoppyDeps,
  call: ConversationCall,
  text: string,
  readKey: string,
  textBudget: number = COMPANY_TEXT_LIMIT,
): Promise<ConversationStep> {
  const endpoint = call.company.metadata?.conversationEndpoint ?? null;
  if (endpoint === null) throw new ConversationFailure("no_conversation_endpoint");
  const version = implementedFor(call.company.metadata?.documentVersion ?? "");
  if (version === undefined) throw new ConversationFailure("no_compatible_version");
  const session = await ensureSession(deps, targetFor(call).scope, version);
  const startRequestId = requestIdFor(deps.requestIdKey, call, "message");

  await deps.db
    .insert(poppyConversations)
    .values({
      id: newLocalId("pcv"),
      userId: call.userId,
      addedCompanyId: call.added.id,
      startRequestId,
      endpoint,
      protocolVersion: session.poppyVersion,
      poppyExtensions: session.poppyExtensions,
      startedInEveSessionId: call.eveSessionId,
    })
    .onConflictDoNothing({ target: [poppyConversations.userId, poppyConversations.startRequestId] });
  const [row] = await deps.db
    .select()
    .from(poppyConversations)
    .where(and(eq(poppyConversations.userId, call.userId), eq(poppyConversations.startRequestId, startRequestId)))
    .limit(1);
  if (!row) throw new Error("the conversation row is missing right after its insert");
  return sendMessage(deps, call, row, text, readKey, textBudget);
}

export async function closeConversation(deps: PoppyDeps, call: ConversationCall, conversation: ConversationRow): Promise<ConversationRow> {
  if (conversation.closed || conversation.working || conversation.companyConversationId === null) return conversation;
  const requestId = requestIdFor(deps.requestIdKey, call, "close");
  const answer = await request(deps, call, conversation, {
    step: "conversation_close",
    url: conversationUrl(conversation, "/{conversation}/close", {}),
    body: JSON.stringify({ id: requestId }),
  });
  const at = new Date(deps.now()).toISOString();
  if (answer.type === "maybe_sent") {
    return updateConversation(deps, conversation.id, { lastRequest: { id: requestId, kind: "close", state: "unknown", at } });
  }
  if (answer.type === "answered" && answer.status >= 200 && answer.status < 300) {
    return updateConversation(deps, conversation.id, { closed: true, lastRequest: { id: requestId, kind: "close", state: "accepted", at } });
  }
  if (isError(answer, 409, "conversation_closed")) return updateConversation(deps, conversation.id, { closed: true });
  throw failureFor(answer);
}
