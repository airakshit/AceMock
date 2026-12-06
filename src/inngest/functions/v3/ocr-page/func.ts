import { inngest } from "../../../client";
import { supabaseStorageClient } from "@/features/shared/storage-service";
import {
  buildStage2BoundingBoxPrompt,
  structuredTextExtractionPromptV3,
} from "./prompts";
import { documentRepository } from "@/features/documents/repositories/documents.repository";
import { db } from "@/db";
import { OcrPageResult, PageHints } from "./types";
import { OCR_PAGE_STEP_NAMES } from "./steps";
import { GeminiLLMService, GeminiModels } from "@/services/llm/gemini.service";
import {
  boundaryFromPartial,
  hintsFromPartial,
  collectStage2Entities,
  mergeStage1AndStage2,
  parsePartialStructuredOCR,
  parseStage2BoundingBoxes,
} from "./utils";
import {
  OcrValidationError,
  OcrEmptyResponseError,
  OcrMergeError,
} from "./errors";
import {
  partialOCRJsonSchema,
  stage2BoundingBoxRootJsonSchema,
} from "./partial-schemas";
import type { StructuredPageParseResult } from "./super-schema";
import type { LoosePageBoundary } from "./types";
import type { PartialPageParseResult } from "./partial-schemas";
import { env } from "@/config/env/server";
import { RateLimitError } from "@/services/llm/errors";
import { NonRetriableError, RetryAfterError } from "inngest";
import { FilePageOCRStatus } from "@/features/documents/types";
import { createOcrLogger } from "@/lib/logger";
import {
  extractFiguresFromPage,
  type ExtractedFigure,
} from "./extract-figures";

export interface OcrPageEventData {
  userId: string;
  documentId: string;
  fileId: string;
  fileName: string;
  pageId: string;
  pageNo: number;
  storagePath: string;
}

export const TOTAL_RETRIES = 2;
export const PAGE_OCR_EVENT = "v3/page/ocr";
// Bumped whenever the extraction schema/prompts change: cached stage outputs
// from an older version must never be reused.
// v8: page boundary contract is `top.cutoff` / `top.firstLabelPath` /
//     `bottom.lastLabelPath` / `bottom.lastPieceCutOff` (startState/endState
//     removed), and the top continuation is the page's first entity.
// v9: page-boundary contract finalised.
// v10: PATH rules keep a sub-part marker printed on the serial's own line
//      ("28. (I) ..." -> ["28","I"]) and forbid inferring an unprinted answer
//      key. Both change stage-1 output, so older page caches are invalid.
// v11: stage 1 also emits the edge check (`edgeCheck`), which replaced the
//      separate page-hints function and is carried on the result as `hints`.
// v12: boundary contract — unlabelled page-top content moved OUT of `entities`
//      into the pathless `top.continuation` fragment, and `options` became an
//      ordered `[{ label, text }]` list (labels not required, page-split).
export const OCR_FN_VERSION = 14;

export const ocrPage = inngest.createFunction(
  {
    id: "ocr-page-v3",
    triggers: { event: PAGE_OCR_EVENT },
    retries: TOTAL_RETRIES,
    concurrency: {
      limit: 3,
    },
  },

  async ({
    event,
    step,
    logger: inngestLogger,
    attempt,
  }): Promise<OcrPageResult & { extractedFigures?: ExtractedFigure[] }> => {
    const data = event.data as OcrPageEventData;
    const {
      fileId,
      pageId,
      pageNo,
      storagePath,
      userId,
      documentId,
      fileName,
    } = data;

    // Structured page-scoped logger. Every log line carries document/file/page
    // context so errors are traceable across the two-stage flow.
    const log = createOcrLogger({
      documentId,
      fileId,
      pageNo,
      pageId,
      fnVersion: OCR_FN_VERSION,
      stage: "page-ocr",
    });

    log.info("Page OCR started", { attempt, storagePath });

    // 0. Update file page status to "running"
    await step.run("update-file-ocr-status", async () => {
      await documentRepository.commands.updateFilePageStatusByPageId(
        db,
        pageId,
        "running" as FilePageOCRStatus,
      );
    });

    // 0.5. Fetch intermediate extraction steps for this page
    const cachedStepsByName = await step.run(
      "check-page-extraction-steps",
      async () => {
        const rows = await documentRepository.queries.getPageExtractionSteps(
          db,
          pageId,
        );
        const map: Record<
          string,
          {
            stepOutput: Record<string, unknown> | null;
            fnVersion: number;
          }
        > = {};
        for (const row of rows) {
          if (row.fnVersion === OCR_FN_VERSION) {
            map[row.stepName] = {
              stepOutput: row.stepOutput,
              fnVersion: row.fnVersion,
            };
          }
        }
        return map;
      },
    );

    // 1. Generate a signed URL for the page image in Supabase storage
    const signedUrl = await step.run("get-page-access-url", async () => {
      return await supabaseStorageClient.getPageAccessUrl(storagePath);
    });

    // Gemini only for v3 OCR by decision. The client implementation itself
    // remains in src/services/llm/.
    const llmService = new GeminiLLMService(
      env.GEMINI_API_KEY,
      GeminiModels.GEMINI_3_5_FLASH_LITE,
    );

    // ---------------------------------------------------------------------
    // STAGE 1 — text / LaTeX extraction + content issues (PATH identity)
    // ---------------------------------------------------------------------
    const stage1 = await step.run(
      "llm-ocr-stage-1-text",
      async (): Promise<{
        rawText: string | null;
        survivedValidation: boolean;
        isRelevant: boolean;
        boundary: LoosePageBoundary;
        hints: PageHints | null;
        data?: PartialPageParseResult;
      }> => {
        const cachedStage1 = cachedStepsByName[OCR_PAGE_STEP_NAMES.OCR_STAGE_1]?.stepOutput as
          | { rawText?: string; parsed?: PartialPageParseResult }
          | undefined;
        if (cachedStage1?.rawText && cachedStage1?.parsed) {
          log.info("Stage 1 found in extraction_steps; skipping LLM call", {
            pageNo,
          });
          const parsed = cachedStage1.parsed;
          return {
            rawText: cachedStage1.rawText,
            survivedValidation: true,
            isRelevant: parsed.isRelevant ?? true,
            boundary: boundaryFromPartial(parsed),
            hints: hintsFromPartial(parsed),
            data: parsed,
          };
        }

        let rawText: string | null = null;
        try {
          rawText = await llmService.call(
            structuredTextExtractionPromptV3,
            undefined,
            [signedUrl],
            partialOCRJsonSchema,
          );
          log.debug("Stage-1 raw output received", {
            model: llmService.model,
            outputLength: rawText?.length ?? 0,
            outputPreview: rawText?.slice(0, 500),
          });
        } catch (error) {
          if (error instanceof RateLimitError) {
            log.error(
              "Rate limit error in stage 1",
              {
                message: error.message,
                model: error.model,
                provider: error.llmProvider,
                retryAfterMs: error.retryAfterMs,
              },
              error,
            );
            throw new RetryAfterError(error.message, error.retryAfterMs);
          }
          log.error("Unexpected LLM error in stage 1", {}, error);
          throw error;
        }

        if (!rawText && attempt < TOTAL_RETRIES) {
          throw new OcrEmptyResponseError(
            `No response returned by LLM on page ${pageNo} stage 1 (attempt ${attempt + 1}/${TOTAL_RETRIES + 1}).`,
          );
        }

        const {
          cleanedText,
          survivedValidation,
          validationErrors,
          parsedStructuredData,
          entityIndex,
        } = parsePartialStructuredOCR(rawText);

        if (!cleanedText && attempt < TOTAL_RETRIES) {
          throw new OcrEmptyResponseError(
            `No valid stage-1 response text could be extracted on page ${pageNo} (attempt ${attempt + 1}/${TOTAL_RETRIES + 1}).`,
          );
        }

        if (!survivedValidation) {
          // Log the FULL context: validation errors, raw output, page, attempt,
          // and the offending entity index (e.g. "entities.45").
          log.error(
            "Stage-1 structured OCR validation failed",
            {
              validationErrors,
              entityIndex,
              rawOutput: rawText?.slice(0, 2000),
              attempt,
            },
            new OcrValidationError(
              `Stage-1 structured OCR validation failed for page ${pageNo}: ${validationErrors?.join("; ") || "Schema validation failed"}`,
              {
                validationErrors,
                pageNo,
                attempt,
                stage: "stage-1",
                rawOutput: rawText ?? undefined,
                entityIndex,
              },
            ),
          );

          if (attempt < TOTAL_RETRIES) {
            throw new OcrValidationError(
              `Stage-1 structured OCR validation failed for page ${pageNo}: ${validationErrors?.join("; ") || "Schema validation failed"}`,
              {
                validationErrors,
                pageNo,
                attempt,
                stage: "stage-1",
                rawOutput: rawText ?? undefined,
                entityIndex,
              },
            );
          }
          // Final attempt: proceed with best-effort text (non-blocking).
          log.warn(
            "Stage-1 validation failed on final attempt; proceeding with best-effort text",
            {
              validationErrors,
              rawOutput: rawText?.slice(0, 500),
            },
          );
        }

        if (survivedValidation && parsedStructuredData) {
          try {
            await documentRepository.commands.upsertExtractionStep(db, {
              documentId,
              fileId,
              pageId,
              stepName: OCR_PAGE_STEP_NAMES.OCR_STAGE_1,
              fnVersion: OCR_FN_VERSION,
              stepInput: { model: llmService.model, pageNo },
              stepOutput: {
                rawText: cleanedText ?? "",
                parsed: parsedStructuredData,
              },
            });
          } catch (cacheErr) {
            log.warn("Failed to persist stage 1 extraction step", {
              error: cacheErr instanceof Error ? cacheErr.message : String(cacheErr),
            });
          }
        }

        const parsed = parsedStructuredData;
        return {
          rawText: cleanedText,
          survivedValidation,
          isRelevant: parsed?.isRelevant ?? true,
          boundary: boundaryFromPartial(parsed),
          hints: hintsFromPartial(parsed),
          data: parsed,
        };
      },
    );

    // ---------------------------------------------------------------------
    // STAGE 2 — figure analysis + bounding boxes for EVERY page entity.
    // Stage 2 receives the page image plus stage 1's transcribed blocks, so it
    // decides figure need from the text and only searches the page to localize
    // (and verify) the diagram; its verdict is authoritative and stage 1's
    // issues are reconciled against it.
    // ---------------------------------------------------------------------
    let mergedData: StructuredPageParseResult | undefined;

    if (stage1.survivedValidation && stage1.data) {
      // Inngest types step returns as JsonifyObject — the parse output is
      // genuinely JSON-safe, so a direct widening is safe.
      const stage1Data = stage1.data as PartialPageParseResult;

      const cachedStage2 = cachedStepsByName[OCR_PAGE_STEP_NAMES.OCR_STAGE_2]?.stepOutput as
        | { rawText?: string; parsed?: any }
        | undefined;
      const cachedMerge = cachedStepsByName[OCR_PAGE_STEP_NAMES.OCR_MERGE]?.stepOutput as
        | { mergedData?: StructuredPageParseResult }
        | undefined;

      // The blocks stage 2 receives: only those stage 1 flagged with
      // `canNeedFigure` (a possibility screen, not a verdict). This same list
      // is the merge's binding contract, so a block stage 1 ruled out can never
      // have figures attached to it.
      const stage2Entities = collectStage2Entities(stage1Data);
      const hasContentToAnalyse = stage1Data.entities.length > 0;
      // Two cheap gates, both required: the page must actually contain a
      // drawing, and stage 1 must have suspected at least one block. A page
      // with no drawing or no suspected block has nothing a figure could
      // belong to, so it must not pay for a second LLM call (nor risk failing
      // on it). Stage-1 issues (missing_figure / incomplete_text) are preserved
      // by the empty merge below; when stage 2 runs, it still owns the real
      // decision.
      const shouldRunStage2 =
        hasContentToAnalyse &&
        stage1Data.hasAnyFigure &&
        stage2Entities.length > 0;

      if (!shouldRunStage2) {
        log.info("Skipping stage 2 LLM", {
          pageNo,
          hasContentToAnalyse,
          hasAnyFigure: stage1Data.hasAnyFigure,
          stage2EntityCount: stage2Entities.length,
          reason: !hasContentToAnalyse
            ? "page has no content blocks"
            : !stage1Data.hasAnyFigure
              ? "page reports no figures"
              : "no block flagged as possibly needing a figure",
        });
        mergedData = mergeStage1AndStage2(stage1Data, { items: [] });
        if (!cachedMerge?.mergedData) {
          try {
            await documentRepository.commands.upsertExtractionStep(db, {
              documentId,
              fileId,
              pageId,
              stepName: OCR_PAGE_STEP_NAMES.OCR_MERGE,
              fnVersion: OCR_FN_VERSION,
              stepInput: {
                pageNo,
                hasAnyFigure: stage1Data.hasAnyFigure,
                stage2EntityCount: stage2Entities.length,
              },
              stepOutput: { mergedData },
            });
          } catch (cacheErr) {
            log.warn("Failed to persist skipped-stage-2 merge extraction step", {
              error: cacheErr instanceof Error ? cacheErr.message : String(cacheErr),
            });
          }
        }
      } else if (cachedStage2?.rawText && cachedStage2?.parsed) {
        log.info("Stage 2 found in extraction_steps; skipping LLM call", {
          pageNo,
        });
        mergedData =
          cachedMerge?.mergedData ??
          mergeStage1AndStage2(stage1Data, cachedStage2.parsed);
      } else {
        // Stage 2 is ANALYSIS-DRIVEN: it receives only the blocks stage 1
        // flagged `canNeedFigure` (paths and transcribed text) and decides
        // figure need from that text alone. The page image is handed over only
        // so it can localize a diagram once a block is judged to need one, and
        // reject a candidate whose labels or shape contradict the text. Stage
        // 1's issues are deliberately NOT passed, so the figure verdict stays
        // an independent reading.
        log.info("Running text-driven stage-2 figure analysis", {
          pageNo,
          stage1EntityCount: stage1Data.entities.length,
          stage2EntityCount: stage2Entities.length,
          hasAnyFigure: stage1Data.hasAnyFigure,
        });

        const stage2Prompt = buildStage2BoundingBoxPrompt(
          pageNo,
          stage2Entities,
        );

        const stage2Raw = await step.run("llm-ocr-stage-2-bbox", async () => {
          try {
            return await llmService.call(
              stage2Prompt,
              undefined,
              [signedUrl],
              stage2BoundingBoxRootJsonSchema,
              // Grounding boxes need deliberate label-matching reasoning —
              // Gemini's OpenAI-compat `reasoning_effort` ("medium" is one of
              // the endpoint's valid values: none | low | medium | high).
              { reasoningEffort: "medium" },
            );
          } catch (error) {
            if (error instanceof RateLimitError) {
              log.error(
                "Rate limit error in stage 2",
                {
                  message: error.message,
                  model: error.model,
                  provider: error.llmProvider,
                  retryAfterMs: error.retryAfterMs,
                },
                error,
              );
              throw new RetryAfterError(error.message, error.retryAfterMs);
            }
            log.error("Unexpected LLM error in stage 2", {}, error);
            throw error;
          }
        });

        log.debug("Stage-2 raw output received", {
          outputLength: stage2Raw?.length ?? 0,
          outputPreview: stage2Raw?.slice(0, 500),
        });

        const stage2Parsed = parseStage2BoundingBoxes(stage2Raw);

        if (!stage2Parsed.survivedValidation) {
          const detail =
            stage2Parsed.validationErrors?.join("; ") ||
            "Stage-2 bounding box schema validation failed";
          log.error(
            "Stage-2 structured OCR validation failed",
            {
              validationErrors: stage2Parsed.validationErrors,
              entityIndex: stage2Parsed.entityIndex,
              rawOutput: stage2Raw?.slice(0, 2000),
              attempt,
            },
            new OcrValidationError(
              `Stage-2 bounding box extraction failed for page ${pageNo}: ${detail}`,
              {
                validationErrors: stage2Parsed.validationErrors,
                pageNo,
                attempt,
                stage: "stage-2",
                rawOutput: stage2Raw ?? undefined,
                entityIndex: stage2Parsed.entityIndex,
              },
            ),
          );

          if (attempt < TOTAL_RETRIES) {
            throw new OcrValidationError(
              `Stage-2 bounding box extraction failed for page ${pageNo} (attempt ${attempt + 1}/${TOTAL_RETRIES + 1}): ${detail}`,
              {
                validationErrors: stage2Parsed.validationErrors,
                pageNo,
                attempt,
                stage: "stage-2",
                rawOutput: stage2Raw ?? undefined,
                entityIndex: stage2Parsed.entityIndex,
              },
            );
          }
          // Final attempt failed — non-retriable, cannot produce merged output.
          throw new NonRetriableError(
            `Stage-2 bounding box extraction failed on final attempt for page ${pageNo}: ${detail}`,
          );
        }

        // Strict merge — path mismatches are non-retriable.
        try {
          mergedData = mergeStage1AndStage2(
            stage1Data,
            stage2Parsed.parsedStructuredData!,
          );
        } catch (error) {
          if (error instanceof OcrMergeError) {
            log.error(
              "Stage-1 / stage-2 merge failed",
              {
                message: error.message,
                stage: "merge",
              },
              error,
            );
            throw new NonRetriableError(error.message);
          }
          log.error("Unexpected merge error", {}, error);
          throw error;
        }

        try {
          await documentRepository.commands.upsertExtractionStep(db, {
            documentId,
            fileId,
            pageId,
            stepName: OCR_PAGE_STEP_NAMES.OCR_STAGE_2,
            fnVersion: OCR_FN_VERSION,
            stepInput: {
              model: llmService.model,
              pageNo,
              stage2EntityCount: stage2Entities.length,
            },
            stepOutput: {
              rawText: stage2Raw ?? "",
              parsed: stage2Parsed.parsedStructuredData,
            },
          });
          await documentRepository.commands.upsertExtractionStep(db, {
            documentId,
            fileId,
            pageId,
            stepName: OCR_PAGE_STEP_NAMES.OCR_MERGE,
            fnVersion: OCR_FN_VERSION,
            stepInput: { pageNo },
            stepOutput: { mergedData },
          });
        } catch (cacheErr) {
          log.warn("Failed to persist stage 2 / merge extraction steps", {
            error: cacheErr instanceof Error ? cacheErr.message : String(cacheErr),
          });
        }
      }
    }

    const extraction = {
      rawText: stage1.rawText,
      ocrStatus: (stage1.rawText ? "completed" : "failed") as
        | "completed"
        | "failed",
      survivedValidation: stage1.survivedValidation && !!mergedData,
      isRelevant: stage1.isRelevant,
      boundary: mergedData?.boundary ?? stage1.boundary,
      parsedData: mergedData,
    };

    // 3. Persist the cleaned (not parsed) OCR text & validation result to the database in a dedicated step
    await step.run("update-page-ocr-result", async () => {
      await documentRepository.commands.updateFilePage(db, {
        pageId,
        fileId,
        pageNo,
        ocrText: extraction.rawText ?? undefined,
        ocrStatus: extraction.ocrStatus,
        ocrModel: llmService.model,
        survivedValidation: extraction.survivedValidation,
        isRelevant: extraction.isRelevant,
        fnVersion: OCR_FN_VERSION,
      });
    });

    // 4. Extract figures when the merged parse actually carries boxes. The
    // stage-1 page-level hasAnyFigure flag is NOT the gate: stage 2 is the
    // figure authority now, and it reports boxes for its own verdicts.
    let extractedFigures: ExtractedFigure[] = [];
    const mergedPage = extraction.parsedData as
      | StructuredPageParseResult
      | undefined;
    const blockHasFigure = (block: {
      question?: { figures?: unknown[] };
      solution?: { figures?: unknown[] };
      options?: Record<string, { figure?: unknown } | undefined>;
    }): boolean =>
      (block.question?.figures?.length ?? 0) > 0 ||
      (block.solution?.figures?.length ?? 0) > 0 ||
      Object.values(block.options ?? {}).some((option) => option?.figure);
    const hasResolvedFigures = Boolean(
      mergedPage && mergedPage.entities.some(blockHasFigure),
    );
    if (extraction.survivedValidation && mergedPage && hasResolvedFigures) {
      const cachedFiguresStep = cachedStepsByName[
        OCR_PAGE_STEP_NAMES.EXTRACT_FIGURES
      ]?.stepOutput as { extractedFigures?: ExtractedFigure[] } | undefined;

      if (
        cachedFiguresStep?.extractedFigures &&
        Array.isArray(cachedFiguresStep.extractedFigures)
      ) {
        log.info("Extracted figures found in extraction_steps; skipping crop", {
          count: cachedFiguresStep.extractedFigures.length,
        });
        extractedFigures = cachedFiguresStep.extractedFigures;
      } else {
        extractedFigures = await step.run(
          "extract-figures-from-page",
          async () => {
            return await extractFiguresFromPage(
              extraction.parsedData,
              signedUrl,
              pageNo,
              fileId,
              userId,
              documentId,
              fileName,
            );
          },
        );

        if (extractedFigures.length > 0) {
          log.info("Figure extraction complete for page", {
            figuresExtracted: extractedFigures.length,
          });
        }

        try {
          await step.run("cache-extracted-figures", async () => {
            await documentRepository.commands.upsertExtractionStep(db, {
              documentId,
              fileId,
              pageId,
              stepName: OCR_PAGE_STEP_NAMES.EXTRACT_FIGURES,
              fnVersion: OCR_FN_VERSION,
              stepInput: { pageNo, fileId },
              stepOutput: { extractedFigures },
            });
          });
        } catch (cacheErr) {
          log.warn("Failed to persist extracted figures step", {
            error: cacheErr instanceof Error ? cacheErr.message : String(cacheErr),
          });
        }
      }
    }

    log.info("Page OCR completed", {
      survivedValidation: extraction.survivedValidation,
      isRelevant: extraction.isRelevant,
      figuresExtracted: extractedFigures.length,
      edgeCheck: stage1.hints,
    });

    return {
      pageNo,
      pageId,
      fileId,
      rawText: extraction.rawText,
      survivedValidation: extraction.survivedValidation,
      status: extraction.ocrStatus,
      isRelevant: extraction.isRelevant,
      boundary: extraction.boundary,
      // Edge-only reading from stage 1. It corroborates the boundary (see
      // stitch/profile.ts); it never overrides it.
      hints: stage1.hints,
      parsedData: extraction.parsedData,
      extractedFigures,
    };
  },
);
