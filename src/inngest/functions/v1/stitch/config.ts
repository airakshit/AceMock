/**
 * V1 STITCH CONFIG â€” the single frozen source of every threshold the
 * stitching pipeline is allowed to use.
 *
 * Why frozen: stitching must be deterministic and reproducible. A run is
 * identified by `configVersion`, so an artifact produced under one config can
 * always be explained (and replayed) under the same numbers. Nothing in the
 * pipeline may define a magic number locally â€” add it here instead.
 *
 * Tiering note: the config NEVER selects a tier by itself. Tiers come from
 * measured input complexity (see ./probe); the `tiers` block only says how
 * much measured evidence is enough to pay for an optional stage.
 *
 * The blocks are typed with plain `number` fields (not `as const` literals)
 * so a test or a tuning run can build a variant config by spreading
 * `STITCH_CONFIG` and overriding one threshold.
 */

export type AmbiguityPolicy = "separate-and-flag";

export interface StitchProbeConfig {
  /**
   * How many positions apart two prints of the same canonical path may be
   * before the second one counts as a REPRINT COLLISION. Adjacent pages are
   * normal cut continuations (a question re-printing its label on the next
   * page); anything further apart is the same label used twice.
   */
  readonly adjacentReprintWindow: number;
  /**
   * A document only counts as having distinct ANSWER SOURCES once at least
   * this many pages carry standalone answer rows. Below it the signal is
   * noise (a single answer box on a normal page).
   */
  readonly minAnswerSourcePages: number;
}

export interface StitchTierConfig {
  /**
   * Cut boundaries needed before the boundary stage is worth running.
   * Must be >= 1: 0 would make every document pay for boundary matching.
   */
  readonly pairGraphMinCutBoundaries: number;
  /**
   * Streams needed (in excess of the file count) before global assignment is
   * worth running. 2 means "a second numbering stream in one file".
   */
  readonly assignmentMinStreams: number;
}

export interface StitchGuardConfig {
  /**
   * Chain guard: at least this fraction of the smaller cluster's members
   * must have p >= grayLow before two clusters may be joined.
   */
  readonly coverage: number;
  /** Below this probability an edge is never taken. */
  readonly grayLow: number;
  /** Above this probability an edge is confidently taken. */
  readonly grayHigh: number;
  /** Top two assignment candidates must differ by at least this much. */
  readonly minMargin: number;
  /** Minimum text continuity for a join across a cut. */
  readonly minTextContinuity: number;
}

export interface StitchDuplicateConfig {
  /** Duplicate collapse requires identical first AND last label paths. */
  readonly requireIdenticalEdgeLabels: boolean;
  /** ...and an identical label count. */
  readonly requireIdenticalLabelCount: boolean;
}

export interface StitchAmbiguityConfig {
  /**
   * S0 has no adjudicator: any guard failure resolves to SEPARATE and is
   * flagged for review. A false merge is never traded for coverage.
   */
  readonly policy: AmbiguityPolicy;
}

export interface StitchResolverConfig {
  /** Max unresolved entities per LLM resolver call. */
  readonly batchSize: number;
  /** Hard cap on resolver calls per document. */
  readonly maxBatches: number;
}

export interface StitchConfig {
  /** Bumped whenever a threshold below changes meaning. */
  readonly configVersion: string;
  readonly probe: StitchProbeConfig;
  readonly tiers: StitchTierConfig;
  readonly guards: StitchGuardConfig;
  readonly duplicates: StitchDuplicateConfig;
  readonly ambiguity: StitchAmbiguityConfig;
  readonly resolver: StitchResolverConfig;
}

/** Recursively freezes a plain-object config so no stage can mutate it. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

export const STITCH_CONFIG: StitchConfig = deepFreeze({
  /**
   * Bumped whenever a threshold below changes meaning. Stored on every
   * artifact; a config change invalidates cached stage outputs.
   */
  configVersion: "stitch-config-v1",

  probe: {
    adjacentReprintWindow: 1,
    minAnswerSourcePages: 2,
  },

  tiers: {
    pairGraphMinCutBoundaries: 1,
    assignmentMinStreams: 2,
  },

  guards: {
    coverage: 0.6,
    grayLow: 0.55,
    grayHigh: 0.8,
    minMargin: 0.15,
    minTextContinuity: 0.35,
  },

  duplicates: {
    requireIdenticalEdgeLabels: true,
    requireIdenticalLabelCount: true,
  },

  ambiguity: {
    policy: "separate-and-flag",
  },

  resolver: {
    batchSize: 12,
    maxBatches: 8,
  },
});

export type StitchConfigVersion = StitchConfig["configVersion"];



