import type { PreprocessDetails } from "./preprocessing";

export const PREPROCESS_PAGE_STEP_NAMES = {
  PREPROCESS_PAGE: "preprocess-page",
} as const;

export type PreprocessPageStepName =
  (typeof PREPROCESS_PAGE_STEP_NAMES)[keyof typeof PREPROCESS_PAGE_STEP_NAMES];

export interface PreprocessPageStepMeta {
  pageNo: number;
  width: number;
  height: number;
  contentType: "image/jpeg";
  storagePath: string;
  pipelineVersion: string;
  preprocessing: PreprocessDetails;
}

export type PreprocessPageStepOutputs = {
  [PREPROCESS_PAGE_STEP_NAMES.PREPROCESS_PAGE]: PreprocessPageStepMeta;
};



