/**
 * PAGE KIND + ANSWER-KEY PATH NORMALIZATION.
 *
 * Solutions papers print their entries as `<serial><answerKey><working>`:
 *
 *   1(a) ...      2(b) ...      4(a) ...      19.c <working>
 *
 * The trailing letter is the CORRECT OPTION of that question, not a path
 * segment. A model that reads it as a segment emits path ["19","c"], which no
 * question paper ever prints, so the solution can never bind to question 19 and
 * survives as a duplicated, solution-only row (or vanishes entirely).
 *
 * The OCR prompt teaches the distinction, but prompts are advisory. This module
 * is the deterministic guard behind them and it is deliberately EVIDENCE-FIRST:
 * every rule below is a property of the document's own structure, so a single
 * wrong `pageKind`, a single missing neighbour or a model that transcribed the
 * working into `question.text` cannot defeat all of them at once.
 *
 * KEEP rules (each one protects a genuine sub-question):
 *  K1. SERIES â€” the same parent prints TWO OR MORE distinct a-d letters
 *      ("1(a)", "1(b)"). That is a sub-question series; nothing is renamed.
 *  K2. PRINTED AS A QUESTION â€” some OTHER entity in the document prints
 *      question content (a stem or options) at the exact lettered path. The
 *      question paper really asks "19(c)"; the answer letter is a label.
 *
 * DEMOTE rules (each one is independent positive evidence that the trailing
 * letter is an answer key):
 *  D1. MCQ PARENT â€” the parent path prints options somewhere in the document.
 *      An A-D multiple-choice question has no a-d sub-questions; a letter under
 *      it can only be the key. This is the strongest, content-independent rule
 *      and it survives a wrong page kind, missing neighbours and text filed in
 *      the wrong field.
 *  D2. SOLUTIONS PAGE â€” the page's own kind says it is an answer/solutions
 *      page. On a page that prints both questions and solutions, the kind only
 *      counts when at least two distinct serials are annotated (a lone entry
 *      next to its own question is ambiguous).
 *  D3. ANSWER-SUFFIX FILE â€” at least two entries of the file carry a trailing
 *      letter and more entries do so than print a bare serial. The whole file
 *      annotates answers ("17.a 18.b 19.c 20.a"); a model that mislabelled the
 *      page as "questions" cannot hide that shape.
 *  D4. NUMBERING STREAM â€” at least two neighbouring serials one level above
 *      the entry exist in the same file, compared on the STRIPPED stream so
 *      "17.a 18.b 19.c" still counts as 17, 18, 20 around 19.
 *
 * Anything that none of these decides is AMBIGUOUS. It is returned, not
 * guessed: the merge stage sends those cases to a small model call
 * (`merge-entities/answer-key-adjudicator.ts`) whose verdict is applied here.
 * Without a verdict an ambiguous case keeps its printed path â€” never a silent
 * rewrite of a possible real sub-question.
 *
 * Everything here is pure: same pages in, same renames out.
 */
import type { PageKind, PageKindList } from "./partial-schemas";
export type { PageKindList };
import { canonicalizeSegment, pathKey } from "./path-utils";
import type { StructuredPageParseResult, SuperEntity } from "./super-schema";

/** Structural subset shared by stage-1 entities and merged entities. */
export interface PageKindEntity {
  path?: string[];
  question?: { text?: string } | null;
  solution?: { text?: string; answerValue?: string | number } | null;
  options?: unknown;
  answerKey?: string;
  /** Carried by real entities; ignored here, kept so literals type-check. */
  issues?: unknown;
}

const ANSWER_KEY_LETTER = /^[a-d]$/i;
const ARABIC_SERIAL = /^\d+$/;
/**
 * One segment holding BOTH the serial and the key, as the printer wrote it:
 * "19.c", "19)c", "19-c", "19: c". A separator is required: a bare "19c"
 * can also be a sub-part label, and is left alone.
 */
const FUSED_SERIAL_LETTER = /^(\d+)\s*[.\-:)]+\s*([a-d])$/i;

/** Pages whose content is answers, not questions. */
export function isSolutionsPageKind(kind?: PageKindList | null): boolean {
  return kind?.some((k) => k === "solutions" || k === "answer_key") ?? false;
}

/** Pages where a trailing letter may be an answer key rather than a label. */
export function pageKindAllowsAnswerKeySuffixes(
  kind?: PageKindList | null,
): boolean {
  return isSolutionsPageKind(kind);
}

/**
 * Derives the page kind from the page's content. Used when the model omitted
 * `pageKind` (older cached pages, non-compliant output) so the normalization
 * still sees the page's real shape instead of a null.
 *
 * Returns an ARRAY: a page printing both questions and solutions is
 * ["questions","solutions"] (replacing the old "mixed").
 */
export function inferPageKind(
  entities: readonly PageKindEntity[],
): PageKind[] {
  let withQuestion = 0;
  let withSolution = 0;
  let answerRowsOnly = 0;
  let contentEntities = 0;

  for (const entity of entities) {
    const hasQuestion =
      Boolean(entity.question?.text?.trim()) || entity.options != null;
    const hasSolution = Boolean(entity.solution?.text?.trim());
    const hasAnswer =
      entity.answerKey !== undefined ||
      entity.solution?.answerValue !== undefined;
    if (!hasQuestion && !hasSolution && !hasAnswer) continue;
    contentEntities += 1;
    if (hasQuestion) withQuestion += 1;
    if (hasSolution) withSolution += 1;
    if (!hasQuestion && !hasSolution && hasAnswer) answerRowsOnly += 1;
  }

  const kinds: PageKind[] = [];
  if (contentEntities === 0) {
    kinds.push("other");
    return kinds;
  }
  if (withQuestion > 0) kinds.push("questions");
  if (withSolution > 0) kinds.push("solutions");
  if (answerRowsOnly > 0 && kinds.length === 0) kinds.push("answer_key");
  if (kinds.length === 0) kinds.push("other");
  return kinds;
}

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

interface AnswerKeyCandidate {
  /** Canonical key of the printed path, e.g. '["19","c"]'. */
  key: string;
  /** Path the entry really belongs to, preserving the printed labels. */
  prefix: string[];
  /** Canonical segments of `prefix` (identity of the numbering stream). */
  prefixSegments: string[];
  /** The answer key letter, uppercase. */
  letter: "A" | "B" | "C" | "D";
  /** Canonical key of the serial, e.g. '["19"]'. */
  parentKey: string;
}

/** Non-empty printed segments of a path, in order (same view as `pathKey`). */
function printedSegments(path: readonly string[] | null | undefined): string[] {
  return (path ?? []).filter(
    (segment): segment is string =>
      typeof segment === "string" && canonicalizeSegment(segment) !== "",
  );
}

/** Canonical segments, decoration stripped â€” the matching view. */
function canonicalSegments(
  path: readonly string[] | null | undefined,
): string[] {
  return printedSegments(path).map(canonicalizeSegment);
}

/**
 * A solutions entry shaped `<serial><letter><working/answer>`, or null.
 *
 * Options on the entity disqualify it: a page that prints its own options is
 * question content, and `pageKind`/`parentKey` evidence must never rewrite a
 * real question. Everything else is accepted, including the shape where the
 * model transcribed the working into `question.text` instead of `solution.text`
 * â€” that misfiling used to hide the entry from this guard completely.
 *
 * The path is canonicalized before it is judged, so a printer's decoration
 * ("19.", "(19)", "(c)", "C.") never hides an answer key. The serial may sit
 * under a section prefix, which is kept in `prefix` so the rename lands on the
 * same section.
 */
function toAnswerKeyCandidate(
  entity: PageKindEntity,
): AnswerKeyCandidate | null {
  const printed = printedSegments(entity.path);
  if (printed.length === 0) return null;
  if (entity.options != null) return null;
  const canonical = printed.map(canonicalizeSegment);

  // Two shapes reach here: the label chain already split the serial and the
  // letter (["19","c"]), or the model kept the printed token whole
  // (["19.c"] / ["19)c"]). Both must be recognized â€” the second one used to
  // bypass this guard entirely.
  let serial: string | undefined = canonical[canonical.length - 2];
  let letter: string | undefined = canonical[canonical.length - 1];
  let prefix = printed.slice(0, -1);
  const split =
    serial !== undefined &&
    ARABIC_SERIAL.test(serial) &&
    ANSWER_KEY_LETTER.test(letter);
  if (!split) {
    const fused = FUSED_SERIAL_LETTER.exec(canonical[canonical.length - 1]);
    if (!fused) return null;
    serial = fused[1];
    letter = fused[2];
    prefix = [...printed.slice(0, -1), fused[1]];
  }
  if (!serial || !ARABIC_SERIAL.test(serial)) return null;
  if (!letter || !ANSWER_KEY_LETTER.test(letter)) return null;

  const hasSolutionBody =
    Boolean(entity.solution?.text?.trim()) ||
    entity.solution?.answerValue !== undefined ||
    entity.answerKey !== undefined;
  const hasQuestionBody = Boolean(entity.question?.text?.trim());
  if (!hasSolutionBody && !hasQuestionBody) return null;

  return {
    key: pathKey(printed),
    prefix,
    prefixSegments: prefix.map(canonicalizeSegment),
    letter: letter.toUpperCase() as "A" | "B" | "C" | "D",
    parentKey: pathKey(prefix),
  };
}

/** `<serial><letter>` in one printed segment, or at the tail of a chain. */
function splitPrintedSuffix(
  segments: readonly string[],
): { stem: string[]; letter: string } | null {
  if (segments.length === 0) return null;
  const last = segments[segments.length - 1];
  if (segments.length >= 2) {
    const serial = segments[segments.length - 2];
    if (ARABIC_SERIAL.test(serial) && ANSWER_KEY_LETTER.test(last)) {
      return { stem: [...segments.slice(0, -1)], letter: last };
    }
  }
  const fused = FUSED_SERIAL_LETTER.exec(last);
  if (fused) {
    return { stem: [...segments.slice(0, -1), fused[1]], letter: fused[2] };
  }
  return null;
}

/** The path with a trailing single a-d letter dropped, or the path itself. */
function strippedStream(segments: readonly string[]): string[] {
  return splitPrintedSuffix(segments)?.stem ?? [...segments];
}

// ---------------------------------------------------------------------------
// Document index (all evidence is document-wide on purpose: a serial's parts
// and its key can be split across pages and across paired files)
// ---------------------------------------------------------------------------

interface DocumentIndex {
  /** Every printed path of a file, canonical segments. */
  pathsByFile: Map<string, string[][]>;
  /** Canonical keys of paths that print answer options (any file). */
  optionPathKeys: Set<string>;
  /** The same, scoped to the file that printed them. */
  optionPathKeysByFile: Map<string, Set<string>>;
  /** Files that print at least one answer option somewhere. */
  filesWithOptions: Set<string>;
  /** Canonical keys of paths whose entity is question content (not a key). */
  questionPathKeys: Set<string>;
  /** Files whose entries are answer annotations ("17.a 18.b 19.c"). */
  fileAnnotatesAnswers: Map<string, boolean>;
}

interface CandidateOnPage extends AnswerKeyCandidate {
  fileId: string;
  pageNo: number;
  pageKind: PageKindList | null;
  path: string[];
  contentPreview: string;
  neighbours: Array<{ path: string; preview: string }>;
}

function textPreview(...values: Array<string | null | undefined>): string {
  const text = values.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  return text.length > 240 ? `${text.slice(0, 240)}â€¦` : text;
}

function entityPreview(entity: PageKindEntity): string {
  return textPreview(entity.question?.text, entity.solution?.text);
}

/**
 * Builds the document-wide evidence. Candidate keys are collected first so
 * K2 ("printed as a question") can never be satisfied by the candidate itself:
 * a solutions entry whose working was transcribed into `question.text` must
 * not count as the question paper asking for that path.
 */
function buildDocumentIndex(pages: readonly AnswerKeyPage[]): DocumentIndex {
  const pathsByFile = new Map<string, string[][]>();
  const optionPathKeys = new Set<string>();
  const optionPathKeysByFile = new Map<string, Set<string>>();
  const filesWithOptions = new Set<string>();
  const candidateKeys = new Set<string>();

  for (const page of pages) {
    const paths = pathsByFile.get(page.fileId) ?? [];
    for (const entity of page.entities) {
      const segments = canonicalSegments(entity.path);
      if (segments.length > 0) paths.push(segments);
      if (entity.options != null) {
        const key = pathKey(entity.path);
        optionPathKeys.add(key);
        const scoped = optionPathKeysByFile.get(page.fileId) ?? new Set<string>();
        scoped.add(key);
        optionPathKeysByFile.set(page.fileId, scoped);
        filesWithOptions.add(page.fileId);
      }
      if (toAnswerKeyCandidate(entity)) candidateKeys.add(pathKey(entity.path));
    }
    pathsByFile.set(page.fileId, paths);
  }

  const questionPathKeys = new Set<string>();
  for (const page of pages) {
    for (const entity of page.entities) {
      const key = pathKey(entity.path);
      if (candidateKeys.has(key)) continue;
      if (entity.solution?.text?.trim()) continue;
      if (entity.solution?.answerValue !== undefined) continue;
      if (entity.answerKey !== undefined && !entity.question?.text?.trim()) {
        continue;
      }
      if (entity.options != null || entity.question?.text?.trim()) {
        questionPathKeys.add(key);
      }
    }
  }

  const fileAnnotatesAnswers = new Map<string, boolean>();
  for (const [fileId, paths] of pathsByFile) {
    const letteredStems = new Set<string>();
    const bareSerials = new Set<string>();
    for (const segments of paths) {
      if (segments.length === 0) continue;
      const split = splitPrintedSuffix(segments);
      if (split) {
        letteredStems.add(pathKey(split.stem));
        continue;
      }
      if (ARABIC_SERIAL.test(segments[segments.length - 1])) {
        bareSerials.add(pathKey(segments));
      }
    }
    fileAnnotatesAnswers.set(
      fileId,
      letteredStems.size >= 2 && letteredStems.size > bareSerials.size,
    );
  }

  return {
    pathsByFile,
    optionPathKeys,
    optionPathKeysByFile,
    filesWithOptions,
    questionPathKeys,
    fileAnnotatesAnswers,
  };
}

/**
 * True when the candidate's PARENT prints A-D options. A file that prints its
 * own options is judged only on its own paper (two unrelated question papers
 * must not lend each other evidence); a file with no options at all â€” the
 * solutions/hints paper â€” may borrow the paired question paper's evidence.
 */
function parentPrintsOptions(
  parentKey: string,
  fileId: string,
  index: DocumentIndex,
): boolean {
  if (index.optionPathKeysByFile.get(fileId)?.has(parentKey)) return true;
  if (index.filesWithOptions.has(fileId)) return false;
  return index.optionPathKeys.has(parentKey);
}

/**
 * True when the file prints at least two OTHER serials one level above this
 * entry, close to its own number â€” compared on the STRIPPED stream, so a page
 * whose neighbours also carry their key ("17.a 18.b 19.c 20.a") still proves
 * that 19 is one segment deeper than the numbering stream.
 */
function hasNumberingNeighbours(
  entry: AnswerKeyCandidate & { fileId: string },
  index: DocumentIndex,
): boolean {
  const prefix = entry.prefixSegments;
  if (prefix.length === 0) return false;
  const serialValue = Number(prefix[prefix.length - 1]);
  if (!Number.isFinite(serialValue)) return false;
  const ancestorKey = prefix.slice(0, -1).join("\u0000");

  let nearby = 0;
  for (const segments of index.pathsByFile.get(entry.fileId) ?? []) {
    const stem = strippedStream(segments);
    if (stem.length !== prefix.length) continue;
    const last = stem[stem.length - 1];
    if (!ARABIC_SERIAL.test(last)) continue;
    if (stem.slice(0, -1).join("\u0000") !== ancestorKey) continue;
    if (pathKey(stem) === entry.parentKey) continue;
    if (Math.abs(Number(last) - serialValue) > 3) continue;
    nearby += 1;
    if (nearby >= 2) return true;
  }
  return false;
}

/** Distinct single-letter children printed under one path, canonical. */
function lettersUnder(
  paths: readonly string[][],
  prefix: readonly string[],
): Set<string> {
  const ancestors = prefix.join("\u0000");
  const letters = new Set<string>();
  for (const segments of paths) {
    const split = splitPrintedSuffix(segments);
    if (!split) continue;
    if (split.stem.join("\u0000") !== ancestors) continue;
    if (ANSWER_KEY_LETTER.test(split.letter)) letters.add(split.letter);
  }
  return letters;
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

export interface AnswerKeyPage {
  fileId: string;
  pageNo: number;
  pageKind?: PageKindList | null;
  entities: readonly SuperEntity[];
}

/** A model verdict for one ambiguous case. */
export type AnswerKeyVerdict = "answer-key" | "sub-question";

export interface AnswerKeyPlanOptions {
  /** Verdicts for the cases returned in `ambiguous` (key -> verdict). */
  verdicts?: Map<string, AnswerKeyVerdict>;
}

/** One case the deterministic rules cannot decide; safe to send to a model. */
export interface AmbiguousAnswerKey {
  /** Canonical key of the printed path, e.g. '["19","c"]'. */
  key: string;
  fileId: string;
  pageNo: number;
  /** Verbatim printed path. */
  path: string[];
  /** The letter that may be the answer key, uppercase. */
  letter: "A" | "B" | "C" | "D";
  pageKind: PageKindList | null;
  /** First 240 characters of the entry's own text. */
  contentPreview: string;
  /** Adjacent printed entries on the same page (path + preview). */
  neighbours: Array<{ path: string; preview: string }>;
  /** The parent path prints A-D options somewhere in the document. */
  parentPrintsOptions: boolean;
  /** The parent path prints question content somewhere in the document. */
  parentPrintsQuestion: boolean;
  /** Human-readable reasons the deterministic rules stood down. */
  reasons: string[];
}

export interface AnswerKeyPathPlan {
  /** Canonical printed path key -> the path it really belongs to. */
  renames: Map<string, string[]>;
  /** Canonical printed path key -> the answer key it carried. */
  answerKeys: Map<string, "A" | "B" | "C" | "D">;
  demoted: number;
  /** Of `demoted`, how many were proven by the neighbouring numbering stream. */
  demotedByNeighbours: number;
  /** Of `demoted`, how many came from an adjudicated ambiguous case. */
  adjudicated: number;
  /** Candidates left alone (real sub-questions, no evidence). */
  kept: number;
  /** Cases with no decisive evidence; the caller may adjudicate them. */
  ambiguous: AmbiguousAnswerKey[];
  warnings: string[];
}

type Decision =
  | { action: "demote"; reason: string }
  | { action: "keep"; reason: string }
  | { action: "ambiguous"; reasons: string[] };

/**
 * One candidate's decision. Rules are tried in KEEP-then-DEMOTE order; the
 * first rule with positive evidence wins, and "no evidence" is an explicit
 * outcome instead of a silent default.
 */
function decideCandidate(
  entry: AnswerKeyCandidate,
  fileId: string,
  page: AnswerKeyPage,
  pageCandidates: readonly AnswerKeyCandidate[],
  index: DocumentIndex,
): Decision {
  // K1 â€” a serial that prints two or more distinct letters is a series.
  const letters = lettersUnder(
    index.pathsByFile.get(fileId) ?? [],
    entry.prefixSegments,
  );
  if (letters.size >= 2) {
    return { action: "keep", reason: "sub-question-series" };
  }

  // K2 â€” another entity prints question content at this exact path.
  if (index.questionPathKeys.has(entry.key)) {
    return { action: "keep", reason: "printed-as-question" };
  }

  // D1 â€” an MCQ parent cannot have a-d sub-questions.
  if (parentPrintsOptions(entry.parentKey, fileId, index)) {
    return { action: "demote", reason: "mcq-parent" };
  }

  // D2 â€” the page itself is an answer/solutions page.
  const kind = page.pageKind ?? inferPageKind(page.entities);
  if (pageKindAllowsAnswerKeySuffixes(kind)) {
    const mixed = kind.includes("questions") && kind.includes("solutions");
    const serials = new Set(pageCandidates.map((candidate) => candidate.parentKey));
    if (!mixed || serials.size >= 2) {
      return { action: "demote", reason: "solutions-page" };
    }
  }

  // D3 â€” the whole file annotates its serials with keys.
  if (index.fileAnnotatesAnswers.get(fileId)) {
    return { action: "demote", reason: "answer-suffix-file" };
  }

  // D4 â€” the entry is visibly one segment deeper than its numbering stream.
  if (hasNumberingNeighbours({ ...entry, fileId }, index)) {
    return { action: "demote", reason: "numbering-stream" };
  }

  return {
    action: "ambiguous",
    reasons: [
      "page-kind-not-solutions",
      "parent-not-mcq",
      "no-answer-suffix-file-shape",
      "no-numbering-stream",
    ],
  };
}

/**
 * Plans the document-wide answer-key path normalization. The plan is document
 * scope on purpose: a serial's letters can be split across pages, and a
 * question paper may print the sub-question the solutions paper only answers.
 *
 * `options.verdicts` carries model verdicts for the returned `ambiguous` cases.
 * Deterministic decisions are never overridden by a verdict.
 */
export function planAnswerKeyPathRenames(
  pages: readonly AnswerKeyPage[],
  options?: AnswerKeyPlanOptions,
): AnswerKeyPathPlan {
  const plan: AnswerKeyPathPlan = {
    renames: new Map(),
    answerKeys: new Map(),
    demoted: 0,
    demotedByNeighbours: 0,
    adjudicated: 0,
    kept: 0,
    ambiguous: [],
    warnings: [],
  };

  const index = buildDocumentIndex(pages);
  const decisions: Array<{
    entry: CandidateOnPage;
    decision: Decision;
  }> = [];

  for (const page of pages) {
    const candidates: CandidateOnPage[] = [];
    const entityIndexByPath = new Map<string, number>();

    page.entities.forEach((entity, entityIndex) => {
      const key = pathKey(entity.path);
      if (key !== "[]" && !entityIndexByPath.has(key)) {
        entityIndexByPath.set(key, entityIndex);
      }
      const candidate = toAnswerKeyCandidate(entity);
      if (!candidate) return;
      candidates.push({
        ...candidate,
        fileId: page.fileId,
        pageNo: page.pageNo,
        pageKind: page.pageKind ?? null,
        path: printedSegments(entity.path),
        contentPreview: entityPreview(entity),
        neighbours: buildNeighbourPreviews(page, entityIndex),
      });
    });

    for (const candidate of candidates) {
      decisions.push({
        entry: candidate,
        decision: decideCandidate(
          candidate,
          page.fileId,
          page,
          candidates,
          index,
        ),
      });
    }
  }

  const verdicts = options?.verdicts;

  for (const { entry, decision } of decisions) {
    let action = decision.action;
    let adjudicated = false;

    if (decision.action === "ambiguous") {
      plan.ambiguous.push({
        key: entry.key,
        fileId: entry.fileId,
        pageNo: entry.pageNo,
        path: entry.path,
        letter: entry.letter,
        pageKind: entry.pageKind,
        contentPreview: entry.contentPreview,
        neighbours: entry.neighbours,
        parentPrintsOptions: parentPrintsOptions(
          entry.parentKey,
          entry.fileId,
          index,
        ),
        parentPrintsQuestion: index.questionPathKeys.has(entry.parentKey),
        reasons: decision.reasons,
      });
      if (verdicts?.get(entry.key) === "answer-key") {
        action = "demote";
        adjudicated = true;
      } else {
        // A "sub-question" verdict and no verdict both keep the printed path.
        action = "keep";
      }
    }

    if (action === "keep") {
      plan.kept += 1;
      continue;
    }

    plan.renames.set(entry.key, entry.prefix);
    plan.answerKeys.set(entry.key, entry.letter);
    plan.demoted += 1;
    // The neighbour warning reports every demotion the numbering stream also
    // corroborates, whichever rule decided it â€” the evidence is still there.
    if (hasNumberingNeighbours({ ...entry, fileId: entry.fileId }, index)) {
      plan.demotedByNeighbours += 1;
    }
    if (adjudicated) plan.adjudicated += 1;
  }

  if (plan.demoted > 0) {
    plan.warnings.push(
      `Read ${plan.demoted} solution path(s) ending in a single letter as ANSWER KEYS (e.g. 21(a) -> 21 with key A); the letter is not a sub-question label.`,
    );
  }
  if (plan.demotedByNeighbours > 0) {
    plan.warnings.push(
      `Corrected ${plan.demotedByNeighbours} path(s) printed one level deeper than their neighbours (e.g. "19.c" read as ["19","c"] -> ["19"] with key C); a trailing single letter on a numbering stream is an answer key.`,
    );
  }
  if (plan.adjudicated > 0) {
    plan.warnings.push(
      `Adjudicated ${plan.adjudicated} ambiguous lettered path(s) as answer keys with the model (no deterministic evidence was decisive).`,
    );
  }
  if (plan.kept > 0) {
    plan.warnings.push(
      `Kept ${plan.kept} solution path(s) ending in a letter as sub-question labels (the same serial prints several ordered letters, or the exact path is a printed question).`,
    );
  }

  return plan;
}

/** Adjacent printed entries on the same page (previous / next), for context. */
function buildNeighbourPreviews(
  page: AnswerKeyPage,
  entityIndex: number,
): Array<{ path: string; preview: string }> {
  const out: Array<{ path: string; preview: string }> = [];
  for (const offset of [-1, 1]) {
    const entity = page.entities[entityIndex + offset];
    if (!entity) continue;
    out.push({
      path: (entity.path ?? []).join(" / ") || "(no path)",
      preview: entityPreview(entity),
    });
  }
  return out;
}

/**
 * Convenience wrapper for callers that only need the undecided cases (the
 * merge stage runs this before calling the adjudicator).
 */
export function collectAnswerKeyAmbiguities(
  pages: readonly AnswerKeyPage[],
  options?: AnswerKeyPlanOptions,
): AmbiguousAnswerKey[] {
  return planAnswerKeyPathRenames(pages, options).ambiguous;
}

/** Rewrites one path through the plan, preserving its printed labels. */
function renamePath(
  path: string[] | null | undefined,
  plan: AnswerKeyPathPlan,
): string[] | null {
  if (!path || path.length === 0) return path ?? null;
  return plan.renames.get(pathKey(path)) ?? path;
}

/**
 * Applies a plan to one parsed page: entity paths, the page boundary's printed
 * paths and the section ranges all move together, so stitching never sees a
 * boundary that points at a path the entities no longer use.
 */
export function renamePagePaths(
  page: StructuredPageParseResult,
  plan: AnswerKeyPathPlan,
): StructuredPageParseResult {
  if (plan.renames.size === 0) return page;

  return {
    ...page,
    boundary: {
      top: {
        ...page.boundary.top,
        firstLabelPath: renamePath(page.boundary.top.firstLabelPath, plan),
      },
      bottom: {
        ...page.boundary.bottom,
        lastLabelPath: renamePath(page.boundary.bottom.lastLabelPath, plan),
      },
    },
    sections: page.sections?.map((section) => ({
      ...section,
      startPath: section.startPath
        ? (renamePath(section.startPath, plan) ?? undefined)
        : undefined,
      endPath: section.endPath
        ? (renamePath(section.endPath, plan) ?? undefined)
        : undefined,
    })),
    entities: page.entities.map((entity) => {
      const key = pathKey(entity.path);
      const renamed = plan.renames.get(key);
      if (!renamed) return entity;
      return {
        ...entity,
        path: renamed,
        answerKey: entity.answerKey ?? plan.answerKeys.get(key),
      };
    }),
  };
}



