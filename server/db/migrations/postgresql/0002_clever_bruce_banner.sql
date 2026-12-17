CREATE TABLE "poppy_waits" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"act" text NOT NULL,
	"row_id" text NOT NULL,
	"eve_session_id" text NOT NULL,
	"call_id" text NOT NULL,
	"sealed_callback_url" text NOT NULL,
	"deadline" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "poppy_waits" ADD CONSTRAINT "poppy_waits_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "poppy_waits_call_idx" ON "poppy_waits" USING btree ("act","row_id","eve_session_id","call_id");--> statement-breakpoint
CREATE INDEX "poppy_waits_row_idx" ON "poppy_waits" USING btree ("act","row_id");