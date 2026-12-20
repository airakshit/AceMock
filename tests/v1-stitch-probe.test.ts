/**
 * S0 â€” complexity probe + tier selection.
 *
 * The contract under test: a single-stream document must produce a Tier-0
 * plan that executes NO pair graph, NO assignment and NO LLM call, and the
 * tier table must move a document up only for measured evidence.
 */
import { describe, expect, it, vi } from "vitest";
import {
  STITCH_CONFIG,
  type StitchConfig,
} from "../src/inngest/functions/v1/stitch/config";
import {
  buildStitchPlan,
  describeTier,
  escalateTier,
  probeComplexity,
  selectTier,
} from "../src/inngest/functions/v1/stitch/probe";
import type {
  ProbeInput,
  ProbePage,
  StitchPlan,
} from "../src/inngest/functions/v1/stitch/types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function page(input: Partial<ProbePage> & { pageNo: number }): ProbePage {
  return {
    fileId: "qpaper",
    streamKey: "qpaper:main",
    printedPaths: [],
    ...input,
  };
}

/** One file, one numbering stream, no cuts, no reprints, no answer rows. */
const singleStreamDocument: ProbeInput = {
  files: ["qpaper"],
  pages: [
    page({ pageNo: 1, printedPaths: [["1"], ["2"]] }),
    page({ pageNo: 2, printedPaths: [["3"], ["4"]] }),
    page({ pageNo: 3, printedPaths: [["5"]] }),
  ],
};

/**
 * Executes a plan the way the orchestrator will, with the forbidden
 * dependencies wired to spies. If a tier ever sneaks a pair graph or an LLM
 * call into the simple case, these assertions fail.
 */
function executePlan(plan: StitchPlan) {
  const pairGraph = vi.fn();
  const assignment = vi.fn();
  const llm = vi.fn();
  const executed: string[] = [];

  for (const stage of plan.stages) {
    executed.push(stage);
    if (stage === "pair-graph") pairGraph();
    if (stage === "assignment") assignment();
  }
  for (const stage of plan.conditionalStages) {
    executed.push(stage);
    if (stage === "resolver" || stage === "context") llm();
  }
  if (plan.usesAdjudicator) llm();

  return { executed, pairGraph, assignment, llm };
}

// ---------------------------------------------------------------------------
// Tier 0 golden
// ---------------------------------------------------------------------------

describe("stitch probe: Tier-0 golden", () => {
  it("measures a single-stream document as trivial", () => {
    expect(probeComplexity(singleStreamDocument)).toEqual({
      files: 1,
      streams: 1,
      cutBoundaries: 0,
      reprintCollisions: 0,
      labelRegressions: 0,
      answerSources: 0,
      unresolvedPairEdges: 0,
    });
    expect(selectTier(probeComplexity(singleStreamDocument))).toBe(0);
  });

  it("plans exactly the linear stages in canonical order", () => {
    const plan = buildStitchPlan(probeComplexity(singleStreamDocument));

    expect(plan.tier).toBe(0);
    expect(plan.configVersion).toBe(STITCH_CONFIG.configVersion);
    expect(plan.stages).toEqual([
      "profile",
      "streams",
      "order",
      "assemble",
      "paths",
      "entities",
      "readiness",
      "figures",
    ]);
    expect(plan.conditionalStages).toEqual([]);
    expect(plan.usesPairGraph).toBe(false);
    expect(plan.usesAssignment).toBe(false);
    expect(plan.usesAdjudicator).toBe(false);
    expect(plan.usesLlm).toBe(false);
    expect(plan.resolverPolicy).toBe("skip");
    expect(plan.reasons).toEqual([
      "single-stream-per-file, no cuts, no reprints",
    ]);
  });

  it("runs the simple case without touching the pair graph or an LLM", () => {
    const plan = buildStitchPlan(probeComplexity(singleStreamDocument));
    const run = executePlan(plan);

    expect(run.executed).toEqual(plan.stages);
    expect(run.pairGraph).not.toHaveBeenCalled();
    expect(run.assignment).not.toHaveBeenCalled();
    expect(run.llm).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Tier table
// ---------------------------------------------------------------------------

describe("stitch probe: tier selection", () => {
  it("promotes a cut document to Tier 1 (linear boundary alignment)", () => {
    const input: ProbeInput = {
      files: ["qpaper"],
      pages: [
        page({ pageNo: 1, printedPaths: [["1"]] }),
        page({ pageNo: 2, printedPaths: [["2"]], opensCut: true }),
        page({ pageNo: 3, printedPaths: [["3"]] }),
      ],
    };

    const probe = probeComplexity(input);
    expect(probe.cutBoundaries).toBe(1);

    const plan = buildStitchPlan(probe);
    expect(plan.tier).toBe(1);
    expect(plan.stages).toContain("boundary-pairs");
    expect(plan.stages).not.toContain("pair-graph");
    expect(plan.usesPairGraph).toBe(false);
    expect(plan.usesLlm).toBe(false);
  });

  it("promotes a second numbering stream in one file to Tier 2", () => {
    const input: ProbeInput = {
      files: ["qpaper"],
      pages: [
        page({ pageNo: 1, streamKey: "set-a", printedPaths: [["1"], ["2"]] }),
        page({ pageNo: 2, streamKey: "set-a", printedPaths: [["3"]] }),
        page({ pageNo: 3, streamKey: "set-b", printedPaths: [["1"], ["2"]] }),
        page({ pageNo: 4, streamKey: "set-b", printedPaths: [["3"]] }),
      ],
    };

    const probe = probeComplexity(input);
    expect(probe.streams).toBe(2);
    expect(probe.streams).toBeGreaterThan(probe.files);

    const plan = buildStitchPlan(probe);
    expect(plan.tier).toBe(2);
    expect(plan.stages).toContain("pair-graph");
    expect(plan.stages).toContain("assignment");
    expect(plan.usesPairGraph).toBe(true);
    expect(plan.usesAssignment).toBe(true);
    expect(plan.usesLlm).toBe(false);
  });

  it("promotes a numbering restart (regression) to Tier 2", () => {
    const input: ProbeInput = {
      files: ["qpaper"],
      pages: [
        page({ pageNo: 1, printedPaths: [["8"], ["9"]] }),
        page({ pageNo: 2, printedPaths: [["10"]] }),
        page({ pageNo: 3, printedPaths: [["1"], ["2"]] }),
      ],
    };

    const probe = probeComplexity(input);
    expect(probe.labelRegressions).toBe(1);
    expect(selectTier(probe)).toBe(2);
  });

  it("promotes a non-adjacent label re-print to Tier 2", () => {
    const input: ProbeInput = {
      files: ["qpaper"],
      pages: [
        page({ pageNo: 1, printedPaths: [["1"], ["2"]] }),
        page({ pageNo: 2, printedPaths: [["3"]] }),
        page({ pageNo: 3, printedPaths: [["1"], ["4"]] }),
      ],
    };

    const probe = probeComplexity(input);
    expect(probe.reprintCollisions).toBe(1);
    expect(selectTier(probe)).toBe(2);
  });

  it("escalates to Tier 3 only for measured ambiguity, resolving to separate + flag with no adjudicator", () => {
    const probe = probeComplexity({
      ...singleStreamDocument,
      unresolvedPairEdges: 2,
    });

    const plan = buildStitchPlan(probe);
    expect(plan.tier).toBe(3);
    expect(plan.stages).toContain("ambiguity-flag");
    expect(plan.usesAdjudicator).toBe(false);
    expect(plan.ambiguityPolicy).toBe("separate-and-flag");
    // Tier 3 is pure: flagging replaces the (not yet built) adjudicator.
    expect(plan.usesLlm).toBe(false);
  });

  it("never demotes on escalation", () => {
    expect(escalateTier(0, 0)).toBe(0);
    expect(escalateTier(1, 0)).toBe(1);
    expect(escalateTier(1, 3)).toBe(3);
    expect(escalateTier(3, 0)).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Conditional stages
// ---------------------------------------------------------------------------

describe("stitch probe: conditional stages", () => {
  it("keeps the resolver skipped when nothing is unresolved", () => {
    const plan = buildStitchPlan(probeComplexity(singleStreamDocument), {
      unresolvedCandidates: 0,
    });
    expect(plan.conditionalStages).toEqual([]);
    expect(plan.usesLlm).toBe(false);
  });

  it("adds the resolver (and only then an LLM) for leftover entities", () => {
    const plan = buildStitchPlan(probeComplexity(singleStreamDocument), {
      unresolvedCandidates: 3,
    });
    expect(plan.conditionalStages).toEqual(["resolver"]);
    expect(plan.resolverPolicy).toBe("conditional");
    expect(plan.usesLlm).toBe(true);
  });

  it("adds context and persist only when requested", () => {
    const plan = buildStitchPlan(probeComplexity(singleStreamDocument), {
      issueCandidates: 2,
      persistRequested: true,
    });
    expect(plan.conditionalStages).toEqual(["context", "persist"]);
    expect(plan.usesLlm).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Determinism & config
// ---------------------------------------------------------------------------

describe("stitch probe: determinism", () => {
  it("yields an identical probe for shuffled page input", () => {
    const ordered = singleStreamDocument.pages;
    const shuffled: ProbeInput = {
      files: singleStreamDocument.files,
      pages: [ordered[2], ordered[0], ordered[1]],
    };

    expect(probeComplexity(shuffled)).toEqual(
      probeComplexity(singleStreamDocument),
    );
    expect(buildStitchPlan(probeComplexity(shuffled))).toEqual(
      buildStitchPlan(probeComplexity(singleStreamDocument)),
    );
  });

  it("excludes irrelevant pages from every count", () => {
    const input: ProbeInput = {
      files: ["qpaper"],
      pages: [
        page({ pageNo: 1, printedPaths: [["1"]] }),
        page({ pageNo: 2, isRelevant: false, streamKey: "cover" }),
      ],
    };
    expect(probeComplexity(input).streams).toBe(1);
  });
});

describe("stitch config: tier thresholds are live", () => {
  const cutDocument: ProbeInput = {
    files: ["qpaper"],
    pages: [
      page({ pageNo: 1, printedPaths: [["1"]], closesCut: true }),
      page({ pageNo: 2, printedPaths: [["2"]], opensCut: true }),
    ],
  };

  const riftDocument: ProbeInput = {
    files: ["qpaper"],
    pages: [
      page({ pageNo: 1, streamKey: "set-a", printedPaths: [["1"]] }),
      page({ pageNo: 2, streamKey: "set-b", printedPaths: [["1"]] }),
    ],
  };

  it("drops back to Tier 0 when the cut threshold is not met", () => {
    const probe = probeComplexity(cutDocument);
    expect(probe.cutBoundaries).toBe(1);
    expect(selectTier(probe)).toBe(1);

    const stricter: StitchConfig = {
      ...STITCH_CONFIG,
      tiers: { ...STITCH_CONFIG.tiers, pairGraphMinCutBoundaries: 2 },
    };

    expect(selectTier(probe, stricter)).toBe(0);
    const plan = buildStitchPlan(probe, {}, stricter);
    expect(plan.tier).toBe(0);
    expect(plan.stages).not.toContain("boundary-pairs");
  });

  it("ignores extra streams below the assignment threshold", () => {
    const probe = probeComplexity(riftDocument);
    expect(probe.streams).toBe(2);
    expect(selectTier(probe)).toBe(2);

    const relaxed: StitchConfig = {
      ...STITCH_CONFIG,
      tiers: { ...STITCH_CONFIG.tiers, assignmentMinStreams: 3 },
    };

    expect(selectTier(probe, relaxed)).toBe(0);
    expect(buildStitchPlan(probe, {}, relaxed).usesPairGraph).toBe(false);
  });
});

describe("stitch config", () => {
  it("is deeply frozen and versioned", () => {
    expect(Object.isFrozen(STITCH_CONFIG)).toBe(true);
    expect(Object.isFrozen(STITCH_CONFIG.guards)).toBe(true);
    expect(Object.isFrozen(STITCH_CONFIG.probe)).toBe(true);
    expect(STITCH_CONFIG.configVersion).toBe("stitch-config-v1");
    expect(STITCH_CONFIG.ambiguity.policy).toBe("separate-and-flag");
  });

  it("describes the tier evidence for logs", () => {
    expect(describeTier(probeComplexity(singleStreamDocument))).toEqual([
      "single-stream-per-file, no cuts, no reprints",
    ]);
    expect(
      describeTier(
        probeComplexity({
          files: ["qpaper"],
          pages: [
            page({ pageNo: 1, printedPaths: [["1"]] }),
            page({ pageNo: 2, printedPaths: [["2"]], opensCut: true }),
          ],
        }),
      ),
    ).toEqual(["cut-boundaries:1"]);
  });
});


