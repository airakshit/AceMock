import { inngest } from "../../../client";
import { ocrPage, type OcrPageResult } from "../ocr-page";
import { preprocessPage } from "../preprocess-page";
import type { PreprocessPageResult } from "../preprocess-page/types";
import type { ProcessPageEventData, ProcessPageResult } from "./types";

export const PROCESS_PAGE_EVENT = "v1/page/process" as const;

/**
 * One logical page pipeline: normalize â†’ save â†’ OCR.
 *
 * `extract-document` fans this out once per `file_pages` row. Running the two
 * stages inside a page-scoped child (instead of invoking both from the parent)
 * gives two properties:
 *   1. preprocessing and OCR overlap ACROSS pages â€” page B can render while
 *      page A is at the LLM, which is the point of the new flow;
 *   2. the parent only stores the compact `ProcessPageResult`, never the full
 *      OCR payload, so parent state stays bounded for large PDFs.
 */
export const processPage = inngest.createFunction(
  {
    id: "process-page-V1",
    triggers: { event: PROCESS_PAGE_EVENT },
    retries: 1,
    concurrency: { limit: 6 },
  },

  async ({ event, step, logger }): Promise<ProcessPageResult> => {
    const data = event.data as ProcessPageEventData;

    // 1. Render + upload this page (idempotent, cached by preprocess-page).
    const preprocessed = (await step.invoke(`preprocess-page-${data.pageId}`, {
      function: preprocessPage,
      data,
    })) as PreprocessPageResult;

    // 2. OCR the normalized page. The image path is deterministic, but using
    //    the value returned by preprocess keeps this correct if the layout
    //    ever changes.
    const ocr = (await step.invoke(`ocr-page-${data.pageId}`, {
      function: ocrPage,
      data: {
        userId: data.userId,
        documentId: data.documentId,
        fileId: data.fileId,
        fileName: data.fileName,
        pageId: data.pageId,
        pageNo: data.pageNo,
        storagePath: preprocessed.storagePath,
      },
    })) as OcrPageResult;

    logger.info(
      {
        documentId: data.documentId,
        fileId: data.fileId,
        pageId: data.pageId,
        pageNo: data.pageNo,
        status: ocr.status,
        survivedValidation: ocr.survivedValidation,
      },
      "Page pipeline completed.",
    );

    return {
      pageId: data.pageId,
      fileId: data.fileId,
      pageNo: data.pageNo,
      storagePath: preprocessed.storagePath,
      width: preprocessed.width,
      height: preprocessed.height,
      status: ocr.status,
      survivedValidation: ocr.survivedValidation,
      isRelevant: ocr.isRelevant,
    };
  },
);



