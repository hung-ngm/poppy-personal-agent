CREATE TABLE "poppy_added_companies" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"requested_domain" text NOT NULL,
	"company_id" text,
	"status" text NOT NULL,
	"company_user_id" text,
	"decided_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "poppy_added_companies_id_only_when_added" CHECK (("poppy_added_companies"."status" = 'added') = ("poppy_added_companies"."company_user_id" is not null)),
	CONSTRAINT "poppy_added_companies_company_when_added" CHECK ("poppy_added_companies"."status" <> 'added' or "poppy_added_companies"."company_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "poppy_companies" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"domain" text NOT NULL,
	"requested_domains" text[] DEFAULT '{}'::text[] NOT NULL,
	"name" text NOT NULL,
	"document" jsonb NOT NULL,
	"metadata" jsonb,
	"fetched_at" timestamp NOT NULL,
	"expires_at" timestamp NOT NULL,
	"retry_after_until" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "poppy_conversations" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"added_company_id" text NOT NULL,
	"start_request_id" text NOT NULL,
	"company_conversation_id" text,
	"endpoint" text NOT NULL,
	"protocol_version" text NOT NULL,
	"poppy_extensions" text DEFAULT '' NOT NULL,
	"cursor" text,
	"handled_event_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sent_request_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_request" jsonb,
	"pending_read" jsonb,
	"working" boolean DEFAULT false NOT NULL,
	"handoff" text DEFAULT 'none' NOT NULL,
	"responder" text DEFAULT 'agent' NOT NULL,
	"closed" boolean DEFAULT false NOT NULL,
	"started_in_eve_session_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "poppy_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"added_company_id" text NOT NULL,
	"company_user_id" text NOT NULL,
	"kind" text NOT NULL,
	"sealed_private_jwk" text NOT NULL,
	"public_jwk" jsonb NOT NULL,
	"thumbprint" text NOT NULL,
	"delegation" text,
	"delegation_iat" timestamp,
	"delegation_exp" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "poppy_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"added_company_id" text NOT NULL,
	"eve_session_id" text NOT NULL,
	"sid" text NOT NULL,
	"poppy_version" text NOT NULL,
	"poppy_extensions" text DEFAULT '' NOT NULL,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"ended_at" timestamp,
	"end_reason" text
);
--> statement-breakpoint
CREATE TABLE "poppy_wire_log" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "poppy_wire_log_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"at" timestamp DEFAULT now() NOT NULL,
	"user_id" text,
	"company" text NOT NULL,
	"session_id" text,
	"step" text NOT NULL,
	"method" text NOT NULL,
	"origin" text NOT NULL,
	"path" text NOT NULL,
	"status" smallint,
	"error_code" text,
	"outcome" text NOT NULL,
	"attempt" smallint NOT NULL,
	"duration_ms" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "poppy_added_companies" ADD CONSTRAINT "poppy_added_companies_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_added_companies" ADD CONSTRAINT "poppy_added_companies_company_id_poppy_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."poppy_companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_conversations" ADD CONSTRAINT "poppy_conversations_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_conversations" ADD CONSTRAINT "poppy_conversations_added_company_id_poppy_added_companies_id_fk" FOREIGN KEY ("added_company_id") REFERENCES "public"."poppy_added_companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_keys" ADD CONSTRAINT "poppy_keys_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_keys" ADD CONSTRAINT "poppy_keys_added_company_id_poppy_added_companies_id_fk" FOREIGN KEY ("added_company_id") REFERENCES "public"."poppy_added_companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_sessions" ADD CONSTRAINT "poppy_sessions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_sessions" ADD CONSTRAINT "poppy_sessions_added_company_id_poppy_added_companies_id_fk" FOREIGN KEY ("added_company_id") REFERENCES "public"."poppy_added_companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_wire_log" ADD CONSTRAINT "poppy_wire_log_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_wire_log" ADD CONSTRAINT "poppy_wire_log_session_id_poppy_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."poppy_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "poppy_added_companies_user_company_idx" ON "poppy_added_companies" USING btree ("user_id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "poppy_added_companies_user_domain_idx" ON "poppy_added_companies" USING btree ("user_id","requested_domain");--> statement-breakpoint
CREATE UNIQUE INDEX "poppy_added_companies_company_user_id_idx" ON "poppy_added_companies" USING btree ("company_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "poppy_companies_identifier_idx" ON "poppy_companies" USING btree ("identifier");--> statement-breakpoint
CREATE INDEX "poppy_companies_domain_idx" ON "poppy_companies" USING btree ("domain");--> statement-breakpoint
CREATE UNIQUE INDEX "poppy_conversations_start_request_idx" ON "poppy_conversations" USING btree ("user_id","start_request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "poppy_conversations_company_id_idx" ON "poppy_conversations" USING btree ("added_company_id","company_conversation_id");--> statement-breakpoint
CREATE INDEX "poppy_conversations_user_updated_idx" ON "poppy_conversations" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "poppy_keys_company_user_delegated_idx" ON "poppy_keys" USING btree ("company_user_id") WHERE "poppy_keys"."kind" = 'delegated';--> statement-breakpoint
CREATE UNIQUE INDEX "poppy_keys_thumbprint_idx" ON "poppy_keys" USING btree ("thumbprint");--> statement-breakpoint
CREATE UNIQUE INDEX "poppy_sessions_sid_idx" ON "poppy_sessions" USING btree ("sid");--> statement-breakpoint
CREATE UNIQUE INDEX "poppy_sessions_live_idx" ON "poppy_sessions" USING btree ("user_id","added_company_id","eve_session_id") WHERE "poppy_sessions"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "poppy_wire_log_user_company_idx" ON "poppy_wire_log" USING btree ("user_id","company");