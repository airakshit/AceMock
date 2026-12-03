/**
 * PAGE KIND + ANSWER-KEY PATH NORMALIZATION.
 *
 * Solutions papers print their entries as `<serial><answerKey><working>`:
 *
 *   1(a) ...      2(b) ...      4(a) ...
 *
 * The trailing letter is the CORRECT OPTION of that question, not a path
 * segment. A model that reads it as a segment emits path ["4","a"], which no
 * question paper ever prints, so the solution can never bind to question 4 and
 * survives as a duplicated, solution-only row.
 *
 * The prompt teaches the model the distinction (a serial that prints SEVERAL
 * ordered letters is a sub-question series; a serial that prints ONE letter is
 * an answer key). This module is the deterministic guard behind that prompt:
 * it reads the page kind and the document's own numbering pattern and, only
 * when the evidence is unambiguous, moves the letter from `path` to
 * `answerKey`.
 *
 * GUARDS (all required, so a genuine sub-question is never demoted):
 *  1. The page must contain `solutions` or `answer_key` in its pageKind
 *     (a questions+solutions page with at least two candidate serials — a
 *     lone entry on such a page stays untouched).
 *  2. The entity must carry solution content and print no options.
 *  3. The path must be exactly [serial, letter], with an arabic serial and a
 *     single a-d letter.
 *  4. The EXACT path must not be printed by question content anywhere in the
 *     document (question stem/options with no solution text). If the question
 *     paper prints 21(a), then 21(a) is a real sub-question: keep it.
 *  5. Within one file, a serial that prints TWO OR MORE distinct trailing
 *     letters is a sub-question series (1(a), 1(b)); every one of its paths is
 *     kept. Only serials that print a single letter are demoted.
 *
 * Everything here is pure: same pages in, same renames out.
 */
import type { PageKind, PageKindList } from "./partial-schemas";
export type { PageKindList };
import { pathKey } from "./path-utils";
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

interface AnswerKeyCandidate {
  /** Canonical key of the printed path, e.g. '["4","a"]'. */
  key: string;
  /** Path the entry really belongs to, e.g. ["4"]. */
  prefix: string[];
  /** The answer key letter, uppercase. */
  letter: "A" | "B" | "C" | "D";
  /** Canonical key of the serial, e.g. '["4"]'. */
  parentKey: string;
}

/**
 * A solutions entry shaped `<serial><letter><working>`, or null. Options on
 * the entity disqualify it: a page that prints options is question content.
 */
function toAnswerKeyCandidate(
  entity: PageKindEntity,
): AnswerKeyCandidate | null {
  const path = entity.path;
  if (!path || path.length !== 2) return null;
  const [serial, rawLetter] = path;
  if (!ARABIC_SERIAL.test(serial.trim())) return null;
  if (!ANSWER_KEY_LETTER.test(rawLetter.trim())) return null;
  if (entity.options != null) return null;

  const hasSolutionBody =
    Boolean(entity.solution?.text?.trim()) ||
    entity.solution?.answerValue !== undefined ||
    entity.answerKey !== undefined;
  if (!hasSolutionBody) return null;

  return {
    key: pathKey(path),
    prefix: [serial],
    letter: rawLetter.trim().toUpperCase() as "A" | "B" | "C" | "D",
    parentKey: pathKey([serial]),
  };
}

export interface AnswerKeyPage {
  fileId: string;
  pageNo: number;
  pageKind?: PageKindList | null;
  entities: readonly SuperEntity[];
}

export interface AnswerKeyPathPlan {
  /** Canonical printed path key -> the path it really belongs to. */
  renames: Map<string, string[]>;
  /** Canonical printed path key -> the answer key it carried. */
  answerKeys: Map<string, "A" | "B" | "C" | "D">;
  demoted: number;
  /** Candidates left alone (real sub-questions, ambiguous pages). */
  kept: number;
  warnings: string[];
}

/**
 * Plans the document-wide answer-key path normalization (see the module
 * header for the guards). The plan is document scope on purpose: a serial's
 * sub-question letters can be split across pages, and a question paper may
 * print the sub-question the solutions paper only answers.
 */
export function planAnswerKeyPathRenames(
  pages: readonly AnswerKeyPage[],
): AnswerKeyPathPlan {
  const plan: AnswerKeyPathPlan = {
    renames: new Map(),
    answerKeys: new Map(),
    demoted: 0,
    kept: 0,
    warnings: [],
  };

  // Guard 4: question-paper evidence. A stem/options entity with NO solution
  // text is question content, so its exact path belongs to a real question.
  const questionPathKeys = new Set<string>();
  for (const page of pages) {
    for (const entity of page.entities) {
      if (entity.solution?.text?.trim()) continue;
      if (entity.options != null || entity.question?.text?.trim()) {
        questionPathKeys.add(pathKey(entity.path));
      }
    }
  }

  const eligible: Array<AnswerKeyCandidate & { fileId: string; pageNo: number }> =
    [];

  for (const page of pages) {
    const kind = page.pageKind ?? inferPageKind(page.entities);
    if (!pageKindAllowsAnswerKeySuffixes(kind)) continue;

    const pageCandidates: Array<
      AnswerKeyCandidate & { fileId: string; pageNo: number }
    > = [];

    for (const entity of page.entities) {
      const candidate = toAnswerKeyCandidate(entity);
      if (!candidate) continue;
      if (questionPathKeys.has(candidate.key)) {
        // The question paper prints this exact path: it is a sub-question.
        plan.kept += 1;
        continue;
      }
      pageCandidates.push({ ...candidate, fileId: page.fileId, pageNo: page.pageNo });
    }

    if (pageCandidates.length === 0) continue;

    // Guard 1b: a page that prints BOTH questions and solutions (old "mixed")
    // may have a lone lettered entry that is really a sub-question with its
    // own worked answer — require document-pattern evidence (2+ serials)
    // before reading it as an answer key.
    if (kind.includes("questions") && kind.includes("solutions")) {
      const serials = new Set(pageCandidates.map((entry) => entry.parentKey));
      if (serials.size < 2) {
        plan.kept += pageCandidates.length;
        continue;
      }
    }

    eligible.push(...pageCandidates);
  }

  if (eligible.length === 0) return plan;

  // Guard 5: letters per serial WITHIN a file. Two or more distinct letters
  // under one serial is a sub-question series (1(a), 1(b)), not answer keys.
  const lettersBySerial = new Map<string, Set<string>>();
  for (const entry of eligible) {
    const groupKey = `${entry.fileId}::${entry.parentKey}`;
    const letters = lettersBySerial.get(groupKey) ?? new Set<string>();
    letters.add(entry.letter);
    lettersBySerial.set(groupKey, letters);
  }

  for (const entry of eligible) {
    const letters = lettersBySerial.get(`${entry.fileId}::${entry.parentKey}`);
    if (letters && letters.size >= 2) {
      plan.kept += 1;
      continue;
    }
    // Two DIFFERENT printed paths that canonicalize to the same key cannot
    // both be renamed to the same parent; keep both and let the duplicate-path
    // merge report it rather than silently picking one.
    const existing = plan.renames.get(entry.key);
    if (existing && pathKey(existing) !== entry.parentKey) {
      plan.warnings.push(
        `Conflicting answer-key paths for ${entry.key} on page ${entry.pageNo} of file ${entry.fileId}; kept the printed path.`,
      );
      continue;
    }
    plan.renames.set(entry.key, entry.prefix);
    plan.answerKeys.set(entry.key, entry.letter);
    plan.demoted += 1;
  }

  if (plan.demoted > 0) {
    plan.warnings.push(
      `Read ${plan.demoted} solution path(s) ending in a single letter as ANSWER KEYS (e.g. 21(a) -> 21 with key A); the letter is not a sub-question label.`,
    );
  }
  if (plan.kept > 0) {
    plan.warnings.push(
      `Kept ${plan.kept} solution path(s) ending in a letter as sub-question labels (the same serial prints several ordered letters, or the exact path is a printed question).`,
    );
  }

  return plan;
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
