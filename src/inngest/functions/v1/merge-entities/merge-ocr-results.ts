/**
 * V1 merge orchestrator.
 *
 * The heavy lifting lives in ./resolve-entities (pure). This module keeps
 * the historical entry point (`mergeOcrResults`) and adds defensive
 * normalization of incoming page results.
 *
 * `figures` (optional) are the page crops keyed by pathKey. The stitcher
 * re-binds the crops of PATHLESS boundary fragments (keyed under the
 * synthetic "@start"/"@end" slots) to the paired item's real path â€” the
 * binding is only known after fragments are merged into their items.
 *
 * BEFORE resolving, the pages pass through the answer-key path normalizer
 * (ocr-page/page-kind): a solutions entry printed as "21(a)" carries its
 * answer key in the trailing letter, and that letter must not survive as a
 * path segment â€” otherwise the solution can never bind to question 21.
 *
 * Cases the normalizer cannot decide from structure are returned as
 * `ambiguous`; the merge orchestrator adjudicates them with a small model call
 * and passes the verdicts back in `options.answerKeyVerdicts`.
 */
import type { OcrPageResult } from "../ocr-page/types";
import type { StructuredPageParseResult } from "../ocr-page/super-schema";
import type { ExtractedFigure } from "../ocr-page/extract-figures";
import {
  planAnswerKeyPathRenames,
  renamePagePaths,
  type AnswerKeyVerdict,
} from "../ocr-page/page-kind";
import { pathKey } from "../ocr-page/path-utils";
import { resolveEntities } from "./resolve-entities";
import type { StitchResult } from "./types";

/**
 * Merges per-page OCR results into resolved questions + unresolved entities.
 * Raises no errors for stitching ambiguity â€” ambiguity is surfaced as
 * `unresolved` entries and logged warnings so the LLM resolver can salvage
 * them; structural failures (schema mismatches) are already non-retriable
 * errors raised upstream during the page OCR stage.
 */
export interface MergeOcrOptions {
  /** Model verdicts for the ambiguous answer-key cases (key -> verdict). */
  answerKeyVerdicts?: Map<string, AnswerKeyVerdict>;
}

export function mergeOcrResults(
  pages: OcrPageResult[],
  figures?: ExtractedFigure[],
  files?: Array<{ fileId: string; fileName?: string | null }>,
  options?: MergeOcrOptions,
): StitchResult {
  const normalized = pages.map((page) => ({
    pageNo: page.pageNo,
    pageId: page.pageId,
    fileId: page.fileId,
    rawText: page.rawText,
    status: page.status,
    survivedValidation: page.survivedValidation,
    isRelevant: page.isRelevant,
    boundary: page.boundary,
    parsedData: page.parsedData as StructuredPageParseResult | undefined,
  }));

  // Answer-key letters are demoted from `path` to `answerKey` here, once for
  // the whole document, because the decision depends on the numbering pattern
  // across pages and files (see ocr-page/page-kind).
  const plan = planAnswerKeyPathRenames(
    normalized.map((page) => ({
      fileId: page.fileId,
      pageNo: page.pageNo,
      pageKind: page.parsedData?.pageKind,
      entities: page.parsedData?.entities ?? [],
    })),
    { verdicts: options?.answerKeyVerdicts },
  );

  const withRenamedPaths =
    plan.renames.size === 0
      ? normalized
      : normalized.map((page) =>
          page.parsedData
            ? { ...page, parsedData: renamePagePaths(page.parsedData, plan) }
            : page,
        );

  if (plan.demoted > 0) {
    console.warn(
      `[V1-stitch] Normalized ${plan.demoted} solution path(s) that carried an answer key as a path segment (e.g. 21(a) -> 21 with key A).`,
    );
  }
  if (plan.ambiguous.length > 0 && !options?.answerKeyVerdicts) {
    console.warn(
      `[V1-stitch] ${plan.ambiguous.length} lettered path(s) had no decisive evidence and keep their printed labels (e.g. ${plan.ambiguous[0].key}).`,
    );
  }

  // Crops were keyed at extraction time, BEFORE this rename. A solution figure
  // printed next to "21(a)" must move to path ["21"] with its caption, or it
  // can never bind to question 21. The rewrite is scoped by the file that
  // actually printed the demoted path: the plan is document-wide, but a crop
  // belongs to one file and must never follow another paper's rename.
  const renamedKeysByFile = new Map<string, Set<string>>();
  for (const page of normalized) {
    for (const entity of page.parsedData?.entities ?? []) {
      const key = pathKey(entity.path);
      if (!plan.renames.has(key)) continue;
      const keys = renamedKeysByFile.get(page.fileId) ?? new Set<string>();
      keys.add(key);
      renamedKeysByFile.set(page.fileId, keys);
    }
  }
  if (figures && plan.renames.size > 0) {
    for (const fig of figures) {
      if (!renamedKeysByFile.get(fig.fileId)?.has(fig.pathKey)) continue;
      const renamed = plan.renames.get(fig.pathKey);
      if (!renamed) continue;
      fig.pathKey = pathKey(renamed);
      fig.path = [...renamed];
    }
  }

  const result = resolveEntities({
    pages: withRenamedPaths,
    figures,
    files,
  });

  return plan.warnings.length > 0
    ? { ...result, warnings: [...plan.warnings, ...result.warnings] }
    : result;
}



