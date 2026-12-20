/**
 * V1 merge-entities types â€” PATH-BASED resolved questions.
 */
import type { QuestionOptionData } from "@/features/questions/types";
import type { QuestionFailureReason } from "@/db/schemas/questions/questions";
import type {
  BoundingBox,
  EntityIssue,
  SuperEntity,
} from "../ocr-page/super-schema";
import type { FilePairing, RefusedPairing } from "../stitch/pairing";

/**
 * How the question-paper â†” solutions-paper pairing decided, kept for
 * diagnostics: which files were joined and on what evidence, and which
 * solutions files were left unpaired because no evidence could separate two
 * candidate papers. Persisted with the merge step.
 */
export interface PairingDiagnostics {
  pairings: FilePairing[];
  refused: RefusedPairing[];
  solutionFileIds: string[];
  questionFileIds: string[];
}

/**
 * A resolved question entity ready for database persistence after merging
 * cross-page splits, parent stems, solutions, answer keys, and passages.
 * Identity and ordering come from the printed PATH chain (see
 * ../ocr-page/path-utils), not a serial number.
 */
export interface ResolvedQuestion {
  fileId: string;
  /** Every page that contributed text for this item, in read order. */
  pageNos: number[];
  /** The verbatim printed label chain, e.g. ["4", "ii"]. */
  path: string[];
  /** Human-readable label, e.g. "4(ii)". */
  label: string;
  /** Canonical join key (also used to key figures and answer rows). */
  pathKey: string;
  /**
   * Domain segment the question's numbering stream belongs to (content-rift
   * scoping, internal â€” not persisted). Same printed path in two segments
   * is two unrelated questions.
   */
  domainId?: number;
  /** Section-scoped record key of the stitching origin (for rewrite jobs & debugging). */
  recordKey?: string;
  question: string;
  options: QuestionOptionData[];
  /** Null when no printed key / cross-checked answer exists â€” never defaulted. */
  correctOption: string | null;
  /** Evidence behind correctOption: printed key, marked option or answer value. */
  correctOptionSource?: "printed" | "marked" | "value";
  marks: number;
  subject?: string;
  /** Bounding boxes of each separate diagram in the question stem. */
  questionFigures?: BoundingBox[];
  /** Bounding boxes of each separate diagram in the solution. */
  solutionFigures?: BoundingBox[];
  /** Per-option diagram bounding boxes. */
  optionFigures?: {
    A?: BoundingBox;
    B?: BoundingBox;
    C?: BoundingBox;
    D?: BoundingBox;
  };
  hint?: string | null;
  solution?: string | null;
  /** Standalone printed answer (subjective / value-based questions). */
  answerValue?: string | null;
  /**
   * True when stage 2 found no diagram for a figure this question requested
   * (stem, solution, or an option) â€” either a confident "no matching
   * diagram" read or missing boxes. Maps to the `figure_unresolved` failure
   * reason; false/absent when every requested figure was resolved or stage
   * 2 re-judged needsFigure=false.
   */
  figureNotFound?: boolean;
  /**
   * Content issues remaining after OCR + figure reconciliation:
   *  - `missing_figure`: a figure is required but was never resolved;
   *  - the stage-1 text codes: the text reads as missing / cut off (the
   *    post-merge context pass re-tries a question-text code and reports
   *    resolved / unresolved).
   */
  issues?: EntityIssue[];
  /**
   * Stage-2 description(s) of this question's own resolved figure(s). Kept
   * so the post-merge context pass can describe a parent/neighbor figure
   * WITHOUT ever re-sending an image.
   */
  figureDescriptions?: string[];
  /**
   * Nearest parent stem's context: used by the post-merge context pass to
   * decide whether this child depends on the parent's figure.
   */
  parentContext?: {
    label: string;
    question: string;
    figureDescriptions: string[];
    /** Boxes of the parent's figure, when stage 2 resolved one. */
    questionFigures?: BoundingBox[];
    /** Figure-map key of the parent, for reusing its crops. */
    pathKey: string;
  };
  /**
   * Figure-map key to inherit crops from when the context pass confirmed this
   * question uses its parent's figure but owns no crop of its own.
   */
  inheritedFigurePathKey?: string;
  /**
   * All failure codes accumulated for this row â€” readiness gaps
   * ("incomplete_question", "incomplete_option", "incomplete_solution",
   * "missing_answer_key") plus at most one figure code
   * ("figure_unresolved"). Persisted into the `not_ready_reason` array
   * column.
   */
  failureReasons?: QuestionFailureReason[];
  diagram_url?: string | null;
  solution_diagram_url?: string | null;
  passageId?: string | null;
  passageContent?: string | null;
  /**
   * True when stitching could not fully resolve this question (ambiguous
   * path, missing parent, suspicious continuation...). Such questions are
   * still usable, but get sent to the LLM resolver before persistence.
   */
  needsReview?: boolean;
  /** Why the question needs review (stable reason codes + details). */
  reviewReasons?: string[];
  /**
   * False when any of the question / options / solution / answer key is
   * absent â€” see `failureReasons`. Ready questions are complete rows.
   */
  isReady: boolean;
}

/**
 * An entity the stitcher could NOT resolve into any question: orphan
 * fragments, unmatched answer rows, unidentified continuations... These are
 * sent to a dedicated LLM resolution call, and whatever it salvages is
 * inserted into the database.
 */
export interface UnresolvedEntity {
  /** Synthetic id (used by the resolver to echo resolution back). */
  id: string;
  fileId: string;
  pageNo: number;
  /** The raw entity as parsed from stage 1. */
  entity: SuperEntity;
  /** Why it could not be resolved (stable reason codes). */
  reasons: string[];
}

export interface StitchResult {
  questions: ResolvedQuestion[];
  /** Entities that require an LLM resolution call. */
  unresolved: UnresolvedEntity[];
  /** Non-fatal diagnostics from stitching (logged, not thrown). */
  warnings: string[];
  /** Paper-pairing decisions (empty when the document has a single file). */
  pairing?: PairingDiagnostics;
  /**
   * fileId â†’ figure scope for files that share one printed paper (a solutions
   * paper and the question paper it annotates). Plain object so it survives
   * the step boundary; absent/identical means every file is its own scope.
   */
  figureScopes?: Record<string, string>;
}

export type { BoundingBox };



