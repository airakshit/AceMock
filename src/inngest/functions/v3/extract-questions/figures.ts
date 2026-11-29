import type { ExtractedFigure } from "../ocr-page/types";
import { boxesOverlap } from "../ocr-page/crop-region";
import type { ResolvedQuestion } from "./types";

/**
 * Diagram storage paths resolved for a single question. The questions table
 * stores them as comma-separated TEXT — never an array.
 */
export interface QuestionDiagramPaths {
  /** Comma-separated storage paths of the cropped question-stem diagrams (first-match order). */
  questionDiagram: string | null;
  /** Comma-separated storage paths of the cropped solution diagrams (first-match order). */
  solutionDiagram: string | null;
  /** Storage paths of per-option diagrams, keyed by option letter. */
  optionDiagrams: Partial<Record<"A" | "B" | "C" | "D", string>>;
}

/**
 * V3: maps already-extracted figures (cropped and uploaded by the ocr-page
 * stage) onto resolved questions via the canonical PATH KEY.
 *
 * Matching priority per question:
 *   1. pathKey + the question's own file + a page the figure was extracted
 *      from that this question actually spans (handles section-scoped path
 *      reprints),
 *   2. pathKey alone, preferring the question's file (cross-page entities,
 *      with a cross-file fallback for questions that continue across the
 *      file boundary).
 * Figures of unmatched pathKeys are ignored (logged upstream).
 */
export function mapExtractedFiguresToQuestions(
  resolvedQuestions: ResolvedQuestion[],
  allExtractedFigures: ExtractedFigure[],
): Map<string, QuestionDiagramPaths> {
  const result = new Map<string, QuestionDiagramPaths>();
  if (allExtractedFigures.length === 0) return result;

  const figuresByKey = new Map<string, ExtractedFigure[]>();
  for (const fig of allExtractedFigures) {
    const group = figuresByKey.get(fig.pathKey) ?? [];
    group.push(fig);
    figuresByKey.set(fig.pathKey, group);
  }

  const consumed = new Set<ExtractedFigure>();

  // Pass 1: strict match — pathKey, SAME file, domain segment, AND page overlap.
  // Page numbers restart per file, so a fileId check is what prevents figures
  // from one file bleeding onto same-numbered questions of another file.
  // domainId matching ensures questions across content rifts never cross-attach.
  for (const q of resolvedQuestions) {
    if (q.pathKey.startsWith("resolved:")) continue;
    const candidates = (figuresByKey.get(q.pathKey) ?? []).filter(
      (fig) =>
        !consumed.has(fig) &&
        fig.fileId === q.fileId &&
        q.pageNos.includes(fig.pageNo) &&
        (fig.domainId === undefined ||
          q.domainId === undefined ||
          fig.domainId === q.domainId),
    );
    if (candidates.length > 0) {
      const taken = takeFigures(q, candidates, consumed);
      const key = q.recordKey ?? q.pathKey;
      result.set(key, taken);
      if (!result.has(q.pathKey)) {
        result.set(q.pathKey, taken);
      }
    }
  }

  // Pass 2: pathKey + domain segment match (figures from adjacent pages of a split entity).
  // Prefer figures from the question's own file; only fall back to another
  // file's figures when the question genuinely continues across the file
  // boundary and nothing same-file is left.
  for (const q of resolvedQuestions) {
    const key = q.recordKey ?? q.pathKey;
    if (result.has(key)) continue;
    const pool = (figuresByKey.get(q.pathKey) ?? []).filter(
      (fig) =>
        !consumed.has(fig) &&
        (fig.domainId === undefined ||
          q.domainId === undefined ||
          fig.domainId === q.domainId),
    );
    const candidates =
      pool.filter((fig) => fig.fileId === q.fileId).length > 0
        ? pool.filter((fig) => fig.fileId === q.fileId)
        : pool;
    if (candidates.length > 0) {
      const taken = takeFigures(q, candidates, consumed);
      result.set(key, taken);
      if (!result.has(q.pathKey)) {
        result.set(q.pathKey, taken);
      }
    }
  }

  return result;
}

function takeFigures(
  _q: ResolvedQuestion,
  figures: ExtractedFigure[],
  consumed: Set<ExtractedFigure>,
): QuestionDiagramPaths {
  const paths: QuestionDiagramPaths = {
    questionDiagram: null,
    solutionDiagram: null,
    optionDiagrams: {},
  };
  // A question/solution can print MULTIPLE diagrams — every figure is kept,
  // joined with commas into the TEXT column (never an array).
  const questionPaths: string[] = [];
  const solutionPaths: string[] = [];
  const keptQuestionFigs: ExtractedFigure[] = [];
  const keptSolutionFigs: ExtractedFigure[] = [];

  const isDuplicateFigure = (
    kept: ExtractedFigure[],
    candidate: ExtractedFigure,
  ): boolean =>
    kept.some(
      (existing) =>
        existing.storagePath === candidate.storagePath ||
        (existing.fileId === candidate.fileId &&
          existing.pageNo === candidate.pageNo &&
          existing.bbox &&
          candidate.bbox &&
          boxesOverlap(existing.bbox, candidate.bbox)),
    );

  for (const fig of figures) {
    consumed.add(fig);
    switch (fig.figureType) {
      case "question":
        if (!isDuplicateFigure(keptQuestionFigs, fig)) {
          keptQuestionFigs.push(fig);
          questionPaths.push(fig.storagePath);
        }
        break;
      case "solution":
        if (!isDuplicateFigure(keptSolutionFigs, fig)) {
          keptSolutionFigs.push(fig);
          solutionPaths.push(fig.storagePath);
        }
        break;
      case "option":
        if (fig.optionKey && !paths.optionDiagrams[fig.optionKey]) {
          paths.optionDiagrams[fig.optionKey] = fig.storagePath;
        }
        break;
    }
  }

  paths.questionDiagram =
    questionPaths.length > 0 ? questionPaths.join(",") : null;
  paths.solutionDiagram =
    solutionPaths.length > 0 ? solutionPaths.join(",") : null;

  return paths;
}
