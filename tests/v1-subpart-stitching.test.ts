import { describe, expect, it } from "vitest";

import { resolveEntities } from "../src/inngest/functions/v1/merge-entities/resolve-entities";
import { mapExtractedFiguresToQuestions } from "../src/inngest/functions/v1/merge-entities/figures";
import { pathKey } from "../src/inngest/functions/v1/ocr-page/path-utils";
import type { ExtractedFigure } from "../src/inngest/functions/v1/ocr-page/extract-figures";
import type { OcrPageResult } from "../src/inngest/functions/v1/ocr-page/types";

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

const OPTIONS = {
  A: { text: "$R$" },
  B: { text: "$2R$" },
  C: { text: "$3R$" },
  D: { text: "$4R$" },
};

/** A sub-part printed with its own options and diagram (the Q28 shape). */
function question(path: string[], text = "", options = true) {
  return {
    path,
    question: {
      text,
      figures: [{ xMin: 0.3, yMin: 0.1, xMax: 0.7, yMax: 0.3 }],
    },
    options: options ? OPTIONS : undefined,
    issues: [],
  };
}

function answerRow(path: string[], answerKey: string) {
  return { path, answerKey, issues: [] };
}

let figureSeq = 0;
function figure(
  fileId: string,
  pageNo: number,
  path: string[],
): ExtractedFigure {
  figureSeq += 1;
  return {
    fileId,
    pageNo,
    path,
    pathKey: pathKey(path),
    figureType: "question",
    storagePath: `fig-${figureSeq}.webp`,
    bbox: { xMin: 0, yMin: 0, xMax: 0.2, yMax: 0.2 },
  };
}

/**
 * Reproduces the Q28 shape from document 01a23ab7:
 *
 *   page 1: "28. (I) ..."      -> ["28","I"]
 *   page 2: "(II)"..."(V)", "(VI)(i)"
 *   page 3: "(ii)", "(VII)", "(VIII)", "29"
 *   page 4: answer key "(i)c (ii)c ... (vii)c, (vii)a"
 *
 * The tail-only pages are stitched back under question 28, the answer rows
 * bind to the reconstructed paths, and the malformed trailing "(vii)a" row
 * must never overwrite 28(VII)'s C.
 */
describe("stitcher: serial + sub-part reconstruction (Q28 shape)", () => {
  const fileId = "q-file";

  function run() {
    const figures: ExtractedFigure[] = [
      figure(fileId, 1, ["28", "I"]),
      figure(fileId, 2, ["II"]),
      figure(fileId, 2, ["III"]),
      figure(fileId, 2, ["IV"]),
      figure(fileId, 2, ["V"]),
      figure(fileId, 2, ["VI", "i"]),
      figure(fileId, 3, ["ii"]),
      figure(fileId, 3, ["VII"]),
      figure(fileId, 3, ["VIII"]),
      figure(fileId, 3, ["29"]),
    ];

    const result = resolveEntities({
      files: [{ fileId, fileName: "Mock_Test_Questions.pdf" }],
      figures,
      pages: [
        page(fileId, 1, [
          question(["27"], "A question before 28."),
          question(["28", "I"], "The equivalent resistance from fig."),
        ]),
        page(fileId, 2, [
          question(["II"]),
          question(["III"]),
          question(["IV"]),
          question(["V"]),
          question(["VI", "i"], "Across AB is"),
        ]),
        page(fileId, 3, [
          question(["ii"], "Across AD is"),
          question(["VII"]),
          question(["VIII"]),
          question(["29"], "A uniform wire of resistance 20 ohm.", false),
        ]),
        page(fileId, 4, [
          answerRow(["28", "i"], "C"),
          answerRow(["28", "ii"], "C"),
          answerRow(["28", "iii"], "C"),
          answerRow(["28", "iv"], "C"),
          answerRow(["28", "v"], "C"),
          answerRow(["28", "vi", "i"], "C"),
          answerRow(["28", "vii"], "C"),
          // Source defect: the last entry repeats "(vii)" instead of
          // "(viii)". It must not bind to 28(VII) as answer A.
          answerRow(["28", "vii", "a"], "A"),
          answerRow(["29"], "B"),
        ]),
      ],
    });

    return { result, figures };
  }

  it("reconstructs the full 28(I)..28(VIII) chain", () => {
    const { result } = run();
    expect(result.questions.map((q) => q.label)).toEqual([
      "27",
      "28(I)",
      "28(II)",
      "28(III)",
      "28(IV)",
      "28(V)",
      "28(VI)(i)",
      "28(VI)(ii)",
      "28(VII)",
      "28(VIII)",
      "29",
    ]);
  });

  it("binds the roman answer-key rows to the reconstructed questions", () => {
    const { result } = run();
    const byLabel = new Map(result.questions.map((q) => [q.label, q]));

    for (const label of [
      "28(I)",
      "28(II)",
      "28(III)",
      "28(IV)",
      "28(V)",
      "28(VI)(i)",
      "28(VII)",
    ]) {
      expect(byLabel.get(label)?.correctOption, label).toBe("C");
      // Solution text is not printed for these sub-parts, so they are not
      // ready even though the answer key binds.
      expect(byLabel.get(label)?.isReady, label).toBe(false);
      expect(byLabel.get(label)?.failureReasons ?? [], label).toContain(
        "incomplete_solution",
      );
    }
    expect(byLabel.get("29")?.correctOption).toBe("B");
  });

  it("never lets the malformed (vii)a row overwrite 28(VII)", () => {
    const { result } = run();
    const byLabel = new Map(result.questions.map((q) => [q.label, q]));

    expect(byLabel.get("28(VII)")?.correctOption).toBe("C");
    // Every printed answer is C or B; the malformed row's A must not appear.
    expect(result.questions.some((q) => q.correctOption === "A")).toBe(false);
    // The malformed row survives as an unresolved answer row, not a question.
    expect(
      result.unresolved.some(
        (entry) => pathKey(entry.entity.path) === pathKey(["28", "vii", "a"]),
      ),
    ).toBe(true);
  });

  it("keeps the genuinely unanswered sub-parts not-ready", () => {
    const { result } = run();
    const byLabel = new Map(result.questions.map((q) => [q.label, q]));

    // The key prints no answer for (vi)(i)/(ii), and (viii) is mistyped.
    expect(byLabel.get("28(VI)(ii)")?.isReady).toBe(false);
    expect(byLabel.get("28(VIII)")?.isReady).toBe(false);
    expect(byLabel.get("28(VIII)")?.correctOption).toBeNull();
  });

  it("re-keys the sub-part crops to the reconstructed paths", () => {
    const { result, figures } = run();
    const keys = new Set(figures.map((f) => f.pathKey));

    expect(keys).toContain(pathKey(["28", "i"]));
    expect(keys).toContain(pathKey(["28", "ii"]));
    expect(keys).toContain(pathKey(["28", "iii"]));
    expect(keys).toContain(pathKey(["28", "iv"]));
    expect(keys).toContain(pathKey(["28", "v"]));
    expect(keys).toContain(pathKey(["28", "vi", "i"]));
    expect(keys).toContain(pathKey(["28", "vi", "ii"]));
    expect(keys).toContain(pathKey(["28", "vii"]));
    expect(keys).toContain(pathKey(["28", "viii"]));

    const mapped = mapExtractedFiguresToQuestions(result.questions, figures);
    for (const label of [
      "28(I)",
      "28(II)",
      "28(III)",
      "28(IV)",
      "28(V)",
      "28(VI)(i)",
      "28(VI)(ii)",
      "28(VII)",
      "28(VIII)",
    ]) {
      const q = result.questions.find((entry) => entry.label === label)!;
      expect(mapped.get(q.recordKey!)?.questionDiagram, label).toBeTruthy();
    }
  });
});

describe("stitcher: answer-key conflicts", () => {
  it("keeps the first printed key and flags a disagreeing row", () => {
    const fileId = "q-file";
    const result = resolveEntities({
      files: [{ fileId, fileName: "Mock_Test_Questions.pdf" }],
      pages: [
        page(fileId, 1, [
          {
            ...question(["5"], "A printed question."),
            answerKey: "B",
          },
        ]),
        page(fileId, 2, [answerRow(["5"], "A")]),
      ],
    });

    const q = result.questions[0];
    expect(q.correctOption).toBe("B");
    expect(q.needsReview).toBe(true);
    expect(q.reviewReasons?.join(" ")).toContain("answer-key-conflict");
  });
});


