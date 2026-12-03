import { OCR_PAGE_STEP_NAMES, type OcrPageStepMeta } from "./ocr-page/steps";
import {
  EXTRACT_QUESTIONS_STEP_NAMES,
  type ExtractQuestionsStepMeta,
} from "./extract-questions/steps";
import {
  PROCESS_DOCUMENT_STEP_NAMES,
  type ProcessDocumentStepMeta,
} from "./process-document/steps";

export * from "./ocr-page";
export * from "./extract-questions";
export * from "./process-document";
export * from "./stitch";

export const V3_STEP_NAMES = {
  ...OCR_PAGE_STEP_NAMES,
  ...EXTRACT_QUESTIONS_STEP_NAMES,
  ...PROCESS_DOCUMENT_STEP_NAMES,
} as const;

export type V3StepName = (typeof V3_STEP_NAMES)[keyof typeof V3_STEP_NAMES];

export type V3StepMeta =
  | OcrPageStepMeta
  | ExtractQuestionsStepMeta
  | ProcessDocumentStepMeta;
