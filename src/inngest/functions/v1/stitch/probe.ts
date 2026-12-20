/**
 * V1 STITCH PROBE â€” measures how hard a document is, then picks a tier.
 *
 * This is the "dynamic" part of the pipeline: the simple case must stay a
 * cheap linear pass, and depth must be paid for only when the input proves it
 * needs it. The probe is pure, deterministic and order-independent (pages are
 * re-sorted by file order + pageNo), so the same document always yields the
 * same tier and the same plan.
 *
 * Two entry points, on purpose:
 *   - `probeComplexity`  â€” static signals known after profiling/streams/order.
 *   - `escalateTier`     â€” runtime promotion when the pair stage finds guard
 *                          failures. Ambiguity only ever moves a document UP.
 */
import {
  labelKind,
  labelValue,
  pathKey,
} from "../ocr-page/path-utils";
import { STITCH_CONFIG, type StitchConfig } from "./config";
import type {
  ComplexityProbe,
  ProbeInput,
  ProbePage,
  StitchPlan,
  StitchPlanOptions,
  StitchStageName,
  StitchTier,
} from "./types";

// ---------------------------------------------------------------------------
// Small helpers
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

/**
 * Document order: file order first (page numbers restart per file, so a
 * global pageNo sort would interleave a question paper with its solutions
 * paper), then page number, then stream key as a deterministic tie-break.
 */
function orderPages(
  pages: readonly ProbePage[],
  fileOrder: readonly string[],
): ProbePage[] {
  const fileIndex = new Map(fileOrder.map((fileId, index) => [fileId, index]));
  return [...pages].sort((a, b) => {
    const aFile = fileIndex.get(a.fileId) ?? Number.MAX_SAFE_INTEGER;
    const bFile = fileIndex.get(b.fileId) ?? Number.MAX_SAFE_INTEGER;
    if (aFile !== bFile) return aFile - bFile;
    if (a.pageNo !== b.pageNo) return a.pageNo - b.pageNo;
    return a.streamKey < b.streamKey ? -1 : a.streamKey > b.streamKey ? 1 : 0;
  });
}

function groupByStream(pages: readonly ProbePage[]): Map<string, ProbePage[]> {
  const groups = new Map<string, ProbePage[]>();
  for (const page of pages) {
    const group = groups.get(page.streamKey);
    if (group) group.push(page);
    else groups.set(page.streamKey, [page]);
  }
  return groups;
}

/** True for a page whose only content is standalone answer rows. */
function isAnswerPage(page: ProbePage): boolean {
  return (page.answerRowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

/**
 * A cut boundary is a pair of adjacent pages inside one stream where either
 * the left page ends cut or the right page opens continuation. Counting
 * ADJACENT PAIRS (not pages) avoids double-counting the two halves of the
 * same cut. Exported because the profile/stream builder uses the same rule.
 */
export function countCutBoundaries(
  pages: readonly { closesCut?: boolean; opensCut?: boolean }[],
): number {
  let boundaries = 0;
  for (let index = 1; index < pages.length; index += 1) {
    const previous = pages[index - 1];
    const current = pages[index];
    if (previous.closesCut || current.opensCut) boundaries += 1;
  }
  return boundaries;
}

/**
 * The same canonical label printed on non-adjacent pages of one stream means
 * the label was REUSED (a second question set, a re-print the ordering pass
 * misread). Adjacent re-prints are ordinary cut continuations and ignored.
 * Answer pages are excluded: a solutions paper legitimately re-prints every
 * question number far from its question.
 */
function countReprintCollisions(
  pages: readonly ProbePage[],
  adjacentWindow: number,
): number {
  const positions = new Map<string, number[]>();
  const contentPages = pages.filter((page) => !isAnswerPage(page));

  contentPages.forEach((page, index) => {
    const seenOnPage = new Set<string>();
    for (const printed of page.printedPaths ?? []) {
      const key = pathKey([...printed]);
      if (key === "[]" || seenOnPage.has(key)) continue;
      seenOnPage.add(key);
      const positionsForPath = positions.get(key);
      if (positionsForPath) positionsForPath.push(index);
      else positions.set(key, [index]);
    }
  });

  let collisions = 0;
  for (const indexes of positions.values()) {
    if (indexes.length < 2) continue;
    if (indexes[indexes.length - 1] - indexes[0] > adjacentWindow) {
      collisions += 1;
    }
  }
  return collisions;
}

/**
 * A regression is the top-level arabic label moving BACKWARDS inside a stream
 * (â€¦, 9, 10, 1, 2). That is either a genuine numbering restart â€” several sets
 * printed one after another â€” or a misread. Both must leave the cheap tier.
 */
function countLabelRegressions(pages: readonly ProbePage[]): number {
  let previousValue: number | null = null;
  let regressions = 0;

  for (const page of pages) {
    if (isAnswerPage(page)) continue;
    const firstPath = (page.printedPaths ?? [])[0];
    const firstSegment = firstPath?.[0]?.trim();
    if (!firstSegment || labelKind(firstSegment) !== "arabic") continue;

    const value = labelValue(firstSegment);
    if (value === null) continue;
    if (previousValue !== null && value < previousValue) regressions += 1;
    previousValue = value;
  }

  return regressions;
}

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

export function probeComplexity(
  input: ProbeInput,
  config: StitchConfig = STITCH_CONFIG,
): ComplexityProbe {
  const pages = input.pages.filter((page) => page.isRelevant !== false);
  const fileOrder =
    input.files && input.files.length > 0
      ? uniqueInOrder(input.files)
      : uniqueInOrder(pages.map((page) => page.fileId));

  const ordered = orderPages(pages, fileOrder);
  const streams = groupByStream(ordered);

  let cutBoundaries = 0;
  let reprintCollisions = 0;
  let labelRegressions = 0;

  for (const streamPages of streams.values()) {
    cutBoundaries += countCutBoundaries(streamPages);
    reprintCollisions += countReprintCollisions(
      streamPages,
      config.probe.adjacentReprintWindow,
    );
    labelRegressions += countLabelRegressions(streamPages);
  }

  const answerPages = ordered.filter(isAnswerPage);
  const answerSources = new Set(
    answerPages.map((page) => page.answerSourceId ?? `file:${page.fileId}`),
  );

  return {
    files: fileOrder.length,
    streams: streams.size,
    cutBoundaries,
    reprintCollisions,
    labelRegressions,
    answerSources:
      answerPages.length >= config.probe.minAnswerSourcePages
        ? answerSources.size
        : 0,
    unresolvedPairEdges: Math.max(0, Math.trunc(input.unresolvedPairEdges ?? 0)),
  };
}

// ---------------------------------------------------------------------------
// Tier selection
// ---------------------------------------------------------------------------

/**
 * Initial tier from static signals, ordered most-ambiguous first so the
 * reason list names the strongest evidence. The two `tiers` thresholds decide
 * how much measured evidence is enough to pay for the optional stages.
 */
export function selectTier(
  probe: ComplexityProbe,
  config: StitchConfig = STITCH_CONFIG,
): StitchTier {
  if (probe.unresolvedPairEdges > 0) return 3;
  if (probe.reprintCollisions > 0 || probe.labelRegressions > 0) return 2;
  if (
    probe.streams >= config.tiers.assignmentMinStreams &&
    probe.streams > probe.files
  ) {
    return 2;
  }
  if (probe.cutBoundaries >= config.tiers.pairGraphMinCutBoundaries) return 1;
  return 0;
}

/**
 * Runtime promotion: a guard failure found while matching a boundary can only
 * make the document harder. Never demotes.
 */
export function escalateTier(
  tier: StitchTier,
  unresolvedPairEdges: number,
): StitchTier {
  return unresolvedPairEdges > 0 ? 3 : tier;
}

/** The evidence behind a tier decision, safe to log and store on artifacts. */
export function describeTier(probe: ComplexityProbe): string[] {
  const reasons: string[] = [];
  if (probe.unresolvedPairEdges > 0) {
    reasons.push(`unresolved-pair-edges:${probe.unresolvedPairEdges}`);
  }
  if (probe.reprintCollisions > 0) {
    reasons.push(`reprint-collisions:${probe.reprintCollisions}`);
  }
  if (probe.labelRegressions > 0) {
    reasons.push(`label-regressions:${probe.labelRegressions}`);
  }
  if (probe.streams > probe.files) {
    reasons.push(`streams-exceed-files:${probe.streams}>${probe.files}`);
  }
  if (probe.cutBoundaries > 0) {
    reasons.push(`cut-boundaries:${probe.cutBoundaries}`);
  }
  if (reasons.length === 0) {
    reasons.push("single-stream-per-file, no cuts, no reprints");
  }
  return reasons;
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/** Canonical stage order â€” tier gates only ADD stages to this skeleton. */
const BASE_STAGES: readonly StitchStageName[] = [
  "profile",
  "streams",
  "order",
];

const ASSEMBLY_STAGES: readonly StitchStageName[] = [
  "assemble",
  "paths",
  "entities",
  "readiness",
  "figures",
];

/**
 * Builds the executable plan for a document. Pure: same probe + options
 * always yield the same plan, which is what lets the golden test assert the
 * exact stage list.
 */
export function buildStitchPlan(
  probe: ComplexityProbe,
  options: StitchPlanOptions = {},
  config: StitchConfig = STITCH_CONFIG,
): StitchPlan {
  const tier = selectTier(probe, config);

  const stages: StitchStageName[] = [...BASE_STAGES];
  if (tier >= 1) stages.push("boundary-pairs");
  if (tier >= 2) stages.push("pair-graph", "assignment");
  if (tier >= 3) stages.push("ambiguity-flag");
  stages.push(...ASSEMBLY_STAGES);

  const conditionalStages: StitchStageName[] = [];
  if ((options.unresolvedCandidates ?? 0) > 0) {
    conditionalStages.push("resolver");
  }
  if ((options.issueCandidates ?? 0) > 0) {
    conditionalStages.push("context");
  }
  if (options.persistRequested === true) {
    conditionalStages.push("persist");
  }

  const usesLlm =
    conditionalStages.includes("resolver") ||
    conditionalStages.includes("context");

  return {
    tier,
    configVersion: config.configVersion,
    stages,
    conditionalStages,
    usesPairGraph: tier >= 2,
    usesAssignment: tier >= 2,
    // No adjudicator exists yet: ambiguity separates and flags, offline.
    usesAdjudicator: false,
    usesLlm,
    resolverPolicy: (options.unresolvedCandidates ?? 0) > 0 ? "conditional" : "skip",
    ambiguityPolicy: config.ambiguity.policy,
    reasons: describeTier(probe),
  };
}



