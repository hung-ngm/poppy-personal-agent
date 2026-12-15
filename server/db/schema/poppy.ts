import { sql } from "drizzle-orm";
import {
  bigint, boolean, check, index, integer, jsonb, pgTable, smallint, text, timestamp, uniqueIndex,
} from "drizzle-orm/pg-core";
import { user } from "./auth";
import type { EcPublicJwk } from "../../utils/poppy/root-key";
import type { SignInFollowUp } from "../../utils/poppy/sign-in";

export type CompanyMetadata = {
  documentUrl: string;
  documentVersion: string;
  issuer: string | null;
  conversationEndpoint: string | null;
  sessionDestinations: string[];
  extensions: string[];
  protectedResourceMetadata: Record<string, unknown> | null;
  issuerMetadata: Record<string, unknown> | null;
};

export type LastRequest = {
  id: string;
  kind: "message" | "close";
  state: "sending" | "accepted" | "unknown";
  at: string;
};

export type PendingRead = { key: string; cursor: string | null; eventIds: string[] };

export const poppyCompanies = pgTable("poppy_companies", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  domain: text("domain").notNull(),
  requestedDomains: text("requested_domains").array().notNull().default(sql`'{}'::text[]`),
  name: text("name").notNull(),
  document: jsonb("document").$type<Record<string, unknown>>().notNull(),
  metadata: jsonb("metadata").$type<CompanyMetadata>(),
  fetchedAt: timestamp("fetched_at").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  retryAfterUntil: timestamp("retry_after_until"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().$onUpdate(() => new Date()).notNull(),
}, (t) => [
  uniqueIndex("poppy_companies_identifier_idx").on(t.identifier),
  index("poppy_companies_domain_idx").on(t.domain),
]);

export const poppyAddedCompanies = pgTable("poppy_added_companies", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  requestedDomain: text("requested_domain").notNull(),
  companyId: text("company_id").references(() => poppyCompanies.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["proposed", "added", "declined"] }).notNull(),
  companyUserId: text("company_user_id"),
  decidedAt: timestamp("decided_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().$onUpdate(() => new Date()).notNull(),
}, (t) => [
  uniqueIndex("poppy_added_companies_user_company_idx").on(t.userId, t.companyId),
  uniqueIndex("poppy_added_companies_user_domain_idx").on(t.userId, t.requestedDomain),
  uniqueIndex("poppy_added_companies_company_user_id_idx").on(t.companyUserId),
  check("poppy_added_companies_id_only_when_added",
    sql`(${t.status} = 'added') = (${t.companyUserId} is not null)`),
  check("poppy_added_companies_company_when_added",
    sql`${t.status} <> 'added' or ${t.companyId} is not null`),
]);

export const poppyKeys = pgTable("poppy_keys", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  addedCompanyId: text("added_company_id").notNull()
    .references(() => poppyAddedCompanies.id, { onDelete: "cascade" }),
  companyUserId: text("company_user_id").notNull(),
  kind: text("kind", { enum: ["delegated", "dpop"] }).notNull(),
  sealedPrivateJwk: text("sealed_private_jwk").notNull(),
  publicJwk: jsonb("public_jwk").$type<EcPublicJwk>().notNull(),
  thumbprint: text("thumbprint").notNull(),
  delegation: text("delegation"),
  delegationIat: timestamp("delegation_iat"),
  delegationExp: timestamp("delegation_exp"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  uniqueIndex("poppy_keys_company_user_delegated_idx").on(t.companyUserId)
    .where(sql`${t.kind} = 'delegated'`),
  uniqueIndex("poppy_keys_thumbprint_idx").on(t.thumbprint),
]);

export const poppySessions = pgTable("poppy_sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  addedCompanyId: text("added_company_id").notNull()
    .references(() => poppyAddedCompanies.id, { onDelete: "cascade" }),
  eveSessionId: text("eve_session_id").notNull(),
  accountId: text("account_id").references(() => poppyAccounts.id, { onDelete: "cascade" }),
  sid: text("sid").notNull(),
  poppyVersion: text("poppy_version").notNull(),
  poppyExtensions: text("poppy_extensions").notNull().default(""),
  startedAt: timestamp("started_at").defaultNow().notNull(),
  endedAt: timestamp("ended_at"),
  endReason: text("end_reason", { enum: ["session_ended", "version_unsupported", "identity_changed", "extensions_changed"] }),
}, (t) => [
  uniqueIndex("poppy_sessions_sid_idx").on(t.sid),
  uniqueIndex("poppy_sessions_live_idx")
    .on(t.userId, t.addedCompanyId, t.eveSessionId, sql`coalesce(${t.accountId}, '')`)
    .where(sql`${t.endedAt} is null`),
]);

export const poppyConversations = pgTable("poppy_conversations", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  addedCompanyId: text("added_company_id").notNull()
    .references(() => poppyAddedCompanies.id, { onDelete: "cascade" }),
  startRequestId: text("start_request_id").notNull(),
  companyConversationId: text("company_conversation_id"),
  endpoint: text("endpoint").notNull(),
  protocolVersion: text("protocol_version").notNull(),
  poppyExtensions: text("poppy_extensions").notNull().default(""),
  cursor: text("cursor"),
  handledEventIds: jsonb("handled_event_ids").$type<string[]>().notNull().default([]),
  sentRequestIds: jsonb("sent_request_ids").$type<string[]>().notNull().default([]),
  lastRequest: jsonb("last_request").$type<LastRequest>(),
  pendingRead: jsonb("pending_read").$type<PendingRead>(),
  working: boolean("working").notNull().default(false),
  handoff: text("handoff", { enum: ["none", "pending"] }).notNull().default("none"),
  responder: text("responder", { enum: ["agent", "human"] }).notNull().default("agent"),
  closed: boolean("closed").notNull().default(false),
  startedInEveSessionId: text("started_in_eve_session_id").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().$onUpdate(() => new Date()).notNull(),
}, (t) => [
  uniqueIndex("poppy_conversations_start_request_idx").on(t.userId, t.startRequestId),
  uniqueIndex("poppy_conversations_company_id_idx").on(t.addedCompanyId, t.companyConversationId),
  index("poppy_conversations_user_updated_idx").on(t.userId, t.updatedAt),
]);

export const poppyWireLog = pgTable("poppy_wire_log", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  at: timestamp("at").defaultNow().notNull(),
  userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
  company: text("company").notNull(),
  sessionId: text("session_id").references(() => poppySessions.id, { onDelete: "set null" }),
  step: text("step").notNull(),
  method: text("method").notNull(),
  origin: text("origin").notNull(),
  path: text("path").notNull(),
  status: smallint("status"),
  errorCode: text("error_code"),
  outcome: text("outcome", { enum: ["answered", "refused", "never_sent", "maybe_sent"] }).notNull(),
  attempt: smallint("attempt").notNull(),
  durationMs: integer("duration_ms").notNull(),
}, (t) => [
  index("poppy_wire_log_user_company_idx").on(t.userId, t.company),
]);

export const poppyWaits = pgTable("poppy_waits", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  act: text("act", { enum: ["add", "sign_in", "approval"] }).notNull(),
  rowId: text("row_id").notNull(),
  eveSessionId: text("eve_session_id").notNull(),
  callId: text("call_id").notNull(),
  sealedCallbackUrl: text("sealed_callback_url").notNull(),
  deadline: timestamp("deadline").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  uniqueIndex("poppy_waits_call_idx").on(t.act, t.rowId, t.eveSessionId, t.callId),
  index("poppy_waits_row_idx").on(t.act, t.rowId),
]);

export const poppyAccounts = pgTable("poppy_accounts", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  addedCompanyId: text("added_company_id").notNull()
    .references(() => poppyAddedCompanies.id, { onDelete: "cascade" }),
  issuer: text("issuer").notNull(),
  label: text("label"),
  status: text("status", { enum: ["signed_in", "signed_out"] }).notNull(),
  signedOutBy: text("signed_out_by", { enum: ["user", "company"] }),
  scopes: text("scopes").notNull(),
  refreshTokenCiphertext: text("refresh_token_ciphertext"),
  retiredRefreshTokensCiphertext: text("retired_refresh_tokens_ciphertext"),
  accessTokenCiphertext: text("access_token_ciphertext"),
  accessTokenType: text("access_token_type", { enum: ["Bearer", "DPoP"] }),
  accessTokenObtainedAt: timestamp("access_token_obtained_at"),
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  dpopKeyId: text("dpop_key_id").references(() => poppyKeys.id, { onDelete: "set null" }),
  refreshGeneration: integer("refresh_generation").notNull().default(0),
  signedInAt: timestamp("signed_in_at").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  index("poppy_accounts_company_idx").on(t.userId, t.addedCompanyId),
]);

export const poppySignIns = pgTable("poppy_sign_ins", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  addedCompanyId: text("added_company_id").notNull()
    .references(() => poppyAddedCompanies.id, { onDelete: "cascade" }),
  accountId: text("account_id").references(() => poppyAccounts.id, { onDelete: "cascade" }),
  issuer: text("issuer").notNull(),
  scopes: text("scopes").notNull(),
  label: text("label"),
  status: text("status", { enum: ["pending", "completed", "denied", "expired"] }).notNull().default("pending"),
  errorCode: text("error_code"),
  stateHash: text("state_hash").unique(),
  pkceVerifierCiphertext: text("pkce_verifier_ciphertext"),
  dpopKeyId: text("dpop_key_id").references(() => poppyKeys.id, { onDelete: "set null" }),
  loginSessionId: text("login_session_id"),
  openedAt: timestamp("opened_at"),
  exchangeStartedAt: timestamp("exchange_started_at"),
  followUps: jsonb("follow_ups").$type<SignInFollowUp[]>().notNull().default([]),
  expiresAt: timestamp("expires_at").notNull(),
  settledAt: timestamp("settled_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("poppy_sign_ins_target_idx").on(t.userId, t.addedCompanyId, t.status),
]);

export type CompanyRow = typeof poppyCompanies.$inferSelect;
export type AddedCompanyRow = typeof poppyAddedCompanies.$inferSelect;
export type SessionRow = typeof poppySessions.$inferSelect;
export type ConversationRow = typeof poppyConversations.$inferSelect;
export type WaitRow = typeof poppyWaits.$inferSelect;
export type AccountRow = typeof poppyAccounts.$inferSelect;
export type SignInRow = typeof poppySignIns.$inferSelect;
