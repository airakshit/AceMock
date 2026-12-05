/**
 * V3 PAGE PROFILE — the first post-OCR stage.
 *
 * A page profile is a page's SHAPE, not its decisions: what labels it prints,
 * where it is cut, which sections it belongs to, and which stream of numbering
 * it continues. Nothing here merges pages; the profile is the input the
 * complexity probe and the stream/order stages reason over.
 *
 * This module is also the ONLY place the new page-boundary contract
 * (`top.cutoff` / `top.firstLabelPath` / `bottom.lastLabelPath` /
 * `bottom.lastPieceCutOff`) is translated into the flat booleans the probe
 * uses — so there is exactly one interpretation of "this page is cut".
 *
 * Provisional stream assignment: until Step 3/4 land, a page belongs to its
 * file's main stream unless the OCR output explicitly names a stream (a page
 * that starts a second printing, a set hint, ...). That keeps a clean
 * multi-file document at `streams === files` — the cheap Tier-0 shape — while
 * a single file carrying two numbering series already measures as deeper.
 */
import { canonicalizeSegment } from "../ocr-page/path-utils";
import { countCutBoundaries } from "./probe";
import type { ProbeInput, ProbePage } from "./types";

// ---------------------------------------------------------------------------
// Input contract (post-OCR page)
// ---------------------------------------------------------------------------

/**
 * The two page boundaries, replacing the old `startState` / `endState`
 * pair. A page can be cut at the top (it continues the previous page), at the
 * bottom (the next page continues it), both, or neither.
 */
export interface ProfileBoundary {
  top: {
    /** Page TOP continues content from the previous page. */
    cutoff: boolean;
    /** Printed label chain of the first entity starting on this page. */
    firstLabelPath: readonly string[] | null;
    /**
     * Unlabelled continuation content carried by this page's top edge. It is
     * NOT an entity (its path belongs to the previous page), so the profile
     * only records which parts it carries.
     */
    continuation?: { parts: readonly ProfileEntityPart[] } | null;
  };
  bottom: {
    /** Printed label chain of the last entity ending on this page. */
    lastLabelPath: readonly string[] | null;
    /** Page BOTTOM is cut mid-content. */
    lastPieceCutOff: boolean;
  };
}

export type ProfileEntityPart =
  | "question"
  | "solution"
  | "options"
  | "answer"
  | "passage";

/** A single parsed entity, reduced to what profiling needs. */
export interface ProfileEntity {
  /** Printed label chain; absent for continuation fragments. */
  path?: readonly string[];
  /** Which content parts this entity carries. */
  parts: readonly ProfileEntityPart[];
}

/**
 * A hint reading, structurally compatible with the OCR `PageHints` shape but
 * declared here so the stitch core stays free of OCR imports.
 */
export interface PageHintsInput {
  topContinuesPrevious: boolean;
  bottomIsCut: boolean;
  confidence?: "low" | "medium" | "high";
}

export interface PageProfileInput {
  fileId: string;
  pageNo: number;
  isRelevant?: boolean;
  boundary: ProfileBoundary;
  sections?: ReadonlyArray<{ label: string; eachMarks?: number }>;
  entities?: readonly ProfileEntity[];
  /** Standalone answer-key rows printed on the page. */
  answerRowCount?: number;
  /** Which answer source (solutions paper, key table…) the page belongs to. */
  answerSourceId?: string | null;
  /** Explicit stream (numbering series) hint from OCR; defaults per file. */
  streamHint?: string;
  /** Independent image-only boundary reading; null when unavailable. */
  hints?: PageHintsInput | null;
}

export interface PageProfileDocument {
  /** Document file order. Derived from the pages when omitted. */
  files?: readonly string[];
  pages: readonly PageProfileInput[];
}

// ---------------------------------------------------------------------------
// Output shape
// ---------------------------------------------------------------------------

export type PageProfileIssue =
  /** The page continues content but printed no label to anchor it to. */
  | "continuation-without-label"
  /** The page is cut at the bottom but printed no label for the cut entity. */
  | "cut-without-last-label"
  /** A question entity printed without any label. */
  | "unlabeled-question-entity"
  /** The independent hint reading disagrees with the OCR boundary. */
  | "boundary-hint-disagreement";

export type EntityCounts = Record<ProfileEntityPart, number>;

export interface PageProfile {
  fileId: string;
  pageNo: number;
  isRelevant: boolean;
  /** Numbering stream this page belongs to — provisional until Step 3. */
  streamKey: string;
  /** Page TOP continues the previous page. */
  opensCut: boolean;
  /** Page BOTTOM is cut. */
  closesCut: boolean;
  firstLabelPath: string[] | null;
  lastLabelPath: string[] | null;
  /** Canonical, de-duplicated printed label chains in reading order. */
  printedPaths: string[][];
  sectionLabels: string[];
  answerRowCount: number;
  answerSourceId: string | null;
  entityCounts: EntityCounts;
  hints: PageHintsInput | null;
  issues: PageProfileIssue[];
}

/** A stream's ordered pages — what Steps 3/4/5 will consume. */
export interface StreamInput {
  streamKey: string;
  fileId: string;
  /** Ordered by page number inside the stream's file. */
  pages: PageProfile[];
  cutBoundaries: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function uniqueInOrder<T>(values: readonly T[]): T[] {
  const seen = new Set<T>();
  const out: T[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** Canonicalizes a printed chain; null when nothing survives. */
export function canonicalPath(
  path: readonly string[] | null | undefined,
): string[] | null {
  if (!path || path.length === 0) return null;
  const segments = path.map(canonicalizeSegment).filter(Boolean);
  return segments.length > 0 ? segments : null;
}

const EMPTY_COUNTS: EntityCounts = {
  question: 0,
  solution: 0,
  options: 0,
  answer: 0,
  passage: 0,
};

function countEntityParts(entities: readonly ProfileEntity[]): EntityCounts {
  const counts: EntityCounts = { ...EMPTY_COUNTS };
  for (const entity of entities) {
    for (const part of new Set(entity.parts)) {
      counts[part] += 1;
    }
  }
  return counts;
}

function isAnswerOnly(entity: ProfileEntity): boolean {
  return entity.parts.length === 1 && entity.parts[0] === "answer";
}

// ---------------------------------------------------------------------------
// Profile builder
// ---------------------------------------------------------------------------

export function buildPageProfile(page: PageProfileInput): PageProfile {
  const entities = page.entities ?? [];
  const isRelevant = page.isRelevant !== false;

  const firstLabelPath = canonicalPath(page.boundary.top.firstLabelPath);
  const lastLabelPath = canonicalPath(page.boundary.bottom.lastLabelPath);
  const opensCut = page.boundary.top.cutoff === true;
  const closesCut = page.boundary.bottom.lastPieceCutOff === true;

  const printedPaths: string[][] = [];
  const seenPaths = new Set<string>();
  let hasUnlabeledQuestion = false;

  for (const entity of entities) {
    // A passage is not a numbered entity; its path is a range, not a label.
    if (entity.parts.every((part) => part === "passage")) continue;
    const path = canonicalPath(entity.path);
    if (!path) {
      if (entity.parts.includes("question")) hasUnlabeledQuestion = true;
      continue;
    }
    const key = JSON.stringify(path);
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    printedPaths.push(path);
  }

  const continuationParts = page.boundary.top.continuation?.parts ?? [];
  const continuationIsAnswerRow =
    continuationParts.length === 1 && continuationParts[0] === "answer";
  const answerRowCount =
    page.answerRowCount ??
    entities.filter(isAnswerOnly).length + (continuationIsAnswerRow ? 1 : 0);

  const hints = page.hints ?? null;

  const issues: PageProfileIssue[] = [];
  if (opensCut && !firstLabelPath) issues.push("continuation-without-label");
  if (closesCut && !lastLabelPath) issues.push("cut-without-last-label");
  if (hasUnlabeledQuestion) issues.push("unlabeled-question-entity");
  // Hints corroborate, they never override: a disagreement is review evidence.
  // Only edges this page reports as structurally uncertain (cut, but with no
  // printed label) are compared — those are the joins the stitcher can get
  // wrong, and the ones where a contradicting reading is actually actionable.
  const topUncertain = opensCut && !firstLabelPath;
  const bottomUncertain = closesCut && !lastLabelPath;
  if (
    hints &&
    ((topUncertain && hints.topContinuesPrevious !== opensCut) ||
      (bottomUncertain && hints.bottomIsCut !== closesCut))
  ) {
    issues.push("boundary-hint-disagreement");
  }

  return {
    fileId: page.fileId,
    pageNo: page.pageNo,
    isRelevant,
    streamKey: page.streamHint?.trim() || `${page.fileId}:main`,
    opensCut,
    closesCut,
    firstLabelPath,
    lastLabelPath,
    printedPaths,
    sectionLabels: (page.sections ?? []).map((section) => section.label),
    answerRowCount,
    answerSourceId: page.answerSourceId ?? null,
    entityCounts: countEntityParts([
      ...entities,
      ...(continuationParts.length > 0 ? [{ parts: continuationParts }] : []),
    ]),
    hints,
    issues,
  };
}

/**
 * Builds every profile in document order (file order, then page number), so
 * downstream stages never depend on the order OCR results arrived in.
 */
export function buildPageProfiles(
  document: PageProfileDocument,
): PageProfile[] {
  const fileOrder =
    document.files && document.files.length > 0
      ? uniqueInOrder(document.files)
      : uniqueInOrder(document.pages.map((page) => page.fileId));
  const fileIndex = new Map(fileOrder.map((fileId, index) => [fileId, index]));

  return [...document.pages]
    .sort((a, b) => {
      const aFile = fileIndex.get(a.fileId) ?? Number.MAX_SAFE_INTEGER;
      const bFile = fileIndex.get(b.fileId) ?? Number.MAX_SAFE_INTEGER;
      if (aFile !== bFile) return aFile - bFile;
      return a.pageNo - b.pageNo;
    })
    .map(buildPageProfile);
}

// ---------------------------------------------------------------------------
// Stream inputs
// ---------------------------------------------------------------------------

/**
 * Groups profiles into the provisional streams the probe measures. Stream
 * order follows first appearance in document order; page order is by number.
 */
export function buildStreamInputs(
  profiles: readonly PageProfile[],
): StreamInput[] {
  const groups = new Map<string, PageProfile[]>();
  for (const profile of profiles) {
    const group = groups.get(profile.streamKey);
    if (group) group.push(profile);
    else groups.set(profile.streamKey, [profile]);
  }

  const streams: StreamInput[] = [];
  for (const [streamKey, pages] of groups) {
    const ordered = [...pages].sort((a, b) => {
      if (a.fileId !== b.fileId) return a.fileId < b.fileId ? -1 : 1;
      return a.pageNo - b.pageNo;
    });
    streams.push({
      streamKey,
      fileId: ordered[0].fileId,
      pages: ordered,
      cutBoundaries: countCutBoundaries(ordered),
    });
  }
  return streams;
}

// ---------------------------------------------------------------------------
// Probe adaptation
// ---------------------------------------------------------------------------

/** The probe only needs these fields from a profile. */
export function toProbePage(profile: PageProfile): ProbePage {
  return {
    fileId: profile.fileId,
    pageNo: profile.pageNo,
    isRelevant: profile.isRelevant,
    streamKey: profile.streamKey,
    opensCut: profile.opensCut,
    closesCut: profile.closesCut,
    printedPaths: profile.printedPaths,
    answerRowCount: profile.answerRowCount,
    answerSourceId: profile.answerSourceId,
  };
}

/** One-call path from a post-OCR document to the probe's input. */
export function buildProbeInput(
  document: PageProfileDocument,
): ProbeInput {
  const profiles = buildPageProfiles(document);
  const files = uniqueInOrder(profiles.map((profile) => profile.fileId));
  return {
    files,
    pages: profiles.map(toProbePage),
  };
}
