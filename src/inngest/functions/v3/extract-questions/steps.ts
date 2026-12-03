export const EXTRACT_QUESTIONS_STEP_NAMES = {
  STITCH_PROBE: "stitch-probe",
  MERGE_QUESTIONS: "merge-questions",
  RESOLVER_PASS: "resolver-pass",
  CONTEXT_PASS: "context-pass",
  MAP_FIGURES: "map-figures",
} as const;

export type ExtractQuestionsStepName =
  (typeof EXTRACT_QUESTIONS_STEP_NAMES)[keyof typeof EXTRACT_QUESTIONS_STEP_NAMES];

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

export type ExtractQuestionsStepMeta =
  | StitchProbeStepMeta
  | MergeQuestionsStepMeta
  | ResolverPassStepMeta
  | ContextPassStepMeta
  | MapFiguresStepMeta;
