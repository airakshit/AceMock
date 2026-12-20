import { db } from "@/db";
import { inngest } from "../../../client";
import { documentQueries } from "@/features/documents/repositories/document-queries";
import { PDFStoragePathsRetriever } from "@/lib/supabase/storage-paths";
import { DocumentWithPagesDTO } from "@/features/documents/dto/projections";
import { JsonifyObject } from "inngest/types";

import { documentRepository } from "@/features/documents/repositories/documents.repository";
import {
  questionsRepository,
  type CreateQuestionItem,
} from "@/features/questions/repositories/questions.repository";
import { generateUUIDv7 } from "@/features/shared/utils";
import type { QuestionOptionData } from "@/features/questions/types";
import { mergeOcrResults } from "./merge-ocr-results";
import {
  collectAnswerKeyAmbiguities,
  type AnswerKeyVerdict,
} from "../ocr-page/page-kind";
import {
  adjudicateAnswerKeyLabels,
  type AnswerKeyAdjudicationCache,
} from "./answer-key-adjudicator";
import type { ResolvedQuestion } from "./types";
import { MERGE_ENTITIES_STEP_NAMES } from "./steps";
import { QuestionPersistError, QuestionMergeError } from "./errors";
import { V1_FN_VERSION } from "../version";
import {
  ocrPage,
  OcrPageResult,
  OcrPageFailedError,
  OCR_FN_VERSION,
  OCR_PAGE_STEP_NAMES,
} from "../ocr-page";
import type { ExtractedFigure } from "../ocr-page/types";
import {
  canonicalizeOptions,
  type OptionSlot,
  type PartialPageParseResult,
} from "../ocr-page/partial-schemas";
import {
  EMPTY_PAGE_BOUNDARY,
  type StructuredPageParseResult,
} from "../ocr-page/super-schema";
import { GeminiLLMService, GeminiModels } from "@/services/llm/gemini.service";
import { env } from "@/config/env/server";
import {
  figureKey,
  figureScope,
  mapExtractedFiguresToQuestions,
} from "./figures";
import { rawTextKey, resolveUnresolvedEntities } from "./resolver";
import {
  buildReadiness,
  deriveFigureFailureReason,
  hasQuestionTextIssue,
  hasSolutionTextIssue,
} from "./readiness";
import {
  applyContextPass,
  collectParentFigureCandidates,
  reviewQuestionContext,
  type ContextPassEntry,
  type ContextPassOutcome,
} from "./context-pass";
import { createOcrLogger } from "@/lib/logger";
import {
  buildPageProfiles,
  buildStitchPlan,
  buildStreamInputs,
  probeComplexity,
  toPageProfileInput,
  toProbePage,
} from "../stitch";

export interface MergeDocumentEventData {
  userId: string;
  documentId: string;
}

/**
 * The V1 pipeline has one shared function version. See `../version.ts`.
 */
const MERGE_ENTITIES_FN_VERSION = V1_FN_VERSION;

/** Standalone trigger for the merge stage. The normal path is `step.invoke` from `extractDocument`. */
export const MERGE_ENTITIES_EVENT = "v1/document/merge-entities" as const;

export const mergeEntities = inngest.createFunction(
  {
    id: "merge-entities-from-document-v1",
    triggers: { event: MERGE_ENTITIES_EVENT },
    onFailure: async ({ event, step, logger }) => {
      const eventData = (event.data as any)?.event?.data as
        | MergeDocumentEventData
        | undefined;
      const documentId = eventData?.documentId;

      if (documentId && eventData?.userId) {
        logger.error(
          { documentId },
          "Merge entities workflow failed permanently. Marking document as failed.",
        );
        await step.run("mark-document-failed-on-error", async () => {
          await documentRepository.commands.update(db, {
            documentId,
            userId: eventData.userId,
            status: "failed",
          });
        });
      }
    },
  },

  async ({ step, logger, event }) => {
    const eventData = event.data as MergeDocumentEventData;
    const { documentId, userId } = eventData;

    // Structured document-scoped logger. Every log line carries
    // document/user context so extraction errors are traceable.
    const log = createOcrLogger({
      documentId,
      userId,
      fnVersion: MERGE_ENTITIES_FN_VERSION,
      stage: "merge-entities",
    });

    log.info("Merge entities started");

    // 1. Fetch document files and pages metadata from the database
    const docData: JsonifyObject<DocumentWithPagesDTO> | null = await step.run(
      "fetch-document-pages",
      async () => {
        return await documentQueries.getDocumentWithPages(
          db,
          userId,
          documentId,
        );
      },
    );

    if (!docData || !docData.files || docData.files.length === 0) {
      await step.run("mark-document-failed-no-files", async () => {
        await documentRepository.commands.update(db, {
          documentId,
          userId,
          status: "failed",
        });
      });

      return {
        success: false,
        message: "No files found for document.",
        documentId,
        results: [],
      };
    }

    // Collect all pages across all files for this document
    const allDocPages: Array<{
      fileId: string;
      fileName: string;
      pageId: string;
      pageNo: number;
      ocrStatus: string;
      ocrText: string | null;
      survivedValidation: boolean;
      isRelevant: boolean;
      storagePath: string;
    }> = [];

    docData.files.forEach((file) => {
      file.pages.forEach((page) => {
        const pageStoragePath =
          PDFStoragePathsRetriever.getDocumentFilePageSourceUrl(
            userId,
            documentId,
            file.fileId,
            "jpg",
            page.pageNo,
          );
        allDocPages.push({
          fileId: file.fileId,
          fileName: file.filename,
          pageId: page.id,
          pageNo: page.pageNo,
          ocrStatus: page.ocrStatus,
          ocrText: page.ocrText,
          survivedValidation: page.survivedValidation ?? false,
          isRelevant: page.isRelevant ?? true,
          storagePath: pageStoragePath,
        });
      });
    });

    if (allDocPages.length === 0) {
      await step.run("mark-document-failed-no-pages", async () => {
        await documentRepository.commands.update(db, {
          documentId,
          userId,
          status: "failed",
        });
      });

      return {
        success: false,
        message: "No pages found for document.",
        documentId,
        results: [],
      };
    }

    // 2. Step-Level Retry Detection & Page Filtering
    const isAlreadyInMerging = docData.processingStatus === "merging_questions";

    const pagesToProcess = allDocPages.filter((page) => {
      const isAlreadyCompleted =
        page.ocrStatus === "completed" &&
        page.ocrText !== null &&
        page.ocrText.trim().length > 0 &&
        page.survivedValidation !== false;

      return !isAlreadyCompleted;
    });

    const newResultsMap = new Map<string, OcrPageResult>();

    if (isAlreadyInMerging && pagesToProcess.length === 0) {
      logger.info(
        { documentId, totalDocPages: allDocPages.length },
        "Document is already in merging_questions state with all pages completed. Skipping OCR and resuming directly from merging step.",
      );
    } else if (pagesToProcess.length > 0) {
      logger.info(
        {
          documentId,
          totalDocPages: allDocPages.length,
          pagesToProcess: pagesToProcess.length,
          alreadyCompleted: allDocPages.length - pagesToProcess.length,
        },
        "Processing pending/failed pages for OCR.",
      );

      await step.run("mark-documents-as-extracting-questions", async () => {
        await documentRepository.commands.update(db, {
          documentId,
          userId,
          status: "extracting_questions",
        });
      });

      // Fan-Out & Fan-In: OCR only the remaining pages
      const ocrResults: OcrPageResult[] = (await Promise.all(
        pagesToProcess.map((item) =>
          step.invoke(`ocr-page-${item.pageId}`, {
            function: ocrPage,
            data: {
              userId,
              documentId,
              fileId: item.fileId,
              fileName: item.fileName,
              pageId: item.pageId,
              pageNo: item.pageNo,
              storagePath: item.storagePath,
            },
          }),
        ),
      )) as OcrPageResult[];

      ocrResults.forEach((res) => {
        newResultsMap.set(res.pageId, res);
      });
    } else {
      logger.info(
        { documentId, totalDocPages: allDocPages.length },
        "All pages already completed OCR. Proceeding directly to merge.",
      );
    }

    // 3. Assemble the full set of OCR results across ALL pages of the document
    // NOTE: Check extraction_steps for previous stage outputs and structured parse data
    const extractionStepRows = await step.run(
      "fetch-document-extraction-steps",
      async () => {
        return await documentQueries.getDocumentExtractionSteps(db, documentId);
      },
    );

    const pageStepsByPageId = new Map<
      string,
      Record<string, Record<string, unknown> | null>
    >();
    const docStepsByName: Record<string, Record<string, unknown> | null> = {};

    for (const row of extractionStepRows) {
      // Page-level stage outputs are only reusable at the CURRENT OCR
      // function version (a schema/prompt bump invalidates them); document-
      // level steps are versioned separately by MERGE_ENTITIES_FN_VERSION
      // so a stitcher/resolver change also invalidates its cached verdicts.
      if (row.pageId) {
        if (row.fnVersion !== OCR_FN_VERSION) continue;
      } else if (row.fnVersion !== MERGE_ENTITIES_FN_VERSION) {
        continue;
      }
      if (row.pageId) {
        const existing = pageStepsByPageId.get(row.pageId) ?? {};
        existing[row.stepName] = row.stepOutput;
        pageStepsByPageId.set(row.pageId, existing);
      } else {
        docStepsByName[row.stepName] = row.stepOutput;
      }
    }

    const allOcrResults: (OcrPageResult & {
      extractedFigures?: ExtractedFigure[];
    })[] = allDocPages.map((page) => {
      const newlyProcessed = newResultsMap.get(page.pageId);
      if (newlyProcessed) return newlyProcessed;

      const pageSteps = pageStepsByPageId.get(page.pageId);
      const stage1Out = pageSteps?.[OCR_PAGE_STEP_NAMES.OCR_STAGE_1] as
        | { rawText?: string; parsed?: PartialPageParseResult }
        | undefined;
      const mergeOut = pageSteps?.[OCR_PAGE_STEP_NAMES.OCR_MERGE] as
        | { mergedData?: StructuredPageParseResult }
        | undefined;
      const figuresOut = pageSteps?.[OCR_PAGE_STEP_NAMES.EXTRACT_FIGURES] as
        | { extractedFigures?: ExtractedFigure[] }
        | undefined;

      const cachedMerged = mergeOut?.mergedData;
      const cachedFigures = figuresOut?.extractedFigures;

      return {
        pageNo: page.pageNo,
        pageId: page.pageId,
        fileId: page.fileId,
        rawText: page.ocrText ?? stage1Out?.rawText ?? null,
        status: (page.ocrStatus === "completed" ? "completed" : "failed") as
          | "completed"
          | "failed",
        survivedValidation:
          page.survivedValidation ?? (cachedMerged != null),
        isRelevant: page.isRelevant,
        boundary: cachedMerged?.boundary ?? EMPTY_PAGE_BOUNDARY,
        parsedData: cachedMerged,
        extractedFigures: cachedFigures,
      };
    });

    const pagesMissingParsedData = allOcrResults.filter(
      (r) => r.status === "completed" && r.isRelevant && !r.parsedData,
    );

    if (pagesMissingParsedData.length > 0) {
      logger.info(
        {
          documentId,
          count: pagesMissingParsedData.length,
        },
        "Completed pages lack V1 structured parse data; re-invoking OCR for path-identity extraction.",
      );

      const recovered = await Promise.all(
        pagesMissingParsedData.map((item) =>
          step.invoke(`ocr-page-${item.pageId}`, {
            function: ocrPage,
            data: {
              userId,
              documentId,
              fileId: item.fileId,
              fileName:
                allDocPages.find((p) => p.pageId === item.pageId)?.fileName ??
                "unknown",
              pageId: item.pageId,
              pageNo: item.pageNo,
              storagePath: allDocPages.find((p) => p.pageId === item.pageId)
                ?.storagePath,
            },
          }),
        ),
      );

      recovered.forEach((res, index) => {
        const target = allOcrResults.find(
          (r) => r.pageId === pagesMissingParsedData[index].pageId,
        );
        if (target) {
          Object.assign(target, res);
        }
      });
    }

    // 4. Validate that ALL pages across the entire document succeeded
    const failedPages = allOcrResults.filter(
      (r) =>
        r.status !== "completed" || !r.rawText || r.rawText.trim().length === 0,
    );

    if (failedPages.length > 0) {
      logger.warn(
        {
          documentId,
          totalDocPages: allDocPages.length,
          failedCount: failedPages.length,
          failedPages: failedPages.map((p) => ({
            pageId: p.pageId,
            pageNo: p.pageNo,
          })),
        },
        "Not all pages succeeded OCR. Marking document as failed and halting before merging.",
      );

      await step.run("mark-document-failed-incomplete-pages", async () => {
        await documentRepository.commands.update(db, {
          documentId,
          userId,
          status: "failed",
        });
      });

      throw new OcrPageFailedError(
        failedPages[0].pageId,
        failedPages[0].pageNo,
        `${failedPages.length} out of ${allDocPages.length} pages failed OCR. Merging aborted.`,
      );
    }

    // -----------------------------------------------------------------------
    // STITCH COMPLEXITY PROBE
    // The probe measures how hard this document is and selects the stitch
    // tier. Both are stored on the run artifact; neither changes OCR output.
    // -----------------------------------------------------------------------

    const stitchProbe = await step.run("build-stitch-probe", async () => {
      const files = docData.files.map((file) => file.fileId);
      const profiles = buildPageProfiles({
        files,
        pages: allOcrResults.map((page) => toPageProfileInput(page)),
      });
      const streams = buildStreamInputs(profiles);
      const probe = probeComplexity({
        files,
        pages: profiles.map(toProbePage),
      });
      const issueCandidates = profiles.reduce(
        (total, profile) => total + profile.issues.length,
        0,
      );
      const plan = buildStitchPlan(probe, { issueCandidates });

      try {
        await documentRepository.commands.upsertExtractionStep(db, {
          documentId,
          stepName: MERGE_ENTITIES_STEP_NAMES.STITCH_PROBE,
          fnVersion: MERGE_ENTITIES_FN_VERSION,
          stepInput: { pageCount: profiles.length, files },
          stepOutput: {
            probe,
            plan,
            streams: streams.map((stream) => ({
              streamKey: stream.streamKey,
              fileId: stream.fileId,
              pageNos: stream.pages.map((page) => page.pageNo),
              cutBoundaries: stream.cutBoundaries,
            })),
          },
        });
      } catch (err) {
        log.warn("Failed to persist stitch-probe extraction step", {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      return { probe, plan };
    });

    log.info("Stitch complexity measured.", {
      documentId,
      tier: stitchProbe.plan.tier,
      reasons: stitchProbe.plan.reasons,
    });

    // 5. All pages are successful! Ensure status is merging_questions and merge
    await step.run("mark-document-merging-questions", async () => {
      await documentRepository.commands.update(db, {
        documentId,
        userId,
        status: "merging_questions",
      });
    });

    // Phase 2 prep â€” collect the figures extracted by the ocr-page stage.
    // They are passed INTO the merge so pathless boundary-fragment crops
    // (keyed under the synthetic "@start"/"@end" slots) can be re-bound to
    // the real paths of the items their fragments were merged into.
    const allExtractedFigures: ExtractedFigure[] = [];
    for (const result of allOcrResults) {
      if (result.extractedFigures) {
        allExtractedFigures.push(...result.extractedFigures);
      }
    }

    // -----------------------------------------------------------------------
    // ANSWER-KEY LABEL ADJUDICATION
    // The deterministic normalizer (ocr-page/page-kind) demotes a trailing
    // a-d letter to the answer key whenever the document's own structure
    // proves it: an MCQ parent, an all-annotated file, a solutions page or a
    // numbering stream. Cases with no decisive structural evidence go to ONE
    // small model call, so a real sub-question is never guessed away and a
    // mislabelled solutions page is not left unbound.
    // -----------------------------------------------------------------------
    const answerKeyCases = await step.run(
      "collect-answer-key-ambiguities",
      async () =>
        collectAnswerKeyAmbiguities(
          allOcrResults.map((page) => ({
            fileId: page.fileId,
            pageNo: page.pageNo,
            pageKind: page.parsedData?.pageKind,
            entities: page.parsedData?.entities ?? [],
          })),
        ),
    );

    let answerKeyVerdicts: Map<string, AnswerKeyVerdict> | undefined;
    if (answerKeyCases.length > 0) {
      const cachedAdjudication = docStepsByName[
        MERGE_ENTITIES_STEP_NAMES.ANSWER_KEY_ADJUDICATION
      ] as unknown as AnswerKeyAdjudicationCache | undefined;

      const adjudication =
        cachedAdjudication && Array.isArray(cachedAdjudication.decisions)
          ? cachedAdjudication
          : await step.run("adjudicate-answer-key-labels", async () => {
              const adjudicationLlm = new GeminiLLMService(
                env.GEMINI_API_KEY,
                GeminiModels.GEMINI_3_5_FLASH_LITE,
              );
              const outcome = await adjudicateAnswerKeyLabels(
                adjudicationLlm,
                answerKeyCases,
              );
              try {
                await documentRepository.commands.upsertExtractionStep(db, {
                  documentId,
                  stepName: MERGE_ENTITIES_STEP_NAMES.ANSWER_KEY_ADJUDICATION,
                  fnVersion: MERGE_ENTITIES_FN_VERSION,
                  stepInput: { cases: answerKeyCases.length },
                  stepOutput: outcome.cache as unknown as Record<
                    string,
                    unknown
                  >,
                });
              } catch (err) {
                log.warn("Failed to persist answer-key adjudication step", {
                  error: err instanceof Error ? err.message : String(err),
                });
              }
              return outcome.cache;
            });

      answerKeyVerdicts = new Map(
        adjudication.decisions.map((decision) => [
          decision.key,
          decision.verdict,
        ]),
      );
      log.info("Answer-key label adjudication complete.", {
        documentId,
        cases: answerKeyCases.length,
        decided: answerKeyVerdicts.size,
        failed: adjudication.failed,
      });
    }

    const stitchResult = await step.run("merge-ocr-questions", async () => {
      try {
        const result = mergeOcrResults(
          allOcrResults,
          allExtractedFigures,
          docData.files.map((file) => ({
            fileId: file.fileId,
            fileName: file.filename,
          })),
          { answerKeyVerdicts },
        );
        if (result.warnings.length > 0) {
          log.warn("Stitching produced warnings during merge.", {
            warnings: result.warnings,
          });
        }
        if (result.pairing) {
          log.info("Paper pairing resolved.", {
            documentId,
            pairings: result.pairing.pairings.map((pairing) => ({
              solutionFileId: pairing.solutionFileId,
              questionFileId: pairing.questionFileId,
              reason: pairing.reason,
            })),
            refused: result.pairing.refused,
            solutionFiles: result.pairing.solutionFileIds.length,
            questionFiles: result.pairing.questionFileIds.length,
          });
        }
        if (result.unresolved.length > 0) {
          log.info("Stitching left unresolved entities for the LLM resolver.", {
            unresolved: result.unresolved.length,
          });
        }
        try {
          await documentRepository.commands.upsertExtractionStep(db, {
            documentId,
            stepName: MERGE_ENTITIES_STEP_NAMES.MERGE_QUESTIONS,
            fnVersion: MERGE_ENTITIES_FN_VERSION,
            stepInput: { pageCount: allOcrResults.length },
            stepOutput: {
              questionsCount: result.questions.length,
              unresolvedCount: result.unresolved.length,
              warnings: result.warnings,
              // Paper pairing is the decision that decides WHICH questions a
              // solutions file annotates. Persist it (with refusals) so a
              // mis-attached batch can be diagnosed from the step row alone.
              pairing: result.pairing ?? null,
            },
          });
        } catch (err) {
          log.warn("Failed to persist merge-questions extraction step", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return result;
      } catch (error) {
        log.error("Merge-ocr-questions step failed", {}, error);
        throw error;
      }
    });

    let resolvedQuestions: ResolvedQuestion[] = stitchResult.questions;

    // -----------------------------------------------------------------------
    // RESOLVER PASS â€” send unresolved/incomplete/not-ready entities to an LLM
    // call with neighboring context, and keep whatever it salvages so it is
    // inserted into the database alongside the resolved questions.
    // -----------------------------------------------------------------------
    if (stitchResult.unresolved.length > 0) {
      try {
        const llmService = new GeminiLLMService(
          env.GEMINI_API_KEY,
          GeminiModels.GEMINI_3_5_FLASH_LITE,
        );

        // Keyed by file AND page: page numbers restart per file, so a
        // pageNo-only map would feed the resolver the other paper's page.
        const pageRawTexts = new Map<string, string | null>();
        for (const page of allOcrResults) {
          pageRawTexts.set(rawTextKey(page.fileId, page.pageNo), page.rawText);
        }

        // Neighboring resolved questions in read order for each unresolved id.
        const neighbors = new Map<
          string,
          {
            previousLabel?: string;
            previousText?: string;
            nextLabel?: string;
            nextText?: string;
          }
        >();
        const unresolvedPageIds = new Set(
          stitchResult.unresolved.map((entry) => entry.id),
        );
        void unresolvedPageIds;
        for (const entry of stitchResult.unresolved) {
          const before = resolvedQuestions.filter(
            (q) =>
              q.fileId === entry.fileId &&
              Math.min(...q.pageNos) <= entry.pageNo,
          );
          const previous = before[before.length - 1];
          const after = resolvedQuestions.filter(
            (q) =>
              q.fileId === entry.fileId &&
              Math.min(...q.pageNos) >= entry.pageNo,
          );
          const next = after[0];
          neighbors.set(entry.id, {
            previousLabel: previous?.label,
            previousText: previous?.question,
            nextLabel: next?.label,
            nextText: next?.question,
          });
        }

        const cachedResolverOut = docStepsByName[
          MERGE_ENTITIES_STEP_NAMES.RESOLVER_PASS
        ] as unknown as
          | Awaited<ReturnType<typeof resolveUnresolvedEntities>>
          | undefined;

        const outcome =
          cachedResolverOut && Array.isArray(cachedResolverOut.resolved)
            ? cachedResolverOut
            : await step.run("resolve-unresolved-entities", async () => {
              const res = await resolveUnresolvedEntities(
                llmService,
                stitchResult.unresolved,
                { pageRawTexts, neighbors },
              );
              try {
                await documentRepository.commands.upsertExtractionStep(db, {
                  documentId,
                  stepName: MERGE_ENTITIES_STEP_NAMES.RESOLVER_PASS,
                  fnVersion: MERGE_ENTITIES_FN_VERSION,
                  stepInput: {
                    unresolvedCount: stitchResult.unresolved.length,
                  },
                  stepOutput: res as unknown as Record<string, unknown>,
                });
              } catch (err) {
                log.warn("Failed to persist resolver-pass extraction step", {
                  error: err instanceof Error ? err.message : String(err),
                });
              }
              return res;
            });

        log.info("LLM resolution pass over unresolved entities complete.", {
          documentId,
          unresolved: stitchResult.unresolved.length,
          resolved: outcome.resolved.length,
          discarded: outcome.discarded.length,
          failed: outcome.failed.length,
        });

        resolvedQuestions = [...resolvedQuestions, ...outcome.resolved];
      } catch (error) {
        // Resolver failure must not kill the whole extraction: log and
        // continue with the successfully stitched questions.
        log.error(
          "LLM resolution pass failed; continuing with stitched questions only.",
          {
            documentId,
            error: error instanceof Error ? error.message : String(error),
          },
          error,
        );
      }
    }

    // -----------------------------------------------------------------------
    // CONTEXT PASS â€” every page has been OCR'd, stitched and figure-merged.
    // Questions that still carry `missing_figure` (the diagram may live with
    // the parent stem) or a question-text issue are re-examined with TEXT ONLY:
    // the parent stem, stage-2 figure DESCRIPTIONS and neighbouring questions.
    // The model must state whether a parent figure is required and, for
    // incomplete text, whether the question is now resolved or unresolved.
    // -----------------------------------------------------------------------
    const contextEntries: ContextPassEntry[] = [];
    resolvedQuestions.forEach((question, index) => {
      if ((question.issues?.length ?? 0) === 0) return;

      let previous: ResolvedQuestion | undefined;
      for (let i = index - 1; i >= 0; i -= 1) {
        if (resolvedQuestions[i].fileId === question.fileId) {
          previous = resolvedQuestions[i];
          break;
        }
      }
      let next: ResolvedQuestion | undefined;
      for (let i = index + 1; i < resolvedQuestions.length; i += 1) {
        if (resolvedQuestions[i].fileId === question.fileId) {
          next = resolvedQuestions[i];
          break;
        }
      }

      contextEntries.push({
        id: question.recordKey ?? question.pathKey,
        label: question.label,
        question: question.question,
        options: question.options.map(
          (option) => `${option.key}. ${option.text ?? "(diagram only)"}`,
        ),
        issues: [...(question.issues ?? [])],
        parent: question.parentContext
          ? {
              label: question.parentContext.label,
              question: question.parentContext.question,
              figureDescriptions: question.parentContext.figureDescriptions,
            }
          : undefined,
        figureCandidates: collectParentFigureCandidates(
          question,
          resolvedQuestions,
        ),
        neighbors: [previous, next]
          .filter((neighbor): neighbor is ResolvedQuestion => Boolean(neighbor))
          .map((neighbor) => ({
            role: neighbor === previous ? "previous" : "next",
            label: neighbor.label,
            question: neighbor.question,
            figureDescriptions: neighbor.figureDescriptions ?? [],
          })),
      });
    });

    if (contextEntries.length > 0) {
      try {
        const contextLlm = new GeminiLLMService(
          env.GEMINI_API_KEY,
          GeminiModels.GEMINI_3_5_FLASH_LITE,
        );

        const cachedContextOut = docStepsByName[
          MERGE_ENTITIES_STEP_NAMES.CONTEXT_PASS
        ] as unknown as ContextPassOutcome | undefined;

        const outcome =
          cachedContextOut && Array.isArray(cachedContextOut.verdicts)
            ? cachedContextOut
            : await step.run("review-question-context", async () => {
              const res = await reviewQuestionContext(
                contextLlm,
                contextEntries,
              );
              try {
                await documentRepository.commands.upsertExtractionStep(db, {
                  documentId,
                  stepName: MERGE_ENTITIES_STEP_NAMES.CONTEXT_PASS,
                  fnVersion: MERGE_ENTITIES_FN_VERSION,
                  stepInput: { entriesReviewed: contextEntries.length },
                  stepOutput: res as unknown as Record<string, unknown>,
                });
              } catch (err) {
                log.warn("Failed to persist context-pass extraction step", {
                  error: err instanceof Error ? err.message : String(err),
                });
              }
              return res;
            });

        const application = applyContextPass(resolvedQuestions, outcome.verdicts);

        log.info("Question context pass complete.", {
          documentId,
          ...application,
          failed: outcome.failed.length,
        });
      } catch (error) {
        // The context pass is a refinement: it must never kill a document.
        log.error(
          "Question context pass failed; keeping stitched questions as-is.",
          {
            documentId,
            error: error instanceof Error ? error.message : String(error),
          },
          error,
        );
      }
    }

    log.info("All pages merged and questions resolved successfully.", {
      documentId,
      totalDocPages: allDocPages.length,
      totalResolvedQuestions: resolvedQuestions.length,
    });

    // Phase 2 â€” Map figures extracted by the ocr-page stage onto resolved
    // questions via the canonical path key (pathless fragment crops were
    // already re-bound during the merge).
    //
    // A solutions paper shares its figure scope with the question paper it
    // annotates: the question row is stored under the QUESTION paper's file
    // while its diagram is cropped from the SOLUTIONS file.
    const figureScopes = stitchResult.figureScopes;
    const scopeOf = (fileId: string) => figureScope(fileId, figureScopes);

    const figurePaths = mapExtractedFiguresToQuestions(
      resolvedQuestions,
      allExtractedFigures,
      figureScopes,
    );

    // A question confirmed to depend on its parent's figure owns no crop of
    // its own â€” reuse the parent's already-uploaded diagrams instead of
    // extracting the same region twice.
    for (const question of resolvedQuestions) {
      if (!question.inheritedFigurePathKey) continue;
      const key =
        question.recordKey ?? figureKey(scopeOf(question.fileId), question.pathKey);
      if (figurePaths.has(key)) continue;
      // Inheritance stays inside the question's own paper scope: the parent's
      // path is only unique within that printed paper.
      const inherited = figurePaths.get(
        figureKey(scopeOf(question.fileId), question.inheritedFigurePathKey),
      );
      if (inherited) {
        figurePaths.set(key, {
          ...inherited,
          optionDiagrams: { ...inherited.optionDiagrams },
        });
        continue;
      }
      // The parent may be a stem-only item (never emitted as a question), so
      // it has no entry in the figure map â€” fall back to its crops directly.
      const inheritedFigures = allExtractedFigures.filter(
        (figure) =>
          figure.pathKey === question.inheritedFigurePathKey &&
          figure.figureType === "question" &&
          scopeOf(figure.fileId) === scopeOf(question.fileId),
      );
      if (inheritedFigures.length > 0) {
        figurePaths.set(key, {
          questionDiagram: inheritedFigures
            .map((figure) => figure.storagePath)
            .join(","),
          solutionDiagram: null,
          optionDiagrams: {},
        });
      }
    }

    // Count unique questions that have figures, not map entries. A question
    // can occupy up to two map slots (its recordKey plus a pathKey alias so a
    // child can reuse its parent's crops), so figurePaths.size overcounts.
    // Each question that receives a figure â€” including one that inherits a
    // shared figure from a parent/sibling â€” counts once.
    let questionsWithFigures = 0;
    for (const q of resolvedQuestions) {
      const primaryKey =
        q.recordKey ?? figureKey(scopeOf(q.fileId), q.pathKey);
      if (figurePaths.has(primaryKey)) questionsWithFigures += 1;
    }

    await step.run("record-map-figures-step", async () => {
      try {
        await documentRepository.commands.upsertExtractionStep(db, {
          documentId,
          stepName: MERGE_ENTITIES_STEP_NAMES.MAP_FIGURES,
          fnVersion: MERGE_ENTITIES_FN_VERSION,
          stepInput: {
            totalFigures: allExtractedFigures.length,
            totalQuestions: resolvedQuestions.length,
          },
          stepOutput: {
            questionsWithFigures,
          },
        });
      } catch (err) {
        log.warn("Failed to persist map-figures extraction step", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    if (allExtractedFigures.length > 0) {
      logger.info(
        {
          documentId,
          totalFigures: allExtractedFigures.length,
          questionsWithFigures,
        },
        "Figure paths mapped to resolved questions.",
      );
    } else {
      logger.info(
        { documentId },
        "No figures extracted from any page; skipping figure mapping.",
      );
    }

    if (resolvedQuestions.length === 0) {
      logger.warn(
        { documentId },
        "No valid questions could be resolved from OCR output.",
      );

      await step.run("mark-document-completed-zero-questions", async () => {
        await documentRepository.commands.update(db, {
          documentId,
          userId,
          status: "completed",
        });
      });

      return {
        success: true,
        documentId,
        totalPages: allDocPages.length,
        totalQuestionsSaved: 0,
        message: "No questions found in document.",
      };
    }

    const normalizePassage = (content: string) => content.trim();

    const distinctPassages = Array.from(
      new Set(
        resolvedQuestions
          .map((q) => q.passageContent)
          .filter((p): p is string => Boolean(p?.trim()))
          .map(normalizePassage),
      ),
    );

    const passageMap: Record<string, string> =
      distinctPassages.length > 0
        ? await step.run("create-passages", async () => {
          const results = await questionsRepository.createManyPassages(
            db,
            distinctPassages,
          );

          return Object.fromEntries(
            results.map((result) => [
              normalizePassage(result.content),
              result.id,
            ]),
          );
        })
        : {};

    const saveResult = await step.run("save-questions", async () => {
      try {
        const payload: CreateQuestionItem[] = [];

        for (const q of resolvedQuestions) {
          const questionId = generateUUIDv7();
          const passageContent = q.passageContent?.trim() || null;

          const passageId = passageContent
            ? (passageMap[passageContent] ?? null)
            : null;

          // Figure storage paths mapped during the figure phase
          const diagrams = !q.pathKey.startsWith("resolved:")
            ? (figurePaths.get(
              q.recordKey ?? figureKey(scopeOf(q.fileId), q.pathKey),
            ) ?? figurePaths.get(figureKey(scopeOf(q.fileId), q.pathKey)))
            : undefined;

          // No invented text: an empty question stem is persisted as NULL.
          const questionText = q.question.trim();

          // Option diagrams come from the cropped figure paths; option text
          // stays null when absent (never "").
          // The database stores A-D only: renumber in print order and keep
          // each option's diagram bound to the option it belongs to.
          const canonical = canonicalizeOptions(
            q.options.map((opt) => ({
              key: opt.key as OptionSlot,
              text: opt.text ?? null,
              diagram: diagrams?.optionDiagrams[opt.key] ?? null,
            })),
            q.correctOption,
          );
          const options: QuestionOptionData[] = canonical.options;

          // Readiness is derived once here, from the row that is actually
          // saved (option diagrams are bound by now). Both columns come from
          // this one call, so an unready row always carries a reason.
          const readiness = buildReadiness(
            {
              question: questionText || null,
              questionFigureCount: q.questionFigures?.length ?? 0,
              questionTextIncomplete: hasQuestionTextIssue(q.issues),
              hasOptions: options.length > 0 || canonical.correctOption != null,
              optionCount: options.length,
              completeOptionCount: options.filter(
                (option) =>
                  Boolean(option.text?.trim()) || Boolean(option.diagram),
              ).length,
              solution: q.solution ?? null,
              solutionTextIncomplete: hasSolutionTextIssue(q.issues),
              answerKey: canonical.correctOption,
              answerValue: q.answerValue ?? null,
            },
            deriveFigureFailureReason({ figureNotFound: q.figureNotFound }),
          );

          if (q.needsReview) {
            logger.info(
              {
                documentId,
                label: q.label,
                reasons: q.reviewReasons,
              },
              "Inserting a needs-review question (resolver-recovered or ambiguous stitching).",
            );
          }

          payload.push({
            id: questionId,
            chapterId: null,
            passageId,

            fileId: q.fileId,
            question: questionText || null,
            options,
            correctOption: canonical.correctOption,
            marks: q.marks,

            questionDiagram: diagrams?.questionDiagram ?? null,
            hint: q.hint ?? null,
            solution: q.solution ?? null,
            solutionDiagram: diagrams?.solutionDiagram ?? null,
            failureReasons: readiness.failureReasons,
            isReady: readiness.isReady,
          });
        }

        const inserted = await questionsRepository.createMany(db, payload);

        return {
          savedCount: inserted.length,
          insertedQuestions: inserted.map((q, idx) => ({
            id: q.id,
            question: q.question,
            options: q.options as Array<{
              key: string;
              text: string | null;
              diagram: string | null;
            }>,
            subject: resolvedQuestions[idx]?.subject || null,
            passageContent: resolvedQuestions[idx]?.passageContent || null,
          })),
        };
      } catch (err) {
        log.error(
          "Failed to save resolved questions to database.",
          {
            documentId,
            error: err instanceof Error ? err.message : String(err),
          },
          err,
        );

        throw new QuestionPersistError(
          `Failed to persist questions to database: ${err instanceof Error ? err.message : String(err)
          }`,
          err,
        );
      }
    });

    await step.run("mark-document-completed", async () => {
      await documentRepository.commands.update(db, {
        documentId,
        userId,
        status: "completed",
      });
    });

    return {
      success: true,
      documentId,
      totalPages: allDocPages.length,
      totalQuestionsSaved: saveResult.savedCount,
      message: `${saveResult.savedCount} questions saved successfully.`,
    };
  },
);

// Keep the merge error type exported for callers that wrap merging steps.
export { QuestionMergeError };



