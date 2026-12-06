import { inngest } from "../../../client";
import { db } from "@/db";
import { documentRepository } from "@/features/documents/repositories/documents.repository";
import { supabaseStorageClient } from "@/features/shared/storage-service";
import {
  ORIENTATION_POLICY,
  PIPELINE_VERSION,
  preparePage,
  UnsupportedFileError,
} from "./preprocessing";
import { PDFStoragePathsRetriever } from "@/lib/supabase/storage-paths";
import { NonRetriableError } from "inngest";
import { PREPROCESS_PAGE_STEP_NAMES } from "./steps";
import type { PreprocessPageEventData, PreprocessPageResult } from "./types";
import { V3_FN_VERSION } from "../version";

export const PREPROCESS_PAGE_EVENT = "v3/page/preprocess" as const;

/**
 * The v3 pipeline has one shared function version. See `../version.ts`.
 */
export const PREPROCESS_FN_VERSION = V3_FN_VERSION;

/**
 * Prepares and saves exactly ONE page.
 *
 * This is the unit of work that replaces the old "load every page of every
 * file into memory" preprocessing step. A page worker:
 *   1. downloads the original file,
 *   2. prepares only its own page (PDF) or the single image,
 *   3. uploads the PNG to the deterministic page path,
 *   4. caches geometry/quality metadata in `extraction_steps` for idempotent
 *      retries.
 *
 * The result is deliberately small (no bytes): the heavy page buffer never
 * crosses a step boundary, so Inngest state stays tiny even for documents with
 * hundreds of pages.
 */
export const preprocessPage = inngest.createFunction(
  {
    id: "preprocess-page-v3",
    triggers: { event: PREPROCESS_PAGE_EVENT },
    retries: 2,
    concurrency: { limit: 4 },
  },

  async ({ event, step, logger }): Promise<PreprocessPageResult> => {
    const data = event.data as PreprocessPageEventData;
    const { userId, documentId, fileId, fileName, pageId, pageNo } = data;

    // 1. Reuse a previous prepare when the cache version and object still match.
    const cached = await step.run("check-preprocess-cache", async () => {
      const row = await documentRepository.queries.getExtractionStep(db, {
        documentId,
        fileId,
        pageId,
        stepName: PREPROCESS_PAGE_STEP_NAMES.PREPROCESS_PAGE,
      });

      if (!row || row.fnVersion !== PREPROCESS_FN_VERSION) return null;

      const output = row.stepOutput as Partial<PreprocessPageResult> | null;
      if (
        !output ||
        typeof output.storagePath !== "string" ||
        typeof output.width !== "number" ||
        typeof output.height !== "number" ||
        output.contentType !== "image/png" ||
        output.pipelineVersion !== PIPELINE_VERSION ||
        !output.preprocessing ||
        output.preprocessing.pipelineVersion !== PIPELINE_VERSION ||
        output.preprocessing.orientationPolicy !== ORIENTATION_POLICY
      ) {
        return null;
      }

      // A cache row is only useful if the object it points at still exists.
      try {
        const exists = await supabaseStorageClient.objectExists(
          output.storagePath,
        );
        if (!exists) return null;
      } catch {
        return null;
      }

      return output as PreprocessPageResult;
    });

    if (cached) {
      logger.info(
        {
          documentId,
          fileId,
          fileName,
          pageId,
          pageNo,
          preprocessing: cached.preprocessing,
        },
        "Preprocess page cache hit; skipping render.",
      );
      return { ...cached, pageId, fileId, pageNo };
    }

    // 2. Download + prepare + upload in one step so the page buffer is never
    //    serialized into Inngest state.
    const result = await step.run(
      "render-and-upload-page",
      async (): Promise<PreprocessPageResult> => {
        const downloaded = await supabaseStorageClient.downloadSingle(
          data.storagePath,
        );

        if (!downloaded?.data) {
          throw new Error(
            `Failed to download source file from storage path: ${data.storagePath}`,
          );
        }

        const sourceBuffer = Buffer.from(await downloaded.data.arrayBuffer());

        let page;
        try {
          page = await preparePage(sourceBuffer, pageNo - 1);
        } catch (error) {
          if (error instanceof UnsupportedFileError) {
            throw new NonRetriableError(error.message);
          }
          if (error instanceof RangeError) {
            throw new NonRetriableError(error.message);
          }
          throw error;
        }

        const pageStoragePath =
          PDFStoragePathsRetriever.getDocumentFilePageSourceUrl(
            userId,
            documentId,
            fileId,
            "png",
            pageNo,
          );

        await supabaseStorageClient.upload(
          pageStoragePath,
          page.buffer,
          {
            contentType: page.contentType,
            upsert: true,
          },
        );

        return {
          pageId,
          fileId,
          pageNo,
          storagePath: pageStoragePath,
          width: page.width,
          height: page.height,
          contentType: page.contentType,
          kind: page.kind,
          isColour: page.isColour,
          blurScore: page.blurScore,
          warnings: page.warnings,
          pipelineVersion: page.pipelineVersion,
          preprocessing: page.preprocessing,
        };
      },
    );

    // 3. Cache geometry/quality metadata so a retry does not download and
    //    re-render the page.
    await step.run("cache-preprocess-result", async () => {
      try {
        await documentRepository.commands.upsertExtractionStep(db, {
          documentId,
          fileId,
          pageId,
          stepName: PREPROCESS_PAGE_STEP_NAMES.PREPROCESS_PAGE,
          fnVersion: PREPROCESS_FN_VERSION,
          stepInput: {
            pageNo,
            declaredMimeType: data.mimeType,
            sourceStoragePath: data.storagePath,
          },
          stepOutput: result,
        });
      } catch (err) {
        logger.warn(
          {
            documentId,
            fileId,
            pageId,
            pageNo,
            error: err instanceof Error ? err.message : String(err),
          },
          "Failed to cache preprocess-page extraction step; continuing.",
        );
      }
    });

    if (result.warnings.length > 0) {
      logger.warn(
        {
          documentId,
          fileId,
          fileName,
          pageId,
          pageNo,
          warnings: result.warnings,
          blurScore: result.blurScore,
          preprocessing: result.preprocessing,
        },
        "Prepared page has quality warnings.",
      );
    }

    logger.info(
      {
        documentId,
        fileId,
        fileName,
        pageId,
        pageNo,
        kind: result.kind,
        isColour: result.isColour,
        width: result.width,
        height: result.height,
        preprocessing: result.preprocessing,
      },
      "Preprocess page completed.",
    );

    return result;
  },
);
