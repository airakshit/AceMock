/**
 * V3 QUESTION READINESS — a single source of truth for the `is_ready` /
 * `not_ready_reason` columns of the questions table.
 *
 * A question row is READY only when every one of its constituent parts is
 * present: question text (or a question figure), options (for multiple
 * choice), a solution, and an answer (printed key or worked value).
 * Anything missing is listed in the `not_ready_reason` ARRAY column as
 * machine-readable reason codes, e.g.
 * ["missing solution", "missing answer key"].
 *
 * "A solution" is satisfied by a printed ANSWER when the paper prints only a
 * key: exam solution papers routinely print a compact answer strip
 * (`48.(c) 49.(d) 50.(a) ...`) with no working, and those questions are
 * complete — the paper simply gives no working for them. Demanding worked
 * prose flagged every such row as incomplete.
 *
 * Reason VALUES are canonical in the questions DB schema
 * (`FAILURE_REASONS` / `failureReasonEnum`); this module splits them into
 * derivation groups and combines them into the persisted
 * `not_ready_reason` array via `buildFailureReasons`.
 */
import type { QuestionFailureReason } from "@/db/schemas/questions/questions";

export const READINESS_REASONS = [
  "missing question",
  "missing option",
  "missing solution",
  "missing answer key",
] as const satisfies readonly QuestionFailureReason[];

export type ReadinessReason = (typeof READINESS_REASONS)[number];

export interface ReadinessInput {
  /** Final question text (stems already joined). */
  question: string | null;
  /** Figures reported for the question stem count as question content. */
  questionFigureCount: number;
  /** True when the question is multiple-choice (options printed or a printed answer key). */
  hasOptions: boolean;
  /** Number of option entries printed for this question (a key counts even when its text is null — diagram-only options). */
  optionCount: number;
  /** Final solution text. */
  solution: string | null;
  /** Printed A/B/C/D answer key, when one was actually printed (not defaulted). */
  answerKey: string | null;
  /** Worked/printed answer value (subjective questions), when printed. */
  answerValue: string | null;
}

export interface Readiness {
  isReady: boolean;
  /** Ordered reason codes — the persisted `not_ready_reason` array (plus
   *  mutable bookkeeping for later amendments). */
  reasons: ReadinessReason[];
}

function isMissingText(value: string | null | undefined): boolean {
  return !value || value.trim().length === 0;
}

export function deriveReadiness(input: ReadinessInput): Readiness {
  const reasons: ReadinessReason[] = [];

  if (
    isMissingText(input.question) &&
    (input.questionFigureCount ?? 0) === 0
  ) {
    reasons.push("missing question");
  }
  if (input.hasOptions && input.optionCount === 0) {
    reasons.push("missing option");
  }
  const hasAnswer =
    input.answerKey != null ||
    (input.answerValue != null && !isMissingText(input.answerValue));
  // No solution prose AND no answer: the solution really is missing. With an
  // answer present the question is answered — a key-only paper prints no
  // working by design.
  if (isMissingText(input.solution) && !hasAnswer) {
    reasons.push("missing solution");
  }
  if (!hasAnswer) {
    reasons.push("missing answer key");
  }

  return {
    isReady: reasons.length === 0,
    reasons,
  };
}

// ---------------------------------------------------------------------------
// FIGURE resolution failures — a separate axis from readiness. Values are a
// subset of the canonical `FAILURE_REASONS` list owned by the questions DB
// schema (src/db/schemas/questions/questions.ts) — sync asserted by tests.
// ---------------------------------------------------------------------------

export const FIGURE_FAILURE_REASONS = [
  /**
   * No figure was found for a requested part: stage 2 read the entity's
   * question/solution/option texts and reported no matching diagram on the
   * page, or failed to deliver bounding boxes for a requested part. The
   * pipeline's single figure-resolution failure code, driven by the merged
   * entity's `figureNotFound` boolean.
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

// ---------------------------------------------------------------------------
// TEXT integrity failures — the `incomplete_text` issue that survived the
// post-merge context pass. Persisted in the same `not_ready_reason` array, so
// an unresolved rewrite is visible on the question row instead of only in
// logs.
// ---------------------------------------------------------------------------

export const TEXT_FAILURE_REASONS = [
  /**
   * The question text reads as cut off / lacking context and the context
   * pass could not reconstruct it (the model answered `unresolved`, or the
   * pass never produced a verdict).
   */
  "incomplete_text",
] as const satisfies readonly QuestionFailureReason[];

export type TextFailureReason = (typeof TEXT_FAILURE_REASONS)[number];

export function deriveTextFailureReason(
  incompleteText: boolean | undefined,
): TextFailureReason | null {
  return incompleteText === true ? "incomplete_text" : null;
}
 
/**
 * The single failure-code list persisted into the questions table's
 * `not_ready_reason` array column: every readiness gap plus (at most one)
 * figure-resolution reason. This is the ONLY place these are combined.
 */
export function buildFailureReasons(
  readinessReasons: readonly ReadinessReason[],
  figureFailureReason: FigureFailureReason | null,
  textFailureReason: TextFailureReason | null = null,
): QuestionFailureReason[] {
  return [
    ...readinessReasons,
    ...(figureFailureReason ? [figureFailureReason] : []),
    ...(textFailureReason ? [textFailureReason] : []),
  ];
}
