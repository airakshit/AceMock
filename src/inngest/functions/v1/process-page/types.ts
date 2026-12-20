import type { PreprocessPageEventData } from "../preprocess-page/types";

export type ProcessPageEventData = PreprocessPageEventData;

/**
 * Compact per-page result returned to the document orchestrator. The full OCR
 * payload stays in the page function run / `extraction_steps` and is rebuilt by
 * the merge stage, so a 500-page document does not blow up the parent's state.
 */
export interface ProcessPageResult {
  pageId: string;
  fileId: string;
  pageNo: number;
  storagePath: string;
  width: number;
  height: number;
  status: "completed" | "failed";
  survivedValidation: boolean;
  isRelevant: boolean;
}



