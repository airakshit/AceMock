/**
 * S1 â€” page profile + stream-input builders.
 *
 * These tests pin the translation of the new page-boundary contract into the
 * probe's signals, and prove the important claim: a clean multi-file document
 * (question paper + solutions paper) is still Tier 0, while a single file
 * carrying two numbering series is not.
 */
import { describe, expect, it } from "vitest";
import { buildStitchPlan, probeComplexity, selectTier } from "../src/inngest/functions/v1/stitch/probe";
import {
  buildPageProfiles,
  buildProbeInput,
  buildStreamInputs,
  canonicalPath,
} from "../src/inngest/functions/v1/stitch/profile";
import type {
  ProfileBoundary,
  PageProfileDocument,
  PageProfileInput,
  ProfileEntity,
} from "../src/inngest/functions/v1/stitch/profile";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CLEAN_BOUNDARY: ProfileBoundary = {
  top: { cutoff: false, firstLabelPath: null },
  bottom: { lastLabelPath: null, lastPieceCutOff: false },
};

function boundary(overrides: {
  top?: Partial<ProfileBoundary["top"]>;
  bottom?: Partial<ProfileBoundary["bottom"]>;
}): ProfileBoundary {
  return {
    top: { ...CLEAN_BOUNDARY.top, ...overrides.top },
    bottom: { ...CLEAN_BOUNDARY.bottom, ...overrides.bottom },
  };
}

function page(
  input: Partial<PageProfileInput> & { fileId: string; pageNo: number },
): PageProfileInput {
  return { boundary: CLEAN_BOUNDARY, entities: [], ...input };
}

function question(path?: string[]): ProfileEntity {
  return { path, parts: ["question"] };
}

function solution(path?: string[]): ProfileEntity {
  return { path, parts: ["solution"] };
}

// ---------------------------------------------------------------------------
// Multi-file documents
// ---------------------------------------------------------------------------

describe("stitch profile: multi-file document", () => {
  const multiFile: PageProfileDocument = {
    files: ["qpaper", "solutions"],
    pages: [
      // Deliberately supplied out of document order.
      page({
        fileId: "solutions",
        pageNo: 2,
        answerRowCount: 2,
        answerSourceId: "solutions",
      }),
      page({
        fileId: "qpaper",
        pageNo: 1,
        entities: [question(["1"]), question(["2"])],
      }),
      page({
        fileId: "solutions",
        pageNo: 1,
        entities: [{ path: ["1"], parts: ["answer"] }],
        answerRowCount: 3,
        answerSourceId: "solutions",
      }),
      page({
        fileId: "qpaper",
        pageNo: 2,
        entities: [question(["3"]), solution(["3"])],
      }),
    ],
  };

  it("orders profiles by file order then page number", () => {
    const profiles = buildPageProfiles(multiFile);
    expect(profiles.map((profile) => `${profile.fileId}:${profile.pageNo}`)).toEqual([
      "qpaper:1",
      "qpaper:2",
      "solutions:1",
      "solutions:2",
    ]);
  });

  it("assigns one provisional stream per file", () => {
    const profiles = buildPageProfiles(multiFile);
    expect(profiles.map((profile) => profile.streamKey)).toEqual([
      "qpaper:main",
      "qpaper:main",
      "solutions:main",
      "solutions:main",
    ]);
  });

  it("keeps a clean question + solutions paper at Tier 0", () => {
    const probe = probeComplexity(buildProbeInput(multiFile));

    expect(probe).toEqual({
      files: 2,
      streams: 2,
      cutBoundaries: 0,
      reprintCollisions: 0,
      labelRegressions: 0,
      answerSources: 1,
      unresolvedPairEdges: 0,
    });
    expect(selectTier(probe)).toBe(0);
    expect(buildStitchPlan(probe).stages).not.toContain("pair-graph");
  });

  it("promotes a second numbering series inside one file to Tier 2", () => {
    const rift: PageProfileDocument = {
      files: ["qpaper"],
      pages: [
        page({ fileId: "qpaper", pageNo: 1, entities: [question(["1"])] }),
        page({ fileId: "qpaper", pageNo: 2, entities: [question(["2"])] }),
        page({
          fileId: "qpaper",
          pageNo: 3,
          streamHint: "qpaper:set-b",
          entities: [question(["1"])],
        }),
      ],
    };

    const probe = probeComplexity(buildProbeInput(rift));
    expect(probe.streams).toBe(2);
    expect(probe.files).toBe(1);
    expect(selectTier(probe)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Cut pages
// ---------------------------------------------------------------------------

describe("stitch profile: cut pages", () => {
  it("translates the boundary contract into opensCut/closesCut", () => {
    const profiles = buildPageProfiles({
      files: ["qpaper"],
      pages: [
        page({
          fileId: "qpaper",
          pageNo: 1,
          boundary: boundary({
            bottom: { lastLabelPath: ["10"], lastPieceCutOff: true },
          }),
          entities: [question(["10"])],
        }),
        page({
          fileId: "qpaper",
          pageNo: 2,
          boundary: boundary({ top: { cutoff: true, firstLabelPath: null } }),
        }),
      ],
    });

    const [first, second] = profiles;
    expect(first.closesCut).toBe(true);
    expect(first.opensCut).toBe(false);
    expect(first.lastLabelPath).toEqual(["10"]);
    expect(second.opensCut).toBe(true);
    expect(second.firstLabelPath).toBeNull();
    expect(second.issues).toContain("continuation-without-label");
  });

  it("counts one cut boundary per adjacent cut pair and escalates to Tier 1", () => {
    const cutDocument: PageProfileDocument = {
      files: ["qpaper"],
      pages: [
        page({
          fileId: "qpaper",
          pageNo: 1,
          boundary: boundary({
            bottom: { lastLabelPath: ["10"], lastPieceCutOff: true },
          }),
          entities: [question(["10"])],
        }),
        page({
          fileId: "qpaper",
          pageNo: 2,
          boundary: boundary({ top: { cutoff: true, firstLabelPath: null } }),
        }),
        page({ fileId: "qpaper", pageNo: 3, entities: [question(["11"])] }),
      ],
    };

    const probe = probeComplexity(buildProbeInput(cutDocument));
    expect(probe.cutBoundaries).toBe(1);
    expect(selectTier(probe)).toBe(1);

    const plan = buildStitchPlan(probe);
    expect(plan.stages).toContain("boundary-pairs");
    expect(plan.usesPairGraph).toBe(false);
    expect(plan.usesLlm).toBe(false);
  });

  it("does not double-count a cut declared by both halves", () => {
    const cutDocument: PageProfileDocument = {
      files: ["qpaper"],
      pages: [
        page({ fileId: "qpaper", pageNo: 1, entities: [question(["1"])] }),
        page({
          fileId: "qpaper",
          pageNo: 2,
          // This page both continues page 1 and is cut at its own bottom.
          boundary: boundary({
            top: { cutoff: true, firstLabelPath: ["2"] },
            bottom: { lastLabelPath: ["2"], lastPieceCutOff: true },
          }),
          entities: [question(["2"])],
        }),
        page({
          fileId: "qpaper",
          pageNo: 3,
          boundary: boundary({ top: { cutoff: true, firstLabelPath: null } }),
        }),
      ],
    };

    const probe = probeComplexity(buildProbeInput(cutDocument));
    expect(probe.cutBoundaries).toBe(2);
  });

  it("flags a cut page that printed no last label", () => {
    const [profile] = buildPageProfiles({
      files: ["qpaper"],
      pages: [
        page({
          fileId: "qpaper",
          pageNo: 1,
          boundary: boundary({
            bottom: { lastLabelPath: null, lastPieceCutOff: true },
          }),
        }),
      ],
    });

    expect(profile.issues).toContain("cut-without-last-label");
  });
});

// ---------------------------------------------------------------------------
// Profile content
// ---------------------------------------------------------------------------

describe("stitch profile: content shaping", () => {
  it("canonicalizes and de-duplicates printed paths", () => {
    const [profile] = buildPageProfiles({
      files: ["qpaper"],
      pages: [
        page({
          fileId: "qpaper",
          pageNo: 1,
          entities: [
            question(["Q.4"]),
            solution(["4."]),
            question(["4", "(ii)"]),
          ],
        }),
      ],
    });

    expect(profile.printedPaths).toEqual([["4"], ["4", "ii"]]);
    expect(profile.entityCounts.question).toBe(2);
    expect(profile.entityCounts.solution).toBe(1);
  });

  it("flags unlabeled question entities and ignores passages", () => {
    const [profile] = buildPageProfiles({
      files: ["qpaper"],
      pages: [
        page({
          fileId: "qpaper",
          pageNo: 1,
          entities: [
            question(),
            { path: ["1"], parts: ["passage"] },
            { path: [], parts: ["passage"] },
          ],
        }),
      ],
    });

    expect(profile.printedPaths).toEqual([]);
    expect(profile.issues).toContain("unlabeled-question-entity");
  });

  it("derives answer rows from answer-only entities when no count is given", () => {
    const [profile] = buildPageProfiles({
      files: ["solutions"],
      pages: [
        page({
          fileId: "solutions",
          pageNo: 1,
          answerSourceId: "solutions",
          entities: [
            { path: ["1"], parts: ["answer"] },
            { path: ["2"], parts: ["answer"] },
            { path: ["3"], parts: ["solution", "answer"] },
          ],
        }),
      ],
    });

    expect(profile.answerRowCount).toBe(2);
    expect(profile.answerSourceId).toBe("solutions");
  });

  it("canonicalPath collapses empty and irrelevant chains", () => {
    expect(canonicalPath(["Q.7)"])).toEqual(["7"]);
    expect(canonicalPath([])).toBeNull();
    expect(canonicalPath(null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Stream inputs
// ---------------------------------------------------------------------------

describe("stitch profile: stream inputs", () => {
  it("groups ordered pages per stream and counts their cuts", () => {
    const profiles = buildPageProfiles({
      files: ["qpaper", "solutions"],
      pages: [
        page({ fileId: "qpaper", pageNo: 3, entities: [question(["3"])] }),
        page({
          fileId: "qpaper",
          pageNo: 1,
          boundary: boundary({
            bottom: { lastLabelPath: ["1"], lastPieceCutOff: true },
          }),
          entities: [question(["1"])],
        }),
        page({
          fileId: "qpaper",
          pageNo: 2,
          boundary: boundary({ top: { cutoff: true, firstLabelPath: ["2"] } }),
          entities: [question(["2"])],
        }),
        page({ fileId: "solutions", pageNo: 1, answerRowCount: 1 }),
      ],
    });

    const streams = buildStreamInputs(profiles);

    expect(streams.map((stream) => stream.streamKey)).toEqual([
      "qpaper:main",
      "solutions:main",
    ]);
    expect(streams[0].fileId).toBe("qpaper");
    expect(streams[0].pages.map((entry) => entry.pageNo)).toEqual([1, 2, 3]);
    expect(streams[0].cutBoundaries).toBe(1);
    expect(streams[1].cutBoundaries).toBe(0);
  });
});


