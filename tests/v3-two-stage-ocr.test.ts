import { describe, expect, it } from "vitest";
import { OcrMergeError } from "../src/inngest/functions/v3/ocr-page/errors";
import {
  collectStage2Entities,
  mergeStage1AndStage2,
  parsePartialStructuredOCR,
  parseStage2BoundingBoxes,
} from "../src/inngest/functions/v3/ocr-page/utils";
import type {
  PartialPageParseResult,
  Stage2BoundingBoxResult,
} from "../src/inngest/functions/v3/ocr-page/partial-schemas";
import {
  buildStage2BoundingBoxPrompt,
  structuredTextExtractionPromptV3,
} from "../src/inngest/functions/v3/ocr-page/prompts";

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

describe("v3 two-stage OCR: stage-1 parsing", () => {
  it("drops a page whose entities are all null instead of failing it", () => {
    // The model echoed back an entities array of pure nulls â€” model noise,
    // not an extraction failure. A literal `[null, ...]` array is tolerated
    // at the schema level too.
    const result = parsePartialStructuredOCR(
      JSON.stringify({
        pageNo: 9,
        isRelevant: true,
        hasAnyFigure: true,
        startRef: null,
        continuationEntity: null,
        endRef: null,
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
        pageNo: 9,
        isRelevant: true,
        hasAnyFigure: true,
        startRef: null,
        continuationEntity: null,
        endRef: null,
        sections: null,
        entities: [
          null,
          // All fields null -> collapses to an empty object after
          // nullsToUndefined; still just noise.
          { path: null, question: null, solution: null, options: null, answerKey: null },
          // A bare printed path with nothing extractable â€” dropped too.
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
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
          options: {
            A: { text: "a", needsFigure: false },
            B: { text: null, needsFigure: true },
            C: null,
            D: null,
          },
          answerKey: "C",
          answerValue: null,
        },
      ],
    });

    const entity = parsed.entities[0];
    expect(entity.path).toEqual(["4", "ii"]);
    expect(entity.question?.text).toBe("Sub question (ii).");
    expect(entity.question).not.toHaveProperty("needsFigure");
    expect(entity.options?.A?.text).toBe("a");
    expect(entity.options?.B?.text).toBeUndefined();
    expect(entity.options?.B).not.toHaveProperty("needsFigure");
    expect(entity.answerKey).toBe("C");
  });

  it("accepts an unlabeled continuation entity (path null)", () => {
    const parsed = stage1({
      pageNo: 2,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
    expect(parsed.entities[0].path).toBeUndefined();
  });
});

describe("v3 two-stage OCR: collectStage2Entities", () => {
  it("sends every content entity with its texts — no stage-1 figure judgement", () => {
    const parsed = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
      sections: null,
      entities: [
        {
          path: ["9"],
          question: { text: "q", isStandalone: false },
          solution: { text: "s", isStandalone: false },
          options: {
            A: { text: null },
            B: { text: "b" },
            C: null,
            D: null,
          },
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
        optionTexts: { B: "b" },
      },
      { path: ["10"], questionText: "q2" },
    ]);
  });

  it("keeps a figure-only block so stage 2 can find its diagram", () => {
    const parsed = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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

    // The block prints no words — very likely a diagram-only stem. Stage 2
    // must know it exists even though there is no text to analyse.
    expect(collectStage2Entities(parsed)).toEqual([{ path: ["4", "ii"] }]);
  });

  it("keeps only the first unlabeled content entity (one null stage-2 slot)", () => {
    const ambiguous = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
      { path: null, questionText: "q1" },
    ]);
  });

  it("merges two entities that share one printed path", () => {
    const parsed = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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

  it("keys the page-top fragment by refPath or the synthetic slot, first", () => {
    const parsed = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: {
        passage: null,
        question: null,
        solution: null,
        options: {
          A: { text: "alpha" },
          B: null,
          C: null,
          D: null,
        },
        answerKey: null,
      },
      endRef: ["30"],
      sections: null,
      entities: [
        {
          path: ["30"],
          passage: null,
          question: {
            text: "Question thirty.",
            marks: null,
            subject: null,
            isStandalone: true,
          },
          solution: null,
          options: null,
          answerKey: null,
        },
      ],
    });

    expect(collectStage2Entities(parsed)).toEqual([
      { path: ["@start"], optionTexts: { A: "alpha" } },
      { path: ["30"], questionText: "Question thirty." },
    ]);
  });
});

describe("v3 two-stage OCR: merge (strict)", () => {
  it("merges stage-1 and stage-2 with native 0-1000 -> 0-1 rescale", () => {
    const s1 = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
          options: {
            A: { text: null, needsFigure: true },
            B: { text: "text b", needsFigure: false },
            C: null,
            D: null,
          },
          answerKey: "A",
          answerValue: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: ["2"],
        questionFigures: [nativeBox],
        solutionFigures: [],
        optionFigures: { A: nativeBox, B: null, C: null, D: null },
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    const entity = merged.entities[0];

    expect(entity.question?.figures).toEqual([unitBox]);
    expect(entity.options?.A?.figure).toEqual(unitBox);
    expect(entity.options?.A?.text).toBeUndefined();
    expect(entity.options?.B).toEqual({ text: "text b" });
    expect(entity.solution).toBeUndefined();
  });

  it("merges the unlabeled continuation entity against the null-path stage-2 item", () => {
    const s1 = stage1({
      pageNo: 2,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
        questionFigures: [nativeBox],
        solutionFigures: [],
        optionFigures: null,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    expect(merged.entities[0].question?.figures).toEqual([unitBox]);
  });

  it("keeps the duplicate stage-2 path hard error (ambiguous, not lossy)", () => {
    // Stage-1 requests ["1"]; stage-2 echoes it twice â€” the first echo
    // binds, the second cannot be merged losslessly, so this stays a hard
    // error (duplicates are ambiguous, not skippable).
    const s1 = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
        questionFigures: [nativeBox],
        solutionFigures: [],
        optionFigures: null,
      },
      {
        path: ["1"],
        questionFigures: [],
        solutionFigures: [],
        optionFigures: null,
      },
    ]);
    expect(() => mergeStage1AndStage2(s1, s2)).toThrow(OcrMergeError);
  });

  it("keeps two unlabeled entities when stage 2 reports nothing (no false failures)", () => {
    // Only the FIRST pathless entity is sent to stage 2. With no stage-2
    // items at all there is no verdict to record — the page never fails and
    // neither entity is marked unresolved.
    const s1 = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
    expect(merged.entities).toHaveLength(2);
    expect(merged.entities[0].question?.figures).toEqual([]);
    expect(merged.entities[1].question?.figures).toEqual([]);
    expect(merged.entities[0].figureNotFound).toBeUndefined();
    expect(merged.entities[1].figureNotFound).toBeUndefined();
  });

  it("binds one unlabeled stage-2 item to the first pathless entity only", () => {
    const s1 = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
        questionFigures: [nativeBox],
        solutionFigures: [],
        optionFigures: null,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    // The null item binds deterministically to the first claimant; the
    // second must not inherit the same boxes.
    expect(merged.entities[0].question?.figures).toEqual([unitBox]);
    expect(merged.entities[1].question?.figures).toEqual([]);
  });
});

describe("v3 two-stage OCR: merge (tolerant â€” stage-2 slips never fail the page)", () => {
  it("ignores an unrequested stage-2 path with a warning instead of throwing", () => {
    const s1 = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
      sections: null,
      entities: [],
    });
    const s2 = stage2([
      {
        path: ["7"],
        questionFigures: [nativeBox],
        solutionFigures: [],
        optionFigures: null,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    // The hallucinated item is dropped wholesale; the page itself survives.
    expect(merged.entities).toHaveLength(0);
  });

  it("marks figureNotFound when stage-2 judged needsFigure=true but resolved no box", () => {
    const s1 = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
        questionFigures: [],
        solutionFigures: [],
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
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
        questionFigures: [nativeBox],
        solutionFigures: [],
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
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
      sections: null,
      entities: [
        {
          path: ["3"],
          question: { text: "q", needsFigure: false, isStandalone: false },
          solution: null,
          options: {
            A: { text: "alpha", needsFigure: true },
            B: { text: "beta", needsFigure: false },
            C: null,
            D: null,
          },
          answerKey: null,
          answerValue: null,
        },
      ],
    });
    const s2 = stage2([
      {
        path: ["3"],
        questionFigures: [],
        solutionFigures: [],
        // Stage-2 lost the option A box entirely.
        optionFigures: { A: null, B: null, C: null, D: null },
        needsFigure: true,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    const entity = merged.entities[0];
    expect(entity.options?.A).toEqual({ text: "alpha" });
    expect(entity.options?.B).toEqual({ text: "beta" });
    expect(entity.figureNotFound).toBe(true);
  });

  it("propagates noMatchingFigure=true as figureNotFound", () => {
    const s1 = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
        questionFigures: [],
        solutionFigures: [],
        optionFigures: null,
        // The model read "In the given circuit..." and found no matching
        // diagram â€” a confident negative.
        noMatchingFigure: true,
      },
      {
        path: ["6"],
        questionFigures: [nativeBox],
        solutionFigures: [],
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
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
        questionFigures: [],
        solutionFigures: [],
        optionFigures: null,
        // Stage 2 re-judged: the text is fully self-contained, the option
        // values are derivable from it alone — the stage-1 flag was a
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
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
        // Contradictory output: needsFigure=false WITH boxes — the override
        // wins, boxes are dropped.
        questionFigures: [nativeBox],
        solutionFigures: [],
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
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
        questionFigures: [],
        solutionFigures: [],
        optionFigures: null,
        // Diagrams exist on the page (misprinted beside a neighbor), but
        // none matches "In the given circuit..." — a confident negative.
        noMatchingFigure: true,
      },
      {
        path: ["6"],
        questionFigures: [nativeBox],
        solutionFigures: [],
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
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: null,
      endRef: null,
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
        questionFigures: [nativeBox],
        solutionFigures: [],
        optionFigures: null,
        figureDescription:
          "A series-parallel resistor network across a 12 V battery; R1 and R2 labels printed inside.",
      },
      {
        path: ["10"],
        questionFigures: [],
        solutionFigures: [],
        optionFigures: null,
        noMatchingFigure: true,
        // Nothing was found — the model must not describe the figure it
        // EXPECTED from the question text.
        figureDescription: "A circuit that was never found.",
      },
      {
        path: ["11"],
        questionFigures: [nativeBox],
        solutionFigures: [],
        optionFigures: null,
        // Stage-2 override: needsFigure=false drops the boxes AND any
        // description — no figure content attaches at all.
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

describe("v3 two-stage OCR: page-boundary fragments", () => {
  it("parses continuationEntity and collapses ref noise", () => {
    const parsed = stage1({
      pageNo: 2,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: {
        passage: null,
        question: {
          text: "...continued.",
          needsFigure: true,
          marks: null,
          subject: null,
          isStandalone: false,
        },
        solution: null,
        options: null,
        answerKey: null,
      },
      // The model echoed the string "null" — still a clean boundary.
      endRef: "null",
      sections: null,
      entities: [],
    });

    expect(parsed.startRef).toBeNull();
    expect(parsed.continuationEntity?.question?.text).toBe("...continued.");
    expect(parsed.endRef).toBeNull();
  });

  it("collapses a content-less fragment to a clean boundary", () => {
    const result = parsePartialStructuredOCR(
      JSON.stringify({
        pageNo: 1,
        isRelevant: true,
        hasAnyFigure: true,
        startRef: null,
        continuationEntity: {
          passage: null,
          question: null,
          solution: null,
          options: null,
          answerKey: null,
        },
        endRef: null,
        sections: null,
        entities: [],
      }),
    );
    expect(result.survivedValidation).toBe(true);
    expect(result.parsedStructuredData!.continuationEntity).toBeNull();
    expect(result.parsedStructuredData!.endRef).toBeNull();
  });

  it("keys fragment entities by refPath or the synthetic slot", () => {
    const parsed = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: {
        passage: null,
        question: null,
        solution: null,
        options: {
          A: { text: "alpha" },
          B: null,
          C: null,
          D: null,
        },
        answerKey: null,
      },
      endRef: ["30"],
      sections: null,
      entities: [
        {
          path: ["30"],
          passage: null,
          question: {
            text: "Question thirty.",
            marks: null,
            subject: null,
            isStandalone: true,
          },
          solution: null,
          options: null,
          answerKey: null,
        },
      ],
    });

    expect(collectStage2Entities(parsed)).toEqual([
      { path: ["@start"], optionTexts: { A: "alpha" } },
      { path: ["30"], questionText: "Question thirty." },
    ]);
  });

  it("merges stage-2 boxes into the merged boundary states", () => {
    const s1 = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: {
        passage: null,
        question: null,
        solution: null,
        options: {
          A: { text: "alpha", needsFigure: true },
          B: null,
          C: null,
          D: null,
        },
        answerKey: null,
      },
      endRef: ["30"],
      sections: null,
      entities: [
        {
          path: ["30"],
          passage: null,
          question: {
            text: "Question thirty.",
            needsFigure: true,
            marks: null,
            subject: null,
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
        path: ["@start"],
        questionFigures: [],
        solutionFigures: [],
        optionFigures: { A: nativeBox, B: null, C: null, D: null },
      },
      {
        path: ["30"],
        questionFigures: [nativeBox],
        solutionFigures: [],
        optionFigures: null,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    expect(merged.startState.refPath).toBeNull();
    expect(merged.startState.obj?.options?.A?.figure).toEqual(unitBox);
    expect(merged.startState.obj?.figureNotFound).toBe(false);
    expect(merged.endState.refPath).toEqual(["30"]);
    // The bottom entity's figure lives under its path in entities.
    expect(merged.entities[0].path).toEqual(["30"]);
    expect(merged.entities[0].question?.figures).toEqual([unitBox]);
  });

  it("degrades a fragment whose requested box went missing (figureNotFound=true)", () => {
    const s1 = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: null,
      continuationEntity: {
        passage: null,
        question: {
          text: "Fragment stem.",
          needsFigure: true,
          marks: null,
          subject: null,
          isStandalone: true,
        },
        solution: null,
        options: null,
        answerKey: null,
      },
      endRef: null,
      sections: null,
      entities: [],
    });
    const s2 = stage2([
      {
        path: ["@start"],
        questionFigures: [],
        solutionFigures: [],
        optionFigures: null,
        needsFigure: true,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    expect(merged.startState.obj?.question?.figures).toEqual([]);
    expect(merged.startState.obj?.figureNotFound).toBe(true);
  });
});

describe("v3 two-stage OCR: prompt contracts", () => {
  it("stage 1 performs no figure analysis", () => {
    // Stage 1 is figure-blind: no flags, no descriptions, no coordinates.
    expect(structuredTextExtractionPromptV3).not.toContain("needsFigure");
    expect(structuredTextExtractionPromptV3).not.toContain("figureDescription");
    expect(structuredTextExtractionPromptV3).toContain("hasAnyFigure");
    expect(structuredTextExtractionPromptV3).toContain(
      "## NEEDSFIGURE \u2014 only page-level `hasAnyFigure` here",
    );
  });

  it("stage 2 receives every entity and owns the figure decision", () => {
    const prompt = buildStage2BoundingBoxPrompt(7, [
      { path: ["4", "ii"], questionText: "From the given circuit, find x." },
      {
        path: ["5"],
        questionText: "A car accelerates uniformly.",
        optionTexts: { A: "80 m", B: "160 m" },
      },
      { path: null, solutionText: "...continued solution." },
    ]);

    // Every entity is listed with its echoed path and transcribed text.
    expect(prompt).toContain("page 7");
    expect(prompt).toContain("4 \u203a ii");
    expect(prompt).toContain('question text: "From the given circuit, find x."');
    expect(prompt).toContain('option A text: "80 m"');
    expect(prompt).toContain("(unlabeled continuation entity)");
    expect(prompt).toContain('solution text: "...continued solution."');
    // The full decision is delegated to stage 2.
    expect(prompt).toContain("Stage 1 made NO figure judgement");
    expect(prompt).toContain("Emit ONE item for EVERY entity");
    // Path echo binds boxes to the owning entity, not the printed neighbour.
    expect(prompt).toContain("ECHO the path of the entity THE FIGURE BELONGS TO");
  });

  it("deduplicates identical or overlapping stage-2 bounding boxes during merge", () => {
    const s1 = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      startRef: ["1"],
      continuationEntity: null,
      endRef: ["1"],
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
        questionFigures: [
          { xMin: 100, yMin: 200, xMax: 400, yMax: 500 },
          { xMin: 102, yMin: 201, xMax: 399, yMax: 498 },
        ],
        solutionFigures: [],
        optionFigures: null,
        needsFigure: true,
      },
    ]);

    const merged = mergeStage1AndStage2(s1, s2);
    expect(merged.entities[0].question?.figures).toHaveLength(1);
  });
});
