import type { ExtractedFigure } from "../ocr-page/types";
import { boxesOverlap } from "../ocr-page/crop-region";
import type { ResolvedQuestion } from "./types";

/**
 * Diagram storage paths resolved for a single question. The questions table
 * stores them as comma-separated TEXT â€” never an array.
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
 * SCOPE-SCOPED figure key. A printed path is only unique INSIDE one printed
 * paper: a document holds several files (e.g. a questions paper and its
 * solutions paper, or two different year papers), and each file numbers its
 * questions from 1 again. Keying by `pathKey` alone makes "3" of one paper and
 * "3" of another the same key, which is how one crop ended up on two
 * questions.
 *
 * The scope is normally the file id, but a solutions paper forms ONE scope
 * with the question paper it annotates (the pairing step decides this). A
 * printed question is stored under its question paper's file, while its
 * diagram may be cropped from the solutions paper â€” both must resolve to the
 * same scope, while a different pair's "3" stays a different key.
 */
export function figureKey(scopeId: string, pathKey: string): string {
  return `${scopeId}::${pathKey}`;
}

/**
 * fileId â†’ scope id for files that share their printed paths.
 *
 * A key may also be `fileId::pathKey`: an unpaired solutions page can attach
 * its entries to MORE THAN ONE question file (a solutions page spanning two
 * uploaded question images), so its figure scope is per printed path.
 */
export type FigureScopes = Record<string, string> | undefined;

/**
 * Resolves a file's figure scope (its paired question paper, else itself).
 * A `fileId::pathKey` entry, when present, wins over the file-wide entry.
 */
export function figureScope(
  fileId: string,
  scopes?: FigureScopes,
  pathKey?: string,
): string {
  if (pathKey !== undefined) {
    const scoped = scopes?.[`${fileId}::${pathKey}`];
    if (scoped !== undefined) return scoped;
  }
  return scopes?.[fileId] ?? fileId;
}

/**
 * How far a figure's page may sit from the pages a question was read on when
 * the figure was NOT printed on one of them (a stem split across a page break
 * whose diagram landed just before/after the text). Deliberately tight: a
 * figure further away than this belongs to another numbering stream of the
 * same file (a content rift), not to this question.
 */
const ADJACENT_PAGE_WINDOW = 1;

function sameDomain(
  figure: ExtractedFigure,
  question: ResolvedQuestion,
): boolean {
  // Domain segments are numbered PER FILE, so a crop from a paired solutions
  // paper has no comparable domain with the question paper's item. The pairing
  // itself is the cross-file guard; only same-file attribution needs domains.
  if (figure.fileId !== question.fileId) return true;
  return (
    figure.domainId === undefined ||
    question.domainId === undefined ||
    figure.domainId === question.domainId
  );
}

function isNearPage(pageNos: number[], pageNo: number): boolean {
  return pageNos.some((own) => Math.abs(own - pageNo) <= ADJACENT_PAGE_WINDOW);
}

/**
 * V1: maps already-extracted figures (cropped and uploaded by the ocr-page
 * stage) onto resolved questions.
 *
 * Figures are attributed ONLY within the printed paper they were cropped from.
 * A paper is normally one file, but a solutions paper and the question paper
 * it annotates form ONE scope (`fileScopes`): the resolved question is stored
 * under the question paper's file while its diagram is cropped from the
 * solutions file. That pairing is deterministic and one-to-one, so a crop from
 * paper A can never reach paper B's identical printed path.
 *
 * Every crop is also consumed at most once, so a figure can never be assigned
 * to two questions.
 *
 * Matching priority per question:
 *   1. same scope + same pathKey + (same file: a page the question actually
 *      spans / paired file: any page, because numbering restarts per file),
 *   2. same file + same pathKey + a page within ADJACENT_PAGE_WINDOW of the
 *      question's pages (entity split across a page break, or the diagram
 *      pushed onto the facing page).
 * Figures of unmatched pathKeys are ignored (logged upstream).
 */
export function mapExtractedFiguresToQuestions(
  resolvedQuestions: ResolvedQuestion[],
  allExtractedFigures: ExtractedFigure[],
  fileScopes?: FigureScopes,
): Map<string, QuestionDiagramPaths> {
  const result = new Map<string, QuestionDiagramPaths>();
  if (allExtractedFigures.length === 0) return result;

  const scopeOf = (fileId: string) => figureScope(fileId, fileScopes);

  const figuresByKey = new Map<string, ExtractedFigure[]>();
  for (const fig of allExtractedFigures) {
    const key = figureKey(
      figureScope(fig.fileId, fileScopes, fig.pathKey),
      fig.pathKey,
    );
    const group = figuresByKey.get(key) ?? [];
    group.push(fig);
    figuresByKey.set(key, group);
  }

  // A crop is taken by at most ONE question: this is what guarantees a figure
  // printed once never appears on two rows.
  const consumed = new Set<ExtractedFigure>();

  const assign = (
    question: ResolvedQuestion,
    figures: ExtractedFigure[],
  ): void => {
    const taken = takeFigures(question, figures, consumed);
    const key = question.recordKey ?? figureKey(scopeOf(question.fileId), question.pathKey);
    result.set(key, taken);
    // Scope-qualified alias so a child question can reuse its parent STEM's
    // crops (see func.ts) without ever reaching into another paper's crops.
    const alias = figureKey(scopeOf(question.fileId), question.pathKey);
    if (!result.has(alias)) result.set(alias, taken);
  };

  // Pass 1: same path within the question's scope. Same-file crops must also
  // land on a page the question spans (and in its domain segment); a crop from
  // the PAIRED solutions paper cannot be page-compared at all â€” page numbers
  // restart per file â€” so the pairing alone vouches for it.
  for (const q of resolvedQuestions) {
    if (q.pathKey.startsWith("resolved:")) continue;
    const candidates = (
      figuresByKey.get(figureKey(scopeOf(q.fileId), q.pathKey)) ?? []
    ).filter(
      (fig) =>
        !consumed.has(fig) &&
        sameDomain(fig, q) &&
        (fig.fileId !== q.fileId || q.pageNos.includes(fig.pageNo)),
    );
    if (candidates.length > 0) assign(q, candidates);
  }

  // Pass 2: the figure sits on a page neighbouring the question's own pages
  // (split entity / diagram on the facing page) â€” still the same file.
  for (const q of resolvedQuestions) {
    if (q.pathKey.startsWith("resolved:")) continue;
    const key = q.recordKey ?? figureKey(scopeOf(q.fileId), q.pathKey);
    if (result.has(key)) continue;
    const candidates = (
      figuresByKey.get(figureKey(scopeOf(q.fileId), q.pathKey)) ?? []
    ).filter(
      (fig) =>
        !consumed.has(fig) &&
        fig.fileId === q.fileId &&
        isNearPage(q.pageNos, fig.pageNo) &&
        sameDomain(fig, q),
    );
    if (candidates.length > 0) assign(q, candidates);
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
  // A question/solution can print MULTIPLE diagrams â€” every figure is kept,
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



