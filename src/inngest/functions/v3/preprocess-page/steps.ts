import type { PageKind, PageWarning } from "./preprocessing";

export const PREPROCESS_PAGE_STEP_NAMES = {
  PREPROCESS_PAGE: "preprocess-page",
} as const;

export type PreprocessPageStepName =
  (typeof PREPROCESS_PAGE_STEP_NAMES)[keyof typeof PREPROCESS_PAGE_STEP_NAMES];

export interface PreprocessPageStepMeta {
  pageNo: number;
  width: number;
  height: number;
  contentType: "image/png";
  storagePath: string;
  kind: PageKind;
  isColour: boolean;
  blurScore: number | null;
  warnings: PageWarning[];
  pipelineVersion: string;
}

export type PreprocessPageStepOutputs = {
  [PREPROCESS_PAGE_STEP_NAMES.PREPROCESS_PAGE]: PreprocessPageStepMeta;
};
