import { describe, expect, it } from "vitest";

import { resolveEntities } from "../src/inngest/functions/v3/extract-questions/resolve-entities";
import type { OcrPageResult } from "../src/inngest/functions/v3/ocr-page/types";

const BOUNDARY = {
  top: { cutoff: false, firstLabelPath: null },
  bottom: { lastLabelPath: null, lastPieceCutOff: false },
};

function page(
  fileId: string,
  pageNo: number,
  entities: unknown[],
  boundary: Partial<typeof BOUNDARY> = {},
): OcrPageResult {
  return {
    pageNo,
    pageId: `${fileId}-p${pageNo}`,
    fileId,
    rawText: "page",
    status: "completed",
    survivedValidation: true,
    isRelevant: true,
    boundary: { ...BOUNDARY, ...boundary },
    parsedData: {
      pageNo,
      isRelevant: true,
      boundary: { ...BOUNDARY, ...boundary },
      entities: entities as never,
    },
  };
}

function question(path: string[], text: string) {
  return { path, question: { text, figures: [] }, issues: [] };
}

describe("stitcher: printed-path inheritance", () => {
  it("does not flag a decidable ancestor inheritance for review", () => {
    const fileId = "q-file";
    const result = resolveEntities({
      files: [{ fileId, fileName: "Mock_Test_Questions.pdf" }],
      pages: [
        page(fileId, 1, [question(["4", "i"], "Part one of question four.")]),
        // A page that prints only the sub-label tail: the ancestors are
        // reconstructed from the chain the previous page left open.
        page(fileId, 2, [question(["ii"], "Part two of question four.")]),
      ],
    });

    expect(result.questions.map((q) => q.label)).toEqual(["4(i)", "4(ii)"]);
    expect(result.questions.flatMap((q) => q.reviewReasons ?? [])).not.toContain(
      "path-inherited:ancestors from page 2",
    );
    expect(result.questions.filter((q) => q.needsReview)).toHaveLength(0);
  });
});
