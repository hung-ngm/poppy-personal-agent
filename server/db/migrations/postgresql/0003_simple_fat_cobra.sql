CREATE TABLE "poppy_accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"added_company_id" text NOT NULL,
	"issuer" text NOT NULL,
	"label" text,
	"status" text NOT NULL,
	"signed_out_by" text,
	"scopes" text NOT NULL,
	"refresh_token_ciphertext" text,
	"retired_refresh_tokens_ciphertext" text,
	"access_token_ciphertext" text,
	"access_token_type" text,
	"access_token_obtained_at" timestamp,
	"access_token_expires_at" timestamp,
	"dpop_key_id" text,
	"refresh_generation" integer DEFAULT 0 NOT NULL,
	"signed_in_at" timestamp NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "poppy_sign_ins" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"added_company_id" text NOT NULL,
	"account_id" text,
	"issuer" text NOT NULL,
	"scopes" text NOT NULL,
	"label" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"error_code" text,
	"state_hash" text,
	"pkce_verifier_ciphertext" text,
	"dpop_key_id" text,
	"login_session_id" text,
	"opened_at" timestamp,
	"exchange_started_at" timestamp,
	"follow_ups" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"expires_at" timestamp NOT NULL,
	"settled_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "poppy_sign_ins_state_hash_unique" UNIQUE("state_hash")
);
--> statement-breakpoint
DROP INDEX "poppy_sessions_live_idx";--> statement-breakpoint
ALTER TABLE "poppy_sessions" ADD COLUMN "account_id" text;--> statement-breakpoint
ALTER TABLE "poppy_accounts" ADD CONSTRAINT "poppy_accounts_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_accounts" ADD CONSTRAINT "poppy_accounts_added_company_id_poppy_added_companies_id_fk" FOREIGN KEY ("added_company_id") REFERENCES "public"."poppy_added_companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_accounts" ADD CONSTRAINT "poppy_accounts_dpop_key_id_poppy_keys_id_fk" FOREIGN KEY ("dpop_key_id") REFERENCES "public"."poppy_keys"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_sign_ins" ADD CONSTRAINT "poppy_sign_ins_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_sign_ins" ADD CONSTRAINT "poppy_sign_ins_added_company_id_poppy_added_companies_id_fk" FOREIGN KEY ("added_company_id") REFERENCES "public"."poppy_added_companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_sign_ins" ADD CONSTRAINT "poppy_sign_ins_account_id_poppy_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."poppy_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poppy_sign_ins" ADD CONSTRAINT "poppy_sign_ins_dpop_key_id_poppy_keys_id_fk" FOREIGN KEY ("dpop_key_id") REFERENCES "public"."poppy_keys"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "poppy_accounts_company_idx" ON "poppy_accounts" USING btree ("user_id","added_company_id");--> statement-breakpoint
CREATE INDEX "poppy_sign_ins_target_idx" ON "poppy_sign_ins" USING btree ("user_id","added_company_id","status");--> statement-breakpoint
ALTER TABLE "poppy_sessions" ADD CONSTRAINT "poppy_sessions_account_id_poppy_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."poppy_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "poppy_sessions_live_idx" ON "poppy_sessions" USING btree ("user_id","added_company_id","eve_session_id",coalesce("account_id", '')) WHERE "poppy_sessions"."ended_at" is null;