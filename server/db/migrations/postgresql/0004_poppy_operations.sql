CREATE TABLE "poppy_operations" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"added_company_id" text NOT NULL,
	"account_id" text,
	"session_id" text,
	"supersedes_id" text,
	"operation_id" text NOT NULL,
	"revision" text NOT NULL,
	"state" text DEFAULT 'awaiting_approval' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"terms_sealed" text NOT NULL,
	"summary_sealed" text,
	"request_method" text NOT NULL,
	"request_url_sealed" text NOT NULL,
	"request_headers_sealed" text NOT NULL,
	"request_body_sealed" text,
	"request_digest" text NOT NULL,
	"approver" text,
	"approved_at" timestamp with time zone,
	"input_type" text,
	"reference" text,
	"idempotency_key" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"last_event" text,
	"unknown_reason" text,
	"outcome_status" integer,
	"outcome_body_sealed" text,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poppy_operations_state_check" CHECK (state in ('awaiting_approval', 'approved', 'performed', 'declined', 'expired', 'unknown')),
	CONSTRAINT "poppy_operations_approval_check" CHECK (state not in ('approved', 'performed', 'unknown') or (approver is not null and approved_at is not null and reference is not null)),
	CONSTRAINT "poppy_operations_input_type_check" CHECK (input_type is null or approver = 'user')
);
--> statement-breakpoint
ALTER TABLE "poppy_operations" ADD CONSTRAINT "poppy_operations_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_operations" ADD CONSTRAINT "poppy_operations_added_company_id_poppy_added_companies_id_fk" FOREIGN KEY ("added_company_id") REFERENCES "public"."poppy_added_companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "poppy_operations_reference_idx" ON "poppy_operations" USING btree ("reference");--> statement-breakpoint
CREATE UNIQUE INDEX "poppy_operations_live_idx" ON "poppy_operations" USING btree ("user_id","added_company_id","operation_id") WHERE state in ('awaiting_approval', 'approved', 'unknown');--> statement-breakpoint
CREATE INDEX "poppy_operations_user_updated_idx" ON "poppy_operations" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "poppy_operations_digest_idx" ON "poppy_operations" USING btree ("user_id","added_company_id","request_digest");