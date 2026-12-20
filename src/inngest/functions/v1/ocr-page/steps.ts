import type { ExtractedFigure } from "./extract-figures";
import type {
  PartialPageParseResult,
  Stage2BoundingBoxResult,
} from "./partial-schemas";
import type { StructuredPageParseResult } from "./super-schema";

export const OCR_PAGE_STEP_NAMES = {
  OCR_STAGE_1: "ocr-stage-1",
  OCR_STAGE_2: "ocr-stage-2",
  OCR_MERGE: "ocr-merge",
  EXTRACT_FIGURES: "extract-figures",
} as const;

export type OcrPageStepName =
  (typeof OCR_PAGE_STEP_NAMES)[keyof typeof OCR_PAGE_STEP_NAMES];

export interface OcrStage1StepMeta {
  model: string;
  pageNo: number;
}

export interface OcrStage2StepMeta {
  model: string;
  pageNo: number;
  entityCount: number;
}

export interface OcrMergeStepMeta {
  pageNo: number;
}

export interface ExtractFiguresStepMeta {
  pageNo: number;
  fileId: string;
  figuresExtracted?: number;
}

export type OcrPageStepMeta =
  | OcrStage1StepMeta
  | OcrStage2StepMeta
  | OcrMergeStepMeta
  | ExtractFiguresStepMeta;

export interface OcrPageStepOutputs {
  [OCR_PAGE_STEP_NAMES.OCR_STAGE_1]: {
    rawText: string;
    parsed: PartialPageParseResult;
  };
  [OCR_PAGE_STEP_NAMES.OCR_STAGE_2]: {
    rawText: string;
    parsed: Stage2BoundingBoxResult;
  };
  [OCR_PAGE_STEP_NAMES.OCR_MERGE]: {
    mergedData: StructuredPageParseResult;
  };
  [OCR_PAGE_STEP_NAMES.EXTRACT_FIGURES]: {
    extractedFigures: ExtractedFigure[];
  };
}



