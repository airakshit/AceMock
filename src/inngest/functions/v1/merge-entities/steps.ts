export const MERGE_ENTITIES_STEP_NAMES = {
  STITCH_PROBE: "stitch-probe",
  MERGE_QUESTIONS: "merge-questions",
  RESOLVER_PASS: "resolver-pass",
  ANSWER_KEY_ADJUDICATION: "answer-key-adjudication",
  CONTEXT_PASS: "context-pass",
  MAP_FIGURES: "map-figures",
} as const;

export type MergeEntitiesStepName =
  (typeof MERGE_ENTITIES_STEP_NAMES)[keyof typeof MERGE_ENTITIES_STEP_NAMES];

export interface StitchProbeStepMeta {
  pageCount: number;
  tier: number;
}

export interface MergeQuestionsStepMeta {
  pageCount: number;
}

export interface ResolverPassStepMeta {
  unresolvedCount: number;
}

export interface AnswerKeyAdjudicationStepMeta {
  /** Ambiguous lettered paths the deterministic rules could not decide. */
  cases: number;
}

export interface ContextPassStepMeta {
  entriesReviewed: number;
  parentFiguresInherited: number;
  textsResolved: number;
  textsUnresolved: number;
}

export interface MapFiguresStepMeta {
  totalFigures: number;
  totalQuestions: number;
}

export type MergeEntitiesStepMeta =
  | StitchProbeStepMeta
  | MergeQuestionsStepMeta
  | ResolverPassStepMeta
  | AnswerKeyAdjudicationStepMeta
  | ContextPassStepMeta
  | MapFiguresStepMeta;



