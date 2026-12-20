import { OCR_PAGE_STEP_NAMES, type OcrPageStepMeta } from "./ocr-page/steps";
import {
  MERGE_ENTITIES_STEP_NAMES,
  type MergeEntitiesStepMeta,
} from "./merge-entities/steps";
import {
  PREPROCESS_PAGE_STEP_NAMES,
  type PreprocessPageStepMeta,
} from "./preprocess-page/steps";

export * from "./ocr-page";
export * from "./merge-entities";
export * from "./stitch";
export * from "./extract-document";
export * from "./preprocess-page";
export * from "./process-page";
export * from "./version";

export const V1_STEP_NAMES = {
  ...OCR_PAGE_STEP_NAMES,
  ...MERGE_ENTITIES_STEP_NAMES,
  ...PREPROCESS_PAGE_STEP_NAMES,
} as const;

export type V1StepName = (typeof V1_STEP_NAMES)[keyof typeof V1_STEP_NAMES];

export type V1StepMeta =
  | OcrPageStepMeta
  | MergeEntitiesStepMeta
  | PreprocessPageStepMeta;



