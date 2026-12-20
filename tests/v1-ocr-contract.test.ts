import { describe, expect, it } from "vitest";

import {
  collectStage2Entities,
  mergeStage1AndStage2,
  parsePartialStructuredOCR,
} from "../src/inngest/functions/v1/ocr-page/utils";
import {
  partialOCRJsonSchema,
  stage2BoundingBoxRootJsonSchema,
} from "../src/inngest/functions/v1/ocr-page/partial-schemas";
import { buildStage2BoundingBoxPrompt } from "../src/inngest/functions/v1/ocr-page/prompts";

/** A complete stage-1 page, parsed through the real schema. */
function page(entities: unknown[]) {
  const parsed = parsePartialStructuredOCR(
    JSON.stringify({
      pageMeta: { layout: "single-column", columnCount: 1, readingOrder: [] },
      isRelevant: true,
      pageKind: ["questions"],
      hasAnyFigure: true,
      top: { firstLabelPath: null, continuation: null },
      bottom: { lastLabelPath: null, lastPieceCutOff: false },
      sections: null,
      entities,
    }),
  );
  expect(parsed.survivedValidation).toBe(true);
  return parsed.parsedStructuredData!;
}

/** Reads one JSON-schema node without fighting the recursive types. */
function jsonSchema(): any {
  return partialOCRJsonSchema.schema;
}

describe("OCR page stage-1 schema contract", () => {
  it("keeps answerValue on the solution block only", () => {
    const entity = jsonSchema().properties.entities.items;
    expect(Object.keys(entity.properties.question.properties)).not.toContain(
      "answerValue",
    );
    expect(entity.properties.solution.properties.answerValue).toBeDefined();
    expect(entity.properties.solution.required).toContain("answerValue");
  });

  it("uses the same split for the page-top continuation", () => {
    const continuation =
      jsonSchema().properties.top.properties.continuation;
    expect(
      Object.keys(continuation.properties.question.properties),
    ).not.toContain("answerValue");
    expect(continuation.properties.solution.properties.answerValue).toBeDefined();
  });

  it("drops a question-level answer value and keeps the solution one", () => {
    const parsed = page([
      {
        path: ["1"],
        question: { text: "Find the value.", answerValue: "42" },
        solution: { text: "So the value is 42.", answerValue: "42" },
        options: null,
        answerKey: null,
      },
    ]);

    const merged = mergeStage1AndStage2(parsed, { items: [] });
    expect(merged.entities[0].question?.answerValue).toBeUndefined();
    expect(merged.entities[0].solution?.answerValue).toBe(42);
  });
});

describe("OCR page stage-2 contract", () => {
  it("supplies a diagram-only option so its figure can be found", () => {
    const parsed = page([
      {
        path: ["1"],
        question: { text: "Which graph is correct?" },
        solution: null,
        options: [
          { label: "a", text: null },
          { label: "b", text: "a straight line" },
        ],
        answerKey: null,
      },
    ]);

    expect(collectStage2Entities(parsed)[0].optionTexts).toEqual({
      A: "",
      B: "a straight line",
    });
  });

  it("makes stage 2 prove the need and report the owner's path", () => {
    const prompt = buildStage2BoundingBoxPrompt(3, [
      { path: ["1"], questionText: "q" },
    ]);
    expect(prompt).toContain("THE NEED TEST");
    expect(prompt).toContain("THE REPORTED PATH IS THE OWNER'S PATH");
    expect(prompt).toContain("A DRAWING WITH NO MATCHING SUPPLIED BLOCK IS NOT REPORTED");
  });

  it("tells stage 2 what an empty option string means", () => {
    const prompt = buildStage2BoundingBoxPrompt(3, [
      { path: ["1"], questionText: "q", optionTexts: { A: "" } },
    ]);
    expect(prompt).toContain("diagram-only option");
  });

  it("asks for exactly the four option slots and one verdict per block", () => {
    const item = (stage2BoundingBoxRootJsonSchema.schema as any).properties.items
      .items;
    expect(Object.keys(item.properties.optionFigures.properties)).toEqual([
      "A",
      "B",
      "C",
      "D",
    ]);
    expect(item.required).toEqual([
      "path",
      "figures",
      "optionFigures",
      "needsFigure",
      "noMatchingFigure",
      "figureDescription",
    ]);
  });
});


