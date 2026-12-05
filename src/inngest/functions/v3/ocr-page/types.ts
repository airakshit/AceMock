import {
  BoundingBox,
  EMPTY_PAGE_BOUNDARY,
  StructuredPageParseResult,
} from "./super-schema";
import type { ExtractedFigure } from "./extract-figures";

export type { ExtractedFigure } from "./extract-figures";
export { EMPTY_PAGE_BOUNDARY };

/**
 * An explicit, edge-only reading of the page's shape, emitted by the same
 * stage-1 OCR call as the transcription (`edgeCheck` in ./partial-schemas);
 * `null` when the model omitted it. Hints CORROBORATE the OCR boundary — they
 * never override it.
 */
export interface PageHints {
  /** Page TOP continues content from the previous page. */
  topContinuesPrevious: boolean;
  /** Page BOTTOM stops mid-content. */
  bottomIsCut: boolean;
  confidence: "low" | "medium" | "high";
}

/**
 * Loosely-typed page boundary carried at the OcrPageResult top level. The
 * authoritative, fully-typed boundary lives in `parsedData` (super-schema
 * after the stage-1/stage-2 merge) — this loose shape exists so a
 * best-effort parse still carries the boundary downstream.
 */
export interface LoosePageBoundary {
  top: {
    cutoff: boolean;
    firstLabelPath: string[] | null;
  };
  bottom: {
    lastLabelPath: string[] | null;
    lastPieceCutOff: boolean;
  };
}

/**
 * The result of one page's OCR execution.
 * Entity identity is the PATH (see ./path-utils); the page-boundary states
 * live at the top level too, so downstream stitching survives even
 * best-effort parses.
 */
export interface OcrPageResult {
  /** 1-based page number */
  pageNo: number;

  /** DB primary key of the file_pages row */
  pageId: string;

  /** DB primary key of the parent document_files row */
  fileId: string;

  /** The raw OCR transcribed text */
  rawText: string | null;

  /** OCR execution status */
  status: "completed" | "failed";

  /** Whether the OCR output successfully conformed to the v3 schema */
  survivedValidation: boolean;

  /** Whether the page is relevant */
  isRelevant: boolean;

  /** The page's top and bottom edge shape (see ./super-schema). */
  boundary: LoosePageBoundary;

  /** Independent image-only boundary reading; null when unavailable. */
  hints?: PageHints | null;

  /** Parsed structured data conforming to super-schema if available */
  parsedData?: StructuredPageParseResult;

  /** Extracted figures from this page (if any) */
  extractedFigures?: ExtractedFigure[];

  /** Error message if OCR processing failed */
  error?: string | null;
}

export type { BoundingBox };
