export const EXTRACT_QUESTIONS_STEP_NAMES = {
  MERGE_QUESTIONS: "merge-questions",
  RESOLVER_PASS: "resolver-pass",
  MAP_FIGURES: "map-figures",
} as const;

export type ExtractQuestionsStepName =
  (typeof EXTRACT_QUESTIONS_STEP_NAMES)[keyof typeof EXTRACT_QUESTIONS_STEP_NAMES];

export interface MergeQuestionsStepMeta {
  pageCount: number;
}

export interface ResolverPassStepMeta {
  unresolvedCount: number;
}

export interface MapFiguresStepMeta {
  totalFigures: number;
  totalQuestions: number;
}

export type ExtractQuestionsStepMeta =
  | MergeQuestionsStepMeta
  | ResolverPassStepMeta
  | MapFiguresStepMeta;
