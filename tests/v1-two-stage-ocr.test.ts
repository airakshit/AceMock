import { describe, expect, it } from "vitest";
import {
  collectStage2Entities,
  mergeStage1AndStage2,
  parsePartialStructuredOCR,
  parseStage2BoundingBoxes,
} from "../src/inngest/functions/v1/ocr-page/utils";
import type {
  PartialPageParseResult,
  Stage2BoundingBoxResult,
} from "../src/inngest/functions/v1/ocr-page/partial-schemas";
import {
  buildStage2BoundingBoxPrompt,
  structuredTextExtractionPromptV1,
} from "../src/inngest/functions/v1/ocr-page/prompts";

/** Parses a stage-1 response and asserts it survived validation. */
function stage1(raw: unknown): PartialPageParseResult {
  const result = parsePartialStructuredOCR(JSON.stringify(raw));
  expect(result.survivedValidation).toBe(true);
  expect(result.parsedStructuredData).toBeDefined();
  return result.parsedStructuredData!;
}

/** Parses a raw stage-2 response and asserts it survived validation. */
function stage2(items: unknown[]): Stage2BoundingBoxResult {
  const result = parseStage2BoundingBoxes(JSON.stringify({ items }));
  expect(result.survivedValidation).toBe(true);
  expect(result.parsedStructuredData).toBeDefined();
  return result.parsedStructuredData!;
}

const nativeBox = { xMin: 100, yMin: 200, xMax: 300, yMax: 400 };
const unitBox = { xMin: 0.1, yMin: 0.2, xMax: 0.3, yMax: 0.4 };

describe("V1 two-stage OCR: stage-1 parsing", () => {
  it("drops a page whose entities are all null instead of failing it", () => {
    // The model echoed back an entities array of pure nulls Ã¢â‚¬â€ model noise,
    // not an extraction failure. A literal `[null, ...]` array is tolerated
    // at the schema level too.
    const result = parsePartialStructuredOCR(
      JSON.stringify({
        isRelevant: true,
        hasAnyFigure: true,
        top: { firstLabelPath: null },
        bottom: { lastLabelPath: null, lastPieceCutOff: false },
        sections: null,
        entities: [null, null],
      }),
    );
    expect(result.survivedValidation).toBe(true);
    expect(result.parsedStructuredData!.entities).toEqual([]);
  });

  it("drops null/empty entities from a mixed page and keeps the real ones", () => {
    const result = parsePartialStructuredOCR(
      JSON.stringify({
        isRelevant: true,
        hasAnyFigure: true,
        top: { firstLabelPath: null },
        bottom: { lastLabelPath: null, lastPieceCutOff: false },
        sections: null,
        entities: [
          null,
          // All fields null -> collapses to an empty object after
          // nullsToUndefined; still just noise.
          { path: null, question: null, solution: null, options: null, answerKey: null },
          // A bare printed path with nothing extractable Ã¢â‚¬â€ dropped too.
          { path: ["12"] },
          {
            path: ["1"],
            question: { text: "q", needsFigure: false, isStandalone: false },
            solution: null,
            options: null,
            answerKey: null,
          },
        ],
      }),
    );
    expect(result.survivedValidation).toBe(true);
    expect(result.parsedStructuredData!.entities).toHaveLength(1);
    expect(result.parsedStructuredData!.entities[0].question?.text).toBe("q");
  });

  it("parses path-identified entities and drops legacy figure flags", () => {
    const parsed = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["4", "ii"],
          passage: null,
          question: {
            text: "Sub question (ii).",
            // Legacy stage-1 figure flags are no longer part of the schema;
            // unknown keys are stripped, never surfaced.
            needsFigure: false,
            marks: null,
            subject: "grammar",
            isStandalone: true,
          },
          solution: null,
          options: [
            { label: "A", text: "a" },
            { label: "B", text: null },
          ],
          answerKey: "C",
          answerValue: null,
          // Stage 1 makes no figure verdict any more; the key is stripped.
          needsFigure: true,
        },
      ],
    });

    const entity = parsed.entities[0];
    expect(entity.path).toEqual(["4", "ii"]);
    expect(entity).not.toHaveProperty("needsFigure");
    expect(entity.question?.text).toBe("Sub question (ii).");
    expect(entity.question).not.toHaveProperty("needsFigure");
    expect(entity.options?.[0]?.text).toBe("a");
    expect(entity.options?.[1]?.text).toBeUndefined();
    expect(entity.options?.[1]).not.toHaveProperty("needsFigure");
    expect(entity.answerKey).toBe("C");
  });

    it("moves a pathless first entity into top.continuation", () => {
    // Contract: unlabelled page-top content is NOT an entity â€” its path lives
    // on the previous page, so it can only live in `top.continuation`.
    const parsed = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: null,
          question: {
            text: "...continued.",
            needsFigure: false,
            marks: null,
            subject: null,
            isStandalone: true,
          },
          solution: null,
          options: null,
          answerKey: null,
          answerValue: null,
        },
      ],
    });
    expect(parsed.entities).toHaveLength(0);
    expect(parsed.top.cutoff).toBe(true);
    expect(parsed.top.continuation?.question?.text).toBe("...continued.");
  });

  it("parses an options array with printed labels into the A-D slots", () => {
    const parsed = stage1({
      isRelevant: true,
      hasAnyFigure: false,
      top: { firstLabelPath: ["5"] },
      bottom: { lastLabelPath: ["5"], lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["5"],
          question: { text: "Pick one", isStandalone: true },
          solution: null,
          options: [
            { label: "(b)", text: "second" },
            { label: null, text: "third" },
          ],
          answerKey: null,
        },
      ],
    });

    // The list keeps printed order; the marker is cleaned to its bare label.
    expect(parsed.entities[0].options).toEqual([
      { label: "B", text: "second" },
      { label: null, text: "third" },
    ]);
  });

  it("places a page-split option by its printed label, not by position", () => {
    const parsed = stage1({
      isRelevant: true,
      hasAnyFigure: false,
      top: {
        firstLabelPath: null,
        continuation: {
          question: null,
          solution: null,
          passage: null,
          answerKey: null,
          issues: [],
          options: [{ label: "(d)", text: "fourth" }],
        },
      },
      bottom: { lastLabelPath: ["7"], lastPieceCutOff: false },
      sections: null,
      entities: [],
    });

    expect(parsed.top.continuation?.options).toEqual([
      { label: "D", text: "fourth" },
    ]);
  });
});

describe("V1 two-stage OCR: collectStage2Entities", () => {
  it("sends every content entity with its texts â€” no stage-1 figure judgement", () => {
    const parsed = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["9"],
          question: { text: "q", isStandalone: false },
          solution: { text: "s", isStandalone: false },
          options: [
            { label: "A", text: null },
            { label: "B", text: "b" },
          ],
          answerKey: null,
        },
        {
          path: ["10"],
          question: { text: "q2", isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
        },
        {
          // Answer row: answerKey/answerValue only, no figure can be needed.
          path: ["11"],
          question: null,
          solution: { text: null, isStandalone: false, answerValue: "42" },
          options: null,
          answerKey: "B",
        },
      ],
    });

    expect(collectStage2Entities(parsed)).toEqual([
      {
        path: ["9"],
        questionText: "q",
        solutionText: "s",
        // Option A printed no text (a diagram-only option): it is supplied
        // with an empty string so stage 2 can box its diagram.
        optionTexts: { A: "", B: "b" },
      },
      { path: ["10"], questionText: "q2" },
    ]);
  });

  it("sends only the blocks stage 1 flagged as possibly needing a figure", () => {
    const parsed = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["1"],
          question: { text: "q1", canNeedFigure: false },
          solution: null,
          options: null,
          answerKey: null,
        },
        {
          path: ["2"],
          question: { text: "q2", canNeedFigure: true },
          solution: null,
          options: null,
          answerKey: null,
        },
        {
          // A flagged solution is analysed on its own, without the question
          // stage 1 ruled out â€” the two flags are independent.
          path: ["3"],
          question: { text: "q3", canNeedFigure: false },
          solution: { text: "s3", canNeedFigure: true },
          options: null,
          answerKey: null,
        },
        {
          path: ["4"],
          question: { text: "q4", canNeedFigure: false },
          solution: { text: "s4", canNeedFigure: false },
          options: [{ label: "A", text: "a4" }],
          answerKey: null,
        },
      ],
    });

    expect(collectStage2Entities(parsed)).toEqual([
      { path: ["2"], questionText: "q2" },
      { path: ["3"], solutionText: "s3" },
    ]);
  });

  it("keeps a figure-only block so stage 2 can find its diagram", () => {
    const parsed = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["4", "ii"],
          question: { text: "", isStandalone: true },
          solution: null,
          options: null,
          answerKey: null,
        },
      ],
    });

    // The block prints no words â€” very likely a diagram-only stem. Stage 2
    // must know it exists even though there is no text to analyse; the empty
    // string distinguishes "question block with no words" from "no question".
    expect(collectStage2Entities(parsed)).toEqual([
      { path: ["4", "ii"], questionText: "" },
    ]);
  });

  it("merges every unlabeled content entity into the single null stage-2 slot", () => {
    const ambiguous = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: null,
          question: { text: "q1", isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
        },
        {
          path: null,
          question: { text: "q2", isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
        },
      ],
    });

    expect(collectStage2Entities(ambiguous)).toEqual([
      { path: null, questionText: "q1\nq2" },
    ]);
  });

  it("merges two entities that share one printed path", () => {
    const parsed = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["5"],
          question: { text: "stem", isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
        },
        {
          path: ["5"],
          question: null,
          solution: { text: "solution", isStandalone: false },
          options: null,
          answerKey: null,
        },
      ],
    });

    expect(collectStage2Entities(parsed)).toEqual([
      { path: ["5"], questionText: "stem", solutionText: "solution" },
    ]);
  });

  it("merges stage-1 and stage-2 with native 0-1000 -> 0-1 rescale", () => {
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["2"],
          question: {
            text: "Which circuit?",
            needsFigure: true,
            isStandalone: false,
          },
          solution: null,
          options: [
            { label: "A", text: null },
            { label: "B", text: "text b" },
          ],
          answerKey: "A",
          answerValue: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: ["2"],
        figures: [{ kind: "question", boundingBox: nativeBox }],
        optionFigures: { A: nativeBox, B: null, C: null, D: null },
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    const entity = merged.entities[0];

    expect(entity.question?.figures).toEqual([unitBox]);
    expect(entity.options?.[0]?.figure).toEqual(unitBox);
    expect(entity.options?.[0]?.text).toBeUndefined();
    expect(entity.options?.[1]).toEqual({ label: "B", text: "text b" });
    expect(entity.solution).toBeUndefined();
  });

  it("merges the unlabeled continuation entity against the null-path stage-2 item", () => {
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: null,
          question: { text: "...continued", needsFigure: true, isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: null,
        figures: [{ kind: "question", boundingBox: nativeBox }],
        optionFigures: null,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    expect(merged.boundary.top.continuation?.question?.figures).toEqual([
      unitBox,
    ]);
  });

  it("tolerates a duplicated stage-2 path (stage 2 reads the page alone)", () => {
    // Stage 2 no longer echoes an inventory: a repeated path is model noise.
    // The first item wins, the duplicate is warned about, the page survives.
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["1"],
          question: { text: "q", needsFigure: true, isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: ["1"],
        figures: [{ kind: "question", boundingBox: nativeBox }],
        optionFigures: null,
      },
      {
        path: ["1"],
        figures: [],
        optionFigures: null,
      },
    ]);
    const merged = mergeStage1AndStage2(s1, s2);
    expect(merged.entities[0].question?.figures).toEqual([unitBox]);
  });

  it("merges two unlabeled entities and reports no false failures", () => {
    // Only the FIRST pathless entity is sent to stage 2. With no stage-2
    // items at all there is no verdict to record â€” the page never fails and
    // neither entity is marked unresolved.
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: null,
          question: { text: "q1", isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
        },
        {
          path: null,
          question: { text: "q2", isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
        },
      ],
    });

    const merged = mergeStage1AndStage2(s1, { items: [] });
    // Both pathless blocks are the page-top continuation, so they are folded
    // into the ONE slot stage 2 can address: nothing is dropped, and no
    // unidentifiable entity is left behind in "entities".
    expect(merged.boundary.top.continuation?.question?.text).toBe("q1\nq2");
    expect(merged.boundary.top.continuation?.question?.figures).toEqual([]);
    expect(merged.boundary.top.continuation?.figureNotFound).toBeUndefined();
    expect(merged.entities).toEqual([]);
  });

  it("binds the single null stage-2 item to the merged continuation", () => {
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: null,
          question: { text: "q1", isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
        },
        {
          path: null,
          question: { text: "q2", isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: null,
        figures: [{ kind: "question", boundingBox: nativeBox }],
        optionFigures: null,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    // The null item binds to the merged continuation â€” the only block it can
    // address â€” and no second pathless block survives to inherit its boxes.
    expect(merged.boundary.top.continuation?.question?.figures).toEqual([
      unitBox,
    ]);
    expect(merged.entities).toEqual([]);
  });
});

describe("V1 two-stage OCR: merge (tolerant Ã¢â‚¬â€ stage-2 slips never fail the page)", () => {
  it("binds each figure by its own kind â€” a solution box never reaches the question", () => {
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: ["2"] },
      bottom: { lastLabelPath: ["2"], lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["2"],
          question: {
            text: "In the given circuit, find the current.",
            isStandalone: false,
          },
          solution: {
            text: "Reading the diagram, the equivalent resistance is 6 ohms.",
          },
          options: null,
          answerKey: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: ["2"],
        // Only the solution prints a diagram here. The kind rides on the box,
        // so it cannot land on the question stem.
        figures: [{ kind: "solution", boundingBox: nativeBox }],
        optionFigures: null,
        needsFigure: true,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    const entity = merged.entities[0];
    expect(entity.question?.figures).toEqual([]);
    expect(entity.solution?.figures).toEqual([unitBox]);
  });

  it("ignores an unrequested stage-2 path with a warning instead of throwing", () => {
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [],
    });
    const s2 = stage2([
      {
        path: ["7"],
        figures: [{ kind: "question", boundingBox: nativeBox }],
        optionFigures: null,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    // The hallucinated item is dropped wholesale; the page itself survives.
    expect(merged.entities).toHaveLength(0);
  });

  it("marks figureNotFound when stage-2 judged needsFigure=true but resolved no box", () => {
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["1"],
          question: { text: "q", isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: ["1"],
        figures: [],
        optionFigures: null,
        needsFigure: true,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    const entity = merged.entities[0];
    expect(entity.question?.text).toBe("q");
    expect(entity.question?.figures).toEqual([]);
    expect(entity.figureNotFound).toBe(true);
  });

  it("attaches stage-2 figures even when stage 1's text looked self-contained", () => {
    // Stage 2 owns the figure decision: stage 1's transcription says
    // nothing about figures, so a box it reports is authoritative.
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["1"],
          question: { text: "q", isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: ["1"],
        figures: [{ kind: "question", boundingBox: nativeBox }],
        optionFigures: null,
        needsFigure: true,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    const entity = merged.entities[0];
    expect(entity.question?.figures).toEqual([unitBox]);
    expect(entity.figureNotFound).toBe(false);
  });

  it("degrades option figures the same way (text-only option, figureNotFound=true)", () => {
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["3"],
          question: { text: "q", needsFigure: false, isStandalone: false },
          solution: null,
          options: [
            { label: "A", text: "alpha" },
            { label: "B", text: "beta" },
          ],
          answerKey: null,
          answerValue: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: ["3"],
        figures: [],
        // Stage-2 lost the option A box entirely.
        optionFigures: { A: null, B: null, C: null, D: null },
        needsFigure: true,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    const entity = merged.entities[0];
    expect(entity.options?.[0]).toEqual({ label: "A", text: "alpha" });
    expect(entity.options?.[1]).toEqual({ label: "B", text: "beta" });
    expect(entity.figureNotFound).toBe(true);
  });

  it("propagates noMatchingFigure=true as figureNotFound", () => {
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["5"],
          question: {
            text: "In the given circuit, find the current.",
            needsFigure: true,
            isStandalone: false,
          },
          solution: null,
          options: null,
          answerKey: null,
          answerValue: null,
        },
        {
          path: ["6"],
          question: { text: "q6", needsFigure: true, isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
          answerValue: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: ["5"],
        figures: [],
        optionFigures: null,
        // The model read "In the given circuit..." and found no matching
        // diagram Ã¢â‚¬â€ a confident negative.
        noMatchingFigure: true,
      },
      {
        path: ["6"],
        figures: [{ kind: "question", boundingBox: nativeBox }],
        optionFigures: null,
        noMatchingFigure: false,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    expect(merged.entities[0].figureNotFound).toBe(true);
    // A found diagram is unaffected.
    expect(merged.entities[1].figureNotFound).toBe(false);
  });

  it("stage-2 needsFigure=false overrides a stage-1 true flag and clears all figure issues", () => {
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["5"],
          question: {
            text: "A car accelerates uniformly from rest to 20 m/s in 8 s. The distance covered is:",
            needsFigure: true,
            isStandalone: false,
          },
          solution: null,
          options: null,
          answerKey: null,
          answerValue: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: ["5"],
        figures: [],
        optionFigures: null,
        // Stage 2 re-judged: the text is fully self-contained, the option
        // values are derivable from it alone â€” the stage-1 flag was a
        // false positive (a neighboring question's diagram sat nearby).
        needsFigure: false,
        noMatchingFigure: false,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    // The override clears the figure issue entirely.
    expect(merged.entities[0].figureNotFound).toBe(false);
    // No figure content attaches to the overridden entity.
    expect(merged.entities[0].question?.figures).toEqual([]);
  });

  it("stage-2 needsFigure=false ignores boxes it still reported", () => {
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["5"],
          question: {
            text: "From the figure, find x.",
            needsFigure: true,
            isStandalone: false,
          },
          solution: null,
          options: null,
          answerKey: null,
          answerValue: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: ["5"],
        // Contradictory output: needsFigure=false WITH boxes â€” the override
        // wins, boxes are dropped.
        figures: [{ kind: "question", boundingBox: nativeBox }],
        optionFigures: null,
        needsFigure: false,
        noMatchingFigure: false,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    expect(merged.entities[0].question?.figures).toEqual([]);
    // The override clears the figure issue entirely.
    expect(merged.entities[0].figureNotFound).toBe(false);
  });

  it("propagates noMatchingFigure only for the entity that reported it", () => {
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["5"],
          question: {
            text: "In the given circuit, find the current.",
            needsFigure: true,
            isStandalone: false,
          },
          solution: null,
          options: null,
          answerKey: null,
          answerValue: null,
        },
        {
          path: ["6"],
          question: { text: "q6", needsFigure: true, isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
          answerValue: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: ["5"],
        figures: [],
        optionFigures: null,
        // Diagrams exist on the page (misprinted beside a neighbor), but
        // none matches "In the given circuit..." â€” a confident negative.
        noMatchingFigure: true,
      },
      {
        path: ["6"],
        figures: [{ kind: "question", boundingBox: nativeBox }],
        optionFigures: null,
        // A found diagram: the negative must NOT leak through.
        noMatchingFigure: false,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    expect(merged.entities[0].figureNotFound).toBe(true);
    expect(merged.entities[1].figureNotFound).toBe(false);
  });

  it("carries stage-2's figureDescription only when a figure was actually found", () => {
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["9"],
          question: {
            text: "In the given circuit, find the current.",
            needsFigure: true,
            isStandalone: false,
          },
          solution: null,
          options: null,
          answerKey: null,
          answerValue: null,
        },
        {
          path: ["10"],
          question: { text: "q10", needsFigure: true, isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
          answerValue: null,
        },
        {
          path: ["11"],
          question: { text: "q11", needsFigure: true, isStandalone: false },
          solution: null,
          options: null,
          answerKey: null,
          answerValue: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: ["9"],
        figures: [{ kind: "question", boundingBox: nativeBox }],
        optionFigures: null,
        figureDescription:
          "A series-parallel resistor network across a 12 V battery; R1 and R2 labels printed inside.",
      },
      {
        path: ["10"],
        figures: [],
        optionFigures: null,
        noMatchingFigure: true,
        // Nothing was found â€” the model must not describe the figure it
        // EXPECTED from the question text.
        figureDescription: "A circuit that was never found.",
      },
      {
        path: ["11"],
        figures: [{ kind: "question", boundingBox: nativeBox }],
        optionFigures: null,
        // Stage-2 override: needsFigure=false drops the boxes AND any
        // description â€” no figure content attaches at all.
        needsFigure: false,
        noMatchingFigure: false,
        figureDescription: "A diagram for a question that needs none.",
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    expect(merged.entities[0].figureDescription).toBe(
      "A series-parallel resistor network across a 12 V battery; R1 and R2 labels printed inside.",
    );
    expect(merged.entities[1].figureDescription).toBeUndefined();
    expect(merged.entities[2].figureDescription).toBeUndefined();
  });
});

describe("V1 two-stage OCR: prompt contracts", () => {
  it("stage 1 reports content issues but makes no figure verdict", () => {
    expect(structuredTextExtractionPromptV1).not.toContain("needsFigure");
    expect(structuredTextExtractionPromptV1).toContain("missing_question_text");
    expect(structuredTextExtractionPromptV1).toContain("incomplete_option_text");
    // Figure problems belong to stage 2, not to stage 1's issue list.
    expect(structuredTextExtractionPromptV1).not.toContain("missing_figure");
    expect(structuredTextExtractionPromptV1).toContain("hasAnyFigure");
    expect(structuredTextExtractionPromptV1).toContain(
      "ADJACENCY IS STILL ZERO EVIDENCE",
    );
    // The possibility screen that filters stage 2's input.
    expect(structuredTextExtractionPromptV1).toContain("canNeedFigure");
    expect(structuredTextExtractionPromptV1).toContain(
      "POSSIBILITY SCREEN, not a verdict",
    );
  });

  it("stage 2 receives the stage-1 blocks and decides need from their text", () => {
    const prompt = buildStage2BoundingBoxPrompt(7, [
      {
        path: ["4", "ii"],
        questionText: "From the given circuit, the current is:",
        optionTexts: { A: "$2\\text{ A}$" },
      },
      { path: null, questionText: "A sphere rolls down the incline shown." },
    ]);

    expect(prompt).toContain("page 7");
    // The transcribed blocks ARE passed in, with their paths and text.
    expect(prompt).toContain('"path": [\n   "4",\n   "ii"\n  ]');
    expect(prompt).toContain("From the given circuit, the current is:");
    expect(prompt).toContain("A sphere rolls down the incline shown.");
    // The model must not identify blocks itself and must judge from the text.
    expect(prompt).toContain("do NOT identify blocks");
    expect(prompt).toContain("ONLY source of content");
    expect(prompt).toContain("JUDGE ONLY THE SUPPLIED TEXT");
    expect(prompt).toContain("VERIFY THE MATCH BEFORE BOXING");
    expect(prompt).toContain("A DIAGRAM THAT DISAGREES IS NOT THAT BLOCK'S FIGURE");
    expect(prompt).not.toContain("There is no transcription");
    // A figure may be printed anywhere, including beside another question.
    expect(prompt).toContain("printed ANYWHERE on the page");
    // A block may need no figure at all â€” the list is only a suspicion.
    expect(prompt).toContain("A QUESTION MAY NEED NO FIGURE AT ALL");
    expect(prompt).toContain("SUSPICION LIST, NOT A VERDICT");
    expect(prompt).toContain("MAY OR MAY NOT ACTUALLY HAVE A FIGURE");
  });

  it("stage 2 inventory never carries stage-1 issues or a figure verdict", () => {
    const prompt = buildStage2BoundingBoxPrompt(3, [
      { path: ["9"], questionText: "Find the shaded area." },
    ]);

    expect(prompt).not.toContain("incomplete_text");
    expect(prompt).not.toContain("missing_figure");
  });

  it("deduplicates identical or overlapping stage-2 bounding boxes during merge", () => {
    const s1 = stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: ["1"] },
      bottom: { lastLabelPath: ["1"], lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["1"],
          passage: null,
          question: {
            text: "See the diagram:",
            marks: 1,
            subject: "physics",
            isStandalone: true,
          },
          solution: null,
          options: null,
          answerKey: null,
        },
      ],
    });

    const s2 = stage2([
      {
        path: ["1"],
        figures: [
          { kind: "question", boundingBox: { xMin: 100, yMin: 200, xMax: 400, yMax: 500 } },
          { kind: "question", boundingBox: { xMin: 102, yMin: 201, xMax: 399, yMax: 498 } },
        ],
        optionFigures: null,
        needsFigure: true,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    expect(merged.entities[0].question?.figures).toHaveLength(1);
  });
});

describe("V1 two-stage OCR: issue reconciliation", () => {
  /** Stage-1 page with one entity carrying the supplied issue fields. */
  function pageWithEntity(entity: Record<string, unknown>) {
    return stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: ["1"] },
      bottom: { lastLabelPath: ["1"], lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["1"],
          passage: null,
          question: { text: "From the given circuit, find the current." },
          solution: null,
          options: null,
          answerKey: null,
          ...entity,
        },
      ],
    });
  }

  it("parses issues on stage-1 entities and drops a needsFigure echo", () => {
    const parsed = pageWithEntity({
      needsFigure: true,
      issues: ["missing_figure"],
    });

    expect(parsed.entities[0]).not.toHaveProperty("needsFigure");
    expect(parsed.entities[0].issues).toEqual(["missing_figure"]);
  });

  it("clears a stage-1 missing_figure when stage 2 says no figure is needed", () => {
    const s1 = pageWithEntity({
      needsFigure: true,
      issues: ["missing_figure"],
    });
    const s2 = stage2([
      {
        path: ["1"],
        figures: [],
        optionFigures: null,
        needsFigure: false,
        noMatchingFigure: false,
      },
    ]);

    const entity = mergeStage1AndStage2(s1, s2).entities[0];
    expect(entity.issues).toEqual([]);
    expect(entity.figureNotFound).toBe(false);
  });

  it("records missing_figure when stage 2 needs a figure but reports no box", () => {
    const s1 = pageWithEntity({ needsFigure: false, issues: [] });
    const s2 = stage2([
      {
        path: ["1"],
        figures: [],
        optionFigures: null,
        needsFigure: true,
        noMatchingFigure: false,
      },
    ]);

    const entity = mergeStage1AndStage2(s1, s2).entities[0];
    expect(entity.issues).toEqual(["missing_figure"]);
    expect(entity.figureNotFound).toBe(true);
  });

  it("clears a stage-1 missing_figure when stage 2 resolves the path's figure", () => {
    const s1 = pageWithEntity({
      needsFigure: true,
      issues: ["missing_figure", "incomplete_question_text"],
    });
    const s2 = stage2([
      {
        path: ["1"],
        figures: [{ kind: "question", boundingBox: nativeBox }],
        optionFigures: null,
        needsFigure: true,
        noMatchingFigure: false,
        figureDescription: "A circuit with a 12 V battery and R1.",
      },
    ]);

    const entity = mergeStage1AndStage2(s1, s2).entities[0];
    // The figure is now present; the text issue is untouched by stage 2.
    expect(entity.issues).toEqual(["incomplete_question_text"]);
    expect(entity.figureNotFound).toBe(false);
    expect(entity.question?.figures).toEqual([unitBox]);
  });

  it("keeps stage-1 missing_figure when stage 2 has no item for the path", () => {
    const s1 = pageWithEntity({
      needsFigure: true,
      issues: ["missing_figure"],
    });

    const entity = mergeStage1AndStage2(s1, { items: [] }).entities[0];
    expect(entity.issues).toEqual(["missing_figure"]);
    expect(entity.figureNotFound).toBe(true);
  });
});

describe("V1 two-stage OCR: option figures bind to the printed option", () => {
  const boxA = { xMin: 0.1, yMin: 0.1, xMax: 0.2, yMax: 0.2 };
  const boxB = { xMin: 0.3, yMin: 0.1, xMax: 0.4, yMax: 0.2 };
  const boxC = { xMin: 0.5, yMin: 0.1, xMax: 0.6, yMax: 0.2 };

  function pageWithOptions(options: unknown[]) {
    return stage1({
      isRelevant: true,
      hasAnyFigure: true,
      top: { firstLabelPath: null },
      bottom: { lastLabelPath: ["1"], lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["1"],
          question: { text: "Pick one.", canNeedFigure: true },
          solution: null,
          options,
          answerKey: null,
        },
      ],
    });
  }

  function mergedOptions(s1: unknown, s2: unknown) {
    const merged = mergeStage1AndStage2(
      s1 as never,
      s2 as never,
    );
    return merged.entities[0].options!;
  }

  it("maps a printed numeric marker to its own option when the list has a gap", () => {
    const s1 = pageWithOptions([
      { label: "1", text: "one" },
      { label: "3", text: "three" },
      { label: "4", text: "four" },
    ]);
    const s2 = stage2([
      {
        path: ["1"],
        figures: [],
        optionFigures: { "1": boxA, "3": boxB, "4": boxC },
        needsFigure: true,
      },
    ]);

    const options = mergedOptions(s1, s2);
    expect(options.map((option) => option.label)).toEqual(["1", "3", "4"]);
    expect(options[0]?.figure).toEqual(boxA);
    expect(options[1]?.figure).toEqual(boxB);
    expect(options[2]?.figure).toEqual(boxC);
  });

  it("maps a roman marker to its own option", () => {
    const s1 = pageWithOptions([
      { label: "(i)", text: "one" },
      { label: "(ii)", text: "two" },
      { label: "(iii)", text: "three" },
    ]);
    const s2 = stage2([
      {
        path: ["1"],
        figures: [],
        optionFigures: { "(iii)": boxB },
        needsFigure: true,
      },
    ]);

    const options = mergedOptions(s1, s2);
    expect(options[0]?.figure).toBeUndefined();
    expect(options[1]?.figure).toBeUndefined();
    expect(options[2]?.figure).toEqual(boxB);
  });

  it("still binds the A-D slot the model was given", () => {
    const s1 = pageWithOptions([
      { label: "a", text: "one" },
      { label: "b", text: "two" },
    ]);
    const s2 = stage2([
      {
        path: ["1"],
        figures: [],
        optionFigures: { A: boxA, B: boxB },
        needsFigure: true,
      },
    ]);

    const options = mergedOptions(s1, s2);
    expect(options[0]?.figure).toEqual(boxA);
    expect(options[1]?.figure).toEqual(boxB);
  });

  it("ignores a figure for an option stage 1 never printed", () => {
    const s1 = pageWithOptions([{ label: "a", text: "one" }]);
    const s2 = stage2([
      {
        path: ["1"],
        figures: [],
        optionFigures: { C: boxA },
        needsFigure: true,
      },
    ]);

    const options = mergedOptions(s1, s2);
    expect(options[0]?.figure).toBeUndefined();
  });

  it("binds the stage-2 item through canonical path matching", () => {
    const s1 = pageWithOptions([{ label: "a", text: "one" }]);
    const s2 = stage2([
      {
        path: ["(1)."],
        figures: [],
        optionFigures: { A: boxA },
        needsFigure: true,
      },
    ]);

    expect(mergedOptions(s1, s2)[0]?.figure).toEqual(boxA);
  });
});


