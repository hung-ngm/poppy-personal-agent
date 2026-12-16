ALTER TABLE "poppy_operations" ADD COLUMN "call_key" text;--> statement-breakpoint
CREATE INDEX "poppy_operations_call_idx" ON "poppy_operations" USING btree ("user_id","call_key");