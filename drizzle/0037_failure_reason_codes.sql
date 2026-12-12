-- Replace the old symptom-based failure codes with the five part-based codes
-- the review stage reads: incomplete_question | incomplete_option |
-- incomplete_solution | missing_answer_key | figure_unresolved.
-- Existing rows are mapped to the closest new code before the old enum is
-- dropped (Postgres cannot remove enum values in place).

ALTER TABLE "questions" ALTER COLUMN "not_ready_reason" DROP DEFAULT;
ALTER TABLE "questions" ALTER COLUMN "not_ready_reason" TYPE text[] USING "not_ready_reason"::text[];

UPDATE "questions"
SET "not_ready_reason" = (
  SELECT array_agg(DISTINCT mapped ORDER BY mapped)
  FROM (
    SELECT CASE value
      WHEN 'missing question' THEN 'incomplete_question'
      WHEN 'missing option' THEN 'incomplete_option'
      WHEN 'missing solution' THEN 'incomplete_solution'
      WHEN 'missing answer key' THEN 'missing_answer_key'
      WHEN 'incomplete_text' THEN 'incomplete_question'
      WHEN 'figure_unresolved' THEN 'figure_unresolved'
      WHEN 'figure_not_found' THEN 'figure_unresolved'
      WHEN 'figure_do_not_match' THEN 'figure_unresolved'
    END AS mapped
    FROM unnest("not_ready_reason") AS value
  ) mapped_rows
  WHERE mapped IS NOT NULL
)
WHERE "not_ready_reason" IS NOT NULL
  AND cardinality("not_ready_reason") > 0;

DROP TYPE "public"."failure_reason_enum";
CREATE TYPE "public"."failure_reason_enum" AS ENUM('incomplete_question', 'incomplete_option', 'incomplete_solution', 'missing_answer_key', 'figure_unresolved');

ALTER TABLE "questions" ALTER COLUMN "not_ready_reason" TYPE "public"."failure_reason_enum"[] USING "not_ready_reason"::"public"."failure_reason_enum"[];
