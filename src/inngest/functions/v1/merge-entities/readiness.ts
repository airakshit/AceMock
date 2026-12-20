/**
 * V1 QUESTION READINESS â€” a single source of truth for the `is_ready` /
 * `not_ready_reason` columns of the questions table.
 *
 * A question row is READY only when every one of its constituent parts is
 * present and complete: question text (or a question figure), four options
 * (for multiple choice), a solution, and an answer (printed key or worked
 * value). Anything missing is listed in the `not_ready_reason` ARRAY column
 * as machine-readable reason codes, e.g.
 * ["incomplete_solution", "missing_answer_key"].
 *
 * The codes are written for the later per-question review stage: each one
 * names the PART that must be fixed, never the OCR symptom.
 *
 * "A solution" is satisfied by a printed ANSWER when the paper prints only a
 * key: exam solution papers routinely print a compact answer strip
 * (`48.(c) 49.(d) 50.(a) ...`) with no working, and those questions are
 * complete â€” the paper simply gives no working for them. Demanding worked
 * prose flagged every such row as incomplete.
 *
 * Reason VALUES are canonical in the questions DB schema
 * (`FAILURE_REASONS` / `failureReasonEnum`); this module splits them into
 * derivation groups and combines them into the persisted
 * `not_ready_reason` array via `buildFailureReasons`.
 */
import type { QuestionFailureReason } from "@/db/schemas/questions/questions";
import type { EntityIssue } from "../ocr-page/super-schema";

/** A multiple-choice question needs all four slots (A-D). */
export const MIN_OPTION_COUNT = 4;

/**
 * Question-text issue codes. The post-merge context pass can only rewrite the
 * STEM, so these are the codes that both trigger it and mark the question
 * incomplete until it answers.
 */
export const QUESTION_TEXT_ISSUES: readonly EntityIssue[] = [
  "missing_question_text",
  "incomplete_question_text",
];

/** True when the entity still has an unresolved question-TEXT problem. */
export function hasQuestionTextIssue(
  issues: Iterable<EntityIssue> | undefined | null,
): boolean {
  if (!issues) return false;
  for (const issue of issues) {
    if (QUESTION_TEXT_ISSUES.includes(issue)) return true;
  }
  return false;
}

/** Solution-body issue codes reported by stage 1. The context pass never
 *  rewrites the solution, so these always keep a question incomplete. */
export const SOLUTION_TEXT_ISSUES: readonly EntityIssue[] = [
  "missing_solution_text",
  "incomplete_solution_text",
];

/** True when the entity still has an unresolved solution-TEXT problem. */
export function hasSolutionTextIssue(
  issues: Iterable<EntityIssue> | undefined | null,
): boolean {
  if (!issues) return false;
  for (const issue of issues) {
    if (SOLUTION_TEXT_ISSUES.includes(issue)) return true;
  }
  return false;
}

export const READINESS_REASONS = [
  /** Question text is missing, or reads as cut off / lacking a premise. */
  "incomplete_question",
  /** A multiple-choice question has fewer than four complete options. */
  "incomplete_option",
  /** No worked solution text (a printed answer key alone is not a solution). */
  "incomplete_solution",
  /** Nothing evidences the correct answer: no printed key, mark or value. */
  "missing_answer_key",
] as const satisfies readonly QuestionFailureReason[];

export type ReadinessReason = (typeof READINESS_REASONS)[number];

export interface ReadinessInput {
  /** Final question text (stems already joined). */
  question: string | null;
  /** Figures reported for the question stem count as question content. */
  questionFigureCount: number;
  /** True when the stem still carries a stage-1 question-text issue. */
  questionTextIncomplete?: boolean;
  /** True when the question is multiple-choice (options printed or a printed answer key). */
  hasOptions: boolean;
  /** Number of option entries printed for this question (a key counts even when its text is null â€” diagram-only options). */
  optionCount: number;
  /**
   * Options that carry content: readable text, or a diagram of their own.
   * Defaults to `optionCount` when the caller has no better count.
   */
  completeOptionCount?: number;
  /** Final solution text. */
  solution: string | null;
  /** The solution body was reported as missing or cut off by stage 1. */
  solutionTextIncomplete?: boolean;
  /** Printed A/B/C/D answer key, when one was actually printed (not defaulted). */
  answerKey: string | null;
  /** Worked/printed answer value (subjective questions), when printed. */
  answerValue: string | null;
}

export interface Readiness {
  isReady: boolean;
  /** Ordered reason codes â€” the persisted `not_ready_reason` array. */
  reasons: ReadinessReason[];
}

export function isMissingText(value: string | null | undefined): boolean {
  return !value || value.trim().length === 0;
}

export function deriveReadiness(input: ReadinessInput): Readiness {
  const reasons: ReadinessReason[] = [];

  const missingStem =
    isMissingText(input.question) && (input.questionFigureCount ?? 0) === 0;
  if (missingStem || input.questionTextIncomplete === true) {
    reasons.push("incomplete_question");
  }

  if (input.hasOptions) {
    // The complete count can never be larger than the printed slots: an option
    // figure may outlive its option entry. Both gaps are the same missing
    // option, so a question emits the code only once.
    const complete = Math.min(
      input.completeOptionCount ?? input.optionCount,
      input.optionCount,
    );
    if (complete < MIN_OPTION_COUNT) {
      reasons.push("incomplete_option");
    }
  }

  // Solution text missing â†’ the solution is incomplete, regardless of whether
  // an answer key was printed. A key-only paper still has no worked solution.
  if (isMissingText(input.solution) || input.solutionTextIncomplete === true) {
    reasons.push("incomplete_solution");
  }

  // A blank key or value is no evidence of an answer, so it does not count.
  const hasAnswer =
    !isMissingText(input.answerKey) || !isMissingText(input.answerValue);
  if (!hasAnswer) {
    reasons.push("missing_answer_key");
  }

  return {
    isReady: reasons.length === 0,
    reasons,
  };
}

// ---------------------------------------------------------------------------
// FIGURE resolution failures â€” a separate axis from readiness. Values are a
// subset of the canonical `FAILURE_REASONS` list owned by the questions DB
// schema (src/db/schemas/questions/questions.ts) â€” sync asserted by tests.
// ---------------------------------------------------------------------------

export const FIGURE_FAILURE_REASONS = [
  /**
   * No figure was found for a requested part: stage 2 read the entity's
   * question/solution/option texts and reported no matching diagram on the
   * page, or failed to deliver bounding boxes for a requested part.
   */
  "figure_unresolved",
] as const satisfies readonly QuestionFailureReason[];

export type FigureFailureReason = (typeof FIGURE_FAILURE_REASONS)[number];

export interface FigureFailureInput {
  /**
   * True when stage 2 found no diagram for a requested figure part
   * (confident negative or missing boxes); false when stage 2 re-judged
   * needsFigure=false; undefined when nothing was requested.
   */
  figureNotFound: boolean | undefined;
}

export function deriveFigureFailureReason(
  input: FigureFailureInput,
): FigureFailureReason | null {
  if (input.figureNotFound === true) return "figure_unresolved";
  return null;
}

/**
 * The single failure-code list persisted into the questions table's
 * `not_ready_reason` array column: every readiness gap plus (at most one)
 * figure-resolution reason. Duplicates are removed, order is stable.
 */
export function buildFailureReasons(
  readinessReasons: readonly ReadinessReason[],
  figureFailureReason: FigureFailureReason | null,
): QuestionFailureReason[] {
  const codes: QuestionFailureReason[] = [
    ...readinessReasons,
    ...(figureFailureReason ? [figureFailureReason] : []),
  ];
  return Array.from(new Set(codes));
}

export interface ReadinessCodes {
  /** Ordered, de-duplicated codes for the `not_ready_reason` array. */
  failureReasons: QuestionFailureReason[];
  /** True exactly when `failureReasons` is empty. */
  isReady: boolean;
}

/**
 * The ONE function every caller uses to build the persisted readiness columns.
 * It derives the readiness codes, adds the optional figure code, removes
 * duplicates, and ties `isReady` to the array. No caller derives `isReady`
 * on its own, so the two columns can never disagree.
 */
export function buildReadiness(
  input: ReadinessInput,
  figureFailureReason: FigureFailureReason | null,
): ReadinessCodes {
  const failureReasons = buildFailureReasons(
    deriveReadiness(input).reasons,
    figureFailureReason,
  );
  return { failureReasons, isReady: failureReasons.length === 0 };
}



