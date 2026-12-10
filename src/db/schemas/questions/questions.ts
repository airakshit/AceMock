import {
  pgTable,
  text,
  uuid,
  integer,
  boolean,
  jsonb,
  timestamp,
  pgEnum,
  char,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { chapters } from "./chapters";
import { passages } from "./passages";
import { documentFiles } from "../documents";

export const questionDifficutlyEnum = pgEnum("question_difficulty_enum", [
  "easy",
  "medium",
  "hard",
]);

/**
 * Single source of truth for every machine-readable failure reason
 * persisted on the questions table — the `not_ready_reason` column stores an
 * array of these values.
 *
 * Groups (the pipeline codes in
 * src/inngest/functions/v3/merge-entities/readiness.ts — sync asserted
 * by tests):
 * - readiness gaps:    "missing question" | "missing option" |
 *                      "missing solution" | "missing answer key"
 * - figure resolution: "figure_unresolved" (no figure was found for a
 *                      requested part — stage 2 reported no matching
 *                      diagram on the page, or never delivered boxes)
 * - text integrity:    "incomplete_text" (the stem reads as cut off /
 *                      lacking context and the post-merge context pass
 *                      could not reconstruct it)
 */
export const FAILURE_REASONS = [
  "incomplete_question", // When question text is missing/incomplete
  "incomplete_option", // When options are less than 4, is missing
  "incomplete_solution", // When solution incomplete/missing
  "missing_answer_key", // When no answer key or correct option is there
  "figure_unresolved", // When figure is unresolved.
] as const;

export type QuestionFailureReason = (typeof FAILURE_REASONS)[number];

export const failureReasonEnum = pgEnum("failure_reason_enum", FAILURE_REASONS);

export const questions = pgTable(
  "questions",
  {
    id: uuid("id").primaryKey(),

    chapterId: uuid("chapter_id").references(() => chapters.id, {
      onDelete: "set null",
    }),

    passageId: uuid("passage_id").references(() => passages.id, {
      onDelete: "restrict",
    }),
    fileId: uuid("file_id").references(() => documentFiles.id, {
      onDelete: "set null",
    }),

    question: text("question"),
    options: jsonb("options").$type<
      {
        key: string;
        text: string | null;
        diagram: string | null;
      }[]
    >(),

    correctOption: char("correct_option", {
      length: 1,
    }),
    hint: text("hint"),
    solution: text("solution"),
    marks: integer("marks").notNull().default(1),
    difficulty: questionDifficutlyEnum("difficulty")
      .default("medium")
      .notNull(),

    // Comma-separated list of figures associated with the question
    questionDiagrams: text("question_diagrams"),
    solutionDiagram: text("solution_diagram"),

    isReady: boolean("is_ready").notNull().default(false),
    notReadyReason: failureReasonEnum("not_ready_reason").array(),


    createdAt: timestamp("created_at", {
      withTimezone: true,
    })
      .notNull()
      .defaultNow(),

    updatedAt: timestamp("updated_at", {
      withTimezone: true,
    })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check("option_valid", sql`${table.correctOption} IN ('A', 'B', 'C', 'D')`),
  ],
);
