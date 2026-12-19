DROP INDEX "uq_upload_session_idempotency";--> statement-breakpoint
ALTER TABLE "document_files" DROP COLUMN "attempt_no";--> statement-breakpoint
ALTER TABLE "upload_sessions" DROP COLUMN "idempotency_key";--> statement-breakpoint
ALTER TABLE "upload_sessions" DROP COLUMN "request_hash";