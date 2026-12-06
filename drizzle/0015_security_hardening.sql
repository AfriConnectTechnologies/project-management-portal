ALTER TABLE "donor_access_tokens" ADD COLUMN "project_ids" jsonb;--> statement-breakpoint
ALTER TABLE "otp_codes" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "session_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_lower_key" ON "users" USING btree (lower("email"));--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_quotations_one_selected_per_request" ON "vendor_quotations" USING btree ("procurement_request_id") WHERE "vendor_quotations"."is_selected";