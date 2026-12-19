CREATE TABLE "extraction_steps" (
	"id" uuid PRIMARY KEY NOT NULL,
	"document_id" uuid NOT NULL,
	"file_id" uuid,
	"page_id" uuid,
	"step_name" text NOT NULL,
	"fn_version" integer DEFAULT 3 NOT NULL,
	"step_input" jsonb,
	"step_output" jsonb,
	"step_meta" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "extraction_steps" ADD CONSTRAINT "extraction_steps_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extraction_steps" ADD CONSTRAINT "extraction_steps_file_id_document_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."document_files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extraction_steps" ADD CONSTRAINT "extraction_steps_page_id_file_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "public"."file_pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "extraction_steps_page_step_idx" ON "extraction_steps" USING btree ("document_id","file_id","page_id","step_name") WHERE "extraction_steps"."page_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "extraction_steps_doc_step_idx" ON "extraction_steps" USING btree ("document_id","step_name") WHERE "extraction_steps"."page_id" IS NULL;--> statement-breakpoint
CREATE INDEX "extraction_steps_document_id_idx" ON "extraction_steps" USING btree ("document_id");--> statement-breakpoint
CREATE INDEX "extraction_steps_page_id_idx" ON "extraction_steps" USING btree ("page_id");