import { inngest } from "../../../client";
import { db } from "@/db";
import { documentRepository } from "@/features/documents/repositories/documents.repository";
import { supabaseStorageClient } from "@/features/shared/storage-service";
import { processPage, type ProcessPageResult } from "../process-page";
import { mergeEntities } from "../merge-entities";
import {
  inspectFile,
  MAX_PDF_PAGES,
  UnsupportedFileError,
  type FileInfo,
} from "../preprocess-page/preprocessing";
import {
  EXTRACT_DOCUMENT_EVENT,
  type ExtractDocumentEventData,
} from "./events";
import { planFilePages } from "./page-plan";
import { V1_FN_VERSION } from "../version";

interface UsableFile {
  fileId: string;
  filename: string;
  mimeType: string;
  storagePath: string;
  pageCount: number;
}

/**
 * V1 document extraction â€” the single entry and exit point of the pipeline.
 *
 * Flow:
 *  1. Load the document + its files through the repository.
 *  2. Count pages per file from PDF metadata (no page is rasterized here) or
 *     treat a standalone image as one page.
 *  3. Reconcile `file_pages` rows in `pending` state (create missing, delete
 *     stale duplicates/out-of-range rows).
 *  4. Fan out the per-page pipeline (`process-page` = preprocess + OCR).
 *  5. Hand the completed page set to the merge stage (`merge-entities`),
 *     which marks the document completed/failed.
 *
 * Failure policy:
 * - A file that cannot be counted is marked `failed`; the remaining files
 *   still proceed.
 * - If no file yields any page, the document is marked `failed`.
 * - Any unhandled failure runs `onFailure`, which marks the document `failed`.
 */
export const extractDocument = inngest.createFunction(
  {
    id: "extract-functions",
    triggers: { event: EXTRACT_DOCUMENT_EVENT },
    // One run per document. A re-trigger queues behind the active run instead
    // of racing it and double-creating pages.
    concurrency: {
      limit: 1,
      key: "event.data.documentId",
    },
    onFailure: async ({ event, step, logger }) => {
      const eventData = (event.data as any)?.event?.data as
        | ExtractDocumentEventData
        | undefined;

      if (eventData?.documentId && eventData.userId) {
        logger.error(
          { documentId: eventData.documentId },
          "Extract document workflow failed permanently. Marking document as failed.",
        );

        await step.run("mark-document-failed-on-error", async () => {
          await documentRepository.commands.update(db, {
            documentId: eventData.documentId,
            userId: eventData.userId,
            status: "failed",
          });
        });
      }
    },
  },

  async ({ event, step, logger }) => {
    const { userId, documentId } = event.data as ExtractDocumentEventData;

    // 1. Document + files (ownership enforced by the query).
    const doc = await step.run("fetch-document-with-files", async () => {
      return documentRepository.queries.getDocumentWithFiles(
        db,
        documentId,
        userId,
      );
    });

    // Only completed uploads are part of the document. A file from a failed or
    // still-running upload session must not be downloaded, counted or marked
    // failed by the extraction run.
    const uploadedFiles =
      doc?.files?.filter((file) => file.uploadStatus === "uploaded") ?? [];

    if (!doc || uploadedFiles.length === 0) {
      await step.run("mark-document-failed-no-files", async () => {
        await documentRepository.commands.update(db, {
          documentId,
          userId,
          status: "failed",
        });
      });

      return {
        success: false,
        message: "No uploaded files found for document.",
        documentId,
      };
    }

    // 2. Status: processing files / files running. Per-file updates keep
    //    non-uploaded rows (and files that fail below) out of the `running`
    //    state.
    await step.run("mark-document-processing-files", async () => {
      await documentRepository.commands.update(db, {
        documentId,
        userId,
        status: "processing_files",
      });
    });

    await Promise.all(
      uploadedFiles.map((file) =>
        step.run(`mark-file-running-${file.fileId}`, async () => {
          await documentRepository.commands.updateFileProcessingStatusByFileId(
            db,
            file.fileId,
            "running",
          );
        }),
      ),
    );

    // 3. Inspect each file once. `inspectFile` sniffs the real type (never
    //    trusts the upload's declared MIME), reads the PDF page count from
    //    metadata and rejects unsupported/password-protected/oversized files.
    //    It never renders a page.
    const countedFiles = await Promise.all(
      uploadedFiles.map(async (file): Promise<UsableFile | null> => {
        // A deterministic rejection (wrong type, damaged/password-protected
        // PDF, too many pages) is returned instead of thrown, so Inngest does
        // not retry the same bytes and re-download them.
        let inspection:
          | { ok: true; info: FileInfo }
          | { ok: false; message: string };

        try {
          inspection = await step.run(
            `inspect-file-${file.fileId}`,
            async () => {
              const downloaded = await supabaseStorageClient.downloadSingle(
                file.storageKey,
              );

              if (!downloaded?.data) {
                throw new Error(
                  `Failed to download file from storage path: ${file.storageKey}`,
                );
              }

              const buffer = Buffer.from(await downloaded.data.arrayBuffer());

              try {
                return { ok: true as const, info: await inspectFile(buffer) };
              } catch (error) {
                if (error instanceof UnsupportedFileError) {
                  return { ok: false as const, message: error.message };
                }
                throw error;
              }
            },
          );
        } catch (error) {
          logger.error(
            {
              documentId,
              fileId: file.fileId,
              filename: file.filename,
              declaredMimeType: file.mimeType,
              error: error instanceof Error ? error.message : String(error),
            },
            "Failed to inspect file; marking file failed.",
          );

          await step.run(
            `mark-file-inspect-failed-${file.fileId}`,
            async () => {
              await documentRepository.commands.updateFileProcessingStatusByFileId(
                db,
                file.fileId,
                "failed",
              );
            },
          );

          return null;
        }

        if (!inspection.ok) {
          logger.error(
            {
              documentId,
              fileId: file.fileId,
              filename: file.filename,
              declaredMimeType: file.mimeType,
              limit: MAX_PDF_PAGES,
              error: inspection.message,
            },
            "File rejected during inspection; marking file failed.",
          );

          await step.run(
            `mark-file-inspect-failed-${file.fileId}`,
            async () => {
              await documentRepository.commands.updateFileProcessingStatusByFileId(
                db,
                file.fileId,
                "failed",
              );
            },
          );

          return null;
        }

        return {
          fileId: file.fileId,
          filename: file.filename,
          mimeType: inspection.info.mime,
          storagePath: file.storageKey,
          pageCount: inspection.info.pageCount,
        };
      }),
    );

    const usableFiles = countedFiles.filter(
      (file): file is UsableFile => file !== null,
    );

    if (usableFiles.length === 0) {
      await step.run("mark-document-failed-no-usable-files", async () => {
        await documentRepository.commands.update(db, {
          documentId,
          userId,
          status: "failed",
        });
      });

      return {
        success: false,
        message: "No supported files with pages were found.",
        documentId,
      };
    }

    // 4. Reconcile file_pages rows. Existing rows keep their ids (and cached
    //    OCR output); only missing pages are inserted.
    const existingPages = await step.run(
      "fetch-existing-file-pages",
      async () => {
        return documentRepository.queries.findFilePagesByFileIds(
          db,
          usableFiles.map((file) => file.fileId),
        );
      },
    );

    const pagePlan = await step.run("reconcile-file-pages", async () => {
      const existingByFile = new Map<
        string,
        Array<{ id: string; pageNo: number }>
      >();

      for (const page of existingPages) {
        const pages = existingByFile.get(page.fileId) ?? [];
        pages.push({ id: page.id, pageNo: page.pageNo });
        existingByFile.set(page.fileId, pages);
      }

      const plan = planFilePages(
        usableFiles.map((file) => ({
          fileId: file.fileId,
          pageCount: file.pageCount,
          existingPages: existingByFile.get(file.fileId) ?? [],
        })),
      );

      if (plan.rowsToCreate.length > 0) {
        await documentRepository.commands.createManyFilePages(
          db,
          plan.rowsToCreate.map((page) => ({
            id: page.id,
            fileId: page.fileId,
            pageNo: page.pageNo,
            fnVersion: V1_FN_VERSION,
          })),
        );
      }

      if (plan.stalePageIds.length > 0) {
        await documentRepository.commands.deleteFilePagesByIds(
          db,
          plan.stalePageIds,
        );
      }

      return plan;
    });

    logger.info(
      {
        documentId,
        files: usableFiles.length,
        totalPages: pagePlan.pages.length,
        createdPages: pagePlan.rowsToCreate.length,
        stalePagesDeleted: pagePlan.stalePageIds.length,
      },
      "File pages reconciled; fanning out per-page pipeline.",
    );

    if (pagePlan.pages.length === 0) {
      await step.run("mark-document-failed-no-pages", async () => {
        await documentRepository.commands.update(db, {
          documentId,
          userId,
          status: "failed",
        });
      });

      return {
        success: false,
        message: "No pages generated from supported files.",
        documentId,
      };
    }

    // 5. Fan out one child run per page. Preprocessing and OCR overlap across
    //    pages: page B renders while page A waits on the LLM. Each child
    //    returns only a compact summary, so parent state stays small.
    const filesById = new Map(usableFiles.map((file) => [file.fileId, file]));

    const pageResults = (await Promise.all(
      pagePlan.pages.map(async (page) => {
        const file = filesById.get(page.fileId);

        if (!file) {
          throw new Error(
            `Page ${page.pageNo} (${page.id}) references unknown file ${page.fileId}.`,
          );
        }

        return step.invoke(`process-page-${page.id}`, {
          function: processPage,
          data: {
            userId,
            documentId,
            fileId: page.fileId,
            fileName: file.filename,
            pageId: page.id,
            pageNo: page.pageNo,
            storagePath: file.storagePath,
            mimeType: file.mimeType,
          },
        });
      }),
    )) as ProcessPageResult[];

    const failedPages = pageResults.filter(
      (page) => page.status !== "completed",
    );

    if (failedPages.length > 0) {
      logger.warn(
        {
          documentId,
          failedCount: failedPages.length,
          failedPages: failedPages.map((page) => ({
            pageId: page.pageId,
            pageNo: page.pageNo,
          })),
        },
        "Some pages did not complete OCR; the merge stage will retry them.",
      );
    }

    // 6. Preprocessing is done for every usable file, regardless of a page's
    //    OCR verdict (the merge stage retries failed pages).
    await Promise.all(
      usableFiles.map((file) =>
        step.run(`mark-file-completed-${file.fileId}`, async () => {
          await documentRepository.commands.updateFileProcessingStatusByFileId(
            db,
            file.fileId,
            "completed",
          );
        }),
      ),
    );

    await step.run("mark-document-extracting-questions", async () => {
      await documentRepository.commands.update(db, {
        documentId,
        userId,
        status: "extracting_questions",
      });
    });

    // 7. Merge / stitch / persist. This stage already knows how to reuse
    //    completed pages from `file_pages` + `extraction_steps`, so it will
    //    not re-OCR the pages processed above (only failed ones are retried).
    const extraction = await step.invoke("merge-entities", {
      function: mergeEntities,
      data: { userId, documentId },
    });

    logger.info(
      {
        documentId,
        totalPages: pagePlan.pages.length,
        processedPages: pageResults.length,
      },
      "Extract document orchestration completed.",
    );

    return {
      success: true,
      documentId,
      files: usableFiles.length,
      totalPages: pagePlan.pages.length,
      processedPages: pageResults.length,
      extraction,
    };
  },
);



