ALTER TABLE "questions" ALTER COLUMN "not_ready_reason" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."failure_reason_enum";--> statement-breakpoint
CREATE TYPE "public"."failure_reason_enum" AS ENUM('missing question', 'missing option', 'missing solution', 'missing answer key', 'figure_unresolved');--> statement-breakpoint
ALTER TABLE "questions" ALTER COLUMN "not_ready_reason" SET DATA TYPE "public"."failure_reason_enum"[] USING "not_ready_reason"::"public"."failure_reason_enum"[];--> statement-breakpoint
ALTER TABLE "questions" DROP COLUMN "figure_resolved";