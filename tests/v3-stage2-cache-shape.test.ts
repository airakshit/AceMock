import { describe, expect, it, vi } from "vitest";
import {
  mergeStage1AndStage2,
  parsePartialStructuredOCR,
} from "../src/inngest/functions/v3/ocr-page/utils";
import type { Stage2BoundingBoxResult } from "../src/inngest/functions/v3/ocr-page/partial-schemas";

function stage1(raw: unknown) {
  const result = parsePartialStructuredOCR(JSON.stringify(raw));
  expect(result.survivedValidation).toBe(true);
  return result.parsedStructuredData!;
}

const nativeBox = { xMin: 100, yMin: 200, xMax: 300, yMax: 400 };

describe("v3 two-stage OCR: cached stage-2 rows", () => {
  it("ignores a row cached before figures carried a kind, instead of throwing", () => {
    // func.ts merges a cached OCR_STAGE_2 row without re-validating it, so a
    // row persisted in the old shape (questionFigures/solutionFigures, no
    // `figures`) reaches the merge directly. It must degrade to the stage-1
    // reading — no boxes, no exception — never crash the page.
    const s1 = stage1({
      pageNo: 1,
      isRelevant: true,
      hasAnyFigure: true,
      top: { cutoff: false, firstLabelPath: ["1"] },
      bottom: { lastLabelPath: ["1"], lastPieceCutOff: false },
      sections: null,
      entities: [
        {
          path: ["1"],
          question: { text: "From the given circuit, find the current." },
          solution: { text: "R = 6 ohms." },
          options: null,
          answerKey: null,
        },
      ],
    });

    const preKindCachedRow = {
      items: [
        {
          path: ["1"],
          questionFigures: [nativeBox],
          solutionFigures: [],
          optionFigures: null,
          needsFigure: true,
          noMatchingFigure: false,
        },
      ],
    } as unknown as Stage2BoundingBoxResult;

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const merged = mergeStage1AndStage2(s1, preKindCachedRow);
    warn.mockRestore();

    expect(merged.entities[0].question?.figures).toEqual([]);
    expect(merged.entities[0].solution?.figures).toEqual([]);
  });
});
