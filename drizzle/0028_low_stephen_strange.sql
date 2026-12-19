ALTER TABLE "document_files" ADD COLUMN "attempt_no" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "document_files" ADD COLUMN "storage_key" text;--> statement-breakpoint
ALTER TABLE "document_files" ADD COLUMN "content_sha256" text;--> statement-breakpoint
ALTER TABLE "document_files" ADD COLUMN "failure_code" text;--> statement-breakpoint
ALTER TABLE "upload_sessions" ADD COLUMN "lease_owner" uuid;--> statement-breakpoint
ALTER TABLE "upload_sessions" ADD COLUMN "lease_epoch" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "upload_sessions" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "upload_sessions" ADD COLUMN "idempotency_key" uuid;--> statement-breakpoint
ALTER TABLE "upload_sessions" ADD COLUMN "request_hash" text;--> statement-breakpoint
CREATE INDEX "idx_document_files_session_id" ON "document_files" USING btree ("session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_upload_session_idempotency" ON "upload_sessions" USING btree ("user_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "idx_upload_sessions_recovery_expires_at_active" ON "upload_sessions" USING btree ("recovery_expires_at") WHERE "upload_sessions"."status" = 'active';--> statement-breakpoint
ALTER TABLE "document_files" DROP COLUMN "content_probe";