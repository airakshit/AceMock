/**
 * V1 STITCH â€” shared contracts for the post-OCR pipeline.
 *
 * Everything from the page profile down to persistence speaks these types.
 * They are deliberately pure data: no DB, no LLM, no Inngest references, so
 * the whole stitching core is unit-testable and replayable from artifacts.
 *
 * The pipeline is ONE solver with four fidelity tiers (see ./probe). A tier
 * only decides which optional passes run; the shapes below are identical at
 * every tier, which is what keeps the simple case and the multi-document case
 * on the same code path.
 */
import type { AmbiguityPolicy } from "./config";

// ---------------------------------------------------------------------------
// Tiers
// ---------------------------------------------------------------------------

export const STITCH_TIERS = [0, 1, 2, 3] as const;

/**
 * 0 â€” single stream per file, nothing cut: trivial linear pass, no pair graph.
 * 1 â€” cut boundaries, unique partners: sequential boundary alignment.
 * 2 â€” multi-stream / multi-path / reprints: pair graph + global assignment.
 * 3 â€” ambiguity remains: everything separates and is flagged for review.
 */
export type StitchTier = (typeof STITCH_TIERS)[number];

// ---------------------------------------------------------------------------
// Probe inputs â€” what Step 2/3/4 hand to the complexity probe
// ---------------------------------------------------------------------------

/**
 * One page as the probe sees it. This is the subset of the page profile the
 * tier decision depends on; the full profile (sections, entities, figure
 * boxes) is added by later packages and never changes the tier by itself.
 */
export interface ProbePage {
  fileId: string;
  pageNo: number;
  /** Irrelevant pages (covers, blank backs) do not contribute to any count. */
  isRelevant?: boolean;
  /** Numbering/section stream this page was assigned to (Step 4). */
  streamKey: string;
  /** Page TOP is a continuation fragment (`top.continuation`). */
  opensCut?: boolean;
  /** Page BOTTOM is cut mid-content (`bottom.lastPieceCutOff`). */
  closesCut?: boolean;
  /** Canonical printed label chains visible on the page, in reading order. */
  printedPaths?: ReadonlyArray<ReadonlyArray<string>>;
  /** Standalone answer-key rows printed on the page. */
  answerRowCount?: number;
  /** Which answer source (solutions paper, key tableâ€¦) the page belongs to. */
  answerSourceId?: string | null;
}

export interface ProbeInput {
  /** Document file order. Derived from the pages when omitted. */
  files?: readonly string[];
  pages: readonly ProbePage[];
  /**
   * Unresolved pair edges diagnosed by an earlier pass (artifact replay) or
   * by the runtime escalation hook. A fresh run starts at 0 â€” `escalateTier`
   * promotes the tier when the pair stage later finds guard failures.
   */
  unresolvedPairEdges?: number;
}

// ---------------------------------------------------------------------------
// Probe output
// ---------------------------------------------------------------------------

/**
 * The measured complexity of one document. Counts, never booleans, so the
 * exact evidence behind a tier decision can be logged and diffed.
 */
export interface ComplexityProbe {
  files: number;
  streams: number;
  cutBoundaries: number;
  /** Same canonical path printed on non-adjacent pages of one stream. */
  reprintCollisions: number;
  /** Numbering that goes backwards inside one stream (restart / misread). */
  labelRegressions: number;
  /** Distinct answer sources, when enough answer pages exist to count them. */
  answerSources: number;
  unresolvedPairEdges: number;
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

export type StitchStageName =
  | "profile"
  | "streams"
  | "order"
  | "boundary-pairs"
  | "pair-graph"
  | "assignment"
  | "ambiguity-flag"
  | "assemble"
  | "paths"
  | "entities"
  | "readiness"
  | "figures"
  | "resolver"
  | "context"
  | "persist"
  | "artifacts";

export type ResolverPolicy = "skip" | "conditional";

/** Optional inputs that can make a conditional stage runnable. */
export interface StitchPlanOptions {
  /** Entities the deterministic passes already know they cannot resolve. */
  unresolvedCandidates?: number;
  /** Items carrying `missing_figure`. */
  issueCandidates?: number;
  /** Whether this run is allowed to write question rows (shadow mode: false). */
  persistRequested?: boolean;
}

/**
 * What a document's run will actually execute. Pure and derived from the
 * probe, so it can be asserted in tests and stored on the run artifact.
 */
export interface StitchPlan {
  tier: StitchTier;
  configVersion: string;
  /** Stages that always run for this tier, in execution order. */
  stages: StitchStageName[];
  /** Stages that run only when their trigger exists (resolver, context, persist). */
  conditionalStages: StitchStageName[];
  usesPairGraph: boolean;
  usesAssignment: boolean;
  /** Always false while no adjudicator exists (S0). */
  usesAdjudicator: boolean;
  /**
   * True only when this plan can call an LLM. A tier-3 plan is pure: its
   * ambiguity pass separates and flags instead of asking a model.
   */
  usesLlm: boolean;
  resolverPolicy: ResolverPolicy;
  ambiguityPolicy: AmbiguityPolicy;
  /** Human-readable evidence behind the tier, e.g. "cut-boundaries:2". */
  reasons: string[];
}



