ALTER TABLE "document_files" ALTER COLUMN "storage_key" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "document_files" DROP COLUMN "storage_path";