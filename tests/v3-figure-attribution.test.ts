import { describe, expect, it } from "vitest";
import { mapExtractedFiguresToQuestions } from "../src/inngest/functions/v3/extract-questions/figures";
import type { ResolvedQuestion } from "../src/inngest/functions/v3/extract-questions/types";
import type { ExtractedFigure } from "../src/inngest/functions/v3/ocr-page/extract-figures";

const box = { xMin: 0.1, yMin: 0.2, xMax: 0.5, yMax: 0.6 };

function question(
  overrides: Partial<ResolvedQuestion> = {},
): ResolvedQuestion {
  return {
    fileId: "file-a",
    pageNos: [4],
    path: ["3"],
    label: "3",
    pathKey: JSON.stringify(["3"]),
    recordKey: 'file-a|d0|["3"]',
    question: "In the given circuit, find the current.",
    options: [],
    correctOption: null,
    marks: 2,
    isReady: true,
    ...overrides,
  };
}

function figure(
  overrides: Partial<ExtractedFigure> = {},
): ExtractedFigure {
  return {
    pathKey: JSON.stringify(["3"]),
    path: ["3"],
    figureType: "question",
    storagePath: "fig-a.png",
    bbox: box,
    pageNo: 4,
    fileId: "file-a",
    ...overrides,
  };
}

describe("v3 figure attribution is file-scoped", () => {
  it("never gives paper B's question the crop cropped from paper A", () => {
    const qa = question();
    const qb = question({
      fileId: "file-b",
      pageNos: [4],
      recordKey: 'file-b|d0|["3"]',
    });
    const figures = [figure()];

    const map = mapExtractedFiguresToQuestions([qa, qb], figures);

    expect(map.get(qa.recordKey ?? qa.pathKey)?.questionDiagram).toBe(
      "fig-a.png",
    );
    expect(map.has(qb.recordKey ?? qb.pathKey)).toBe(false);
  });

  it("assigns each crop to exactly one question", () => {
    const questions = [
      question(),
      question({
        fileId: "file-b",
        pageNos: [4],
        recordKey: 'file-b|d0|["3"]',
      }),
      question({
        fileId: "file-c",
        pageNos: [9],
        recordKey: 'file-c|d0|["3"]',
      }),
    ];
    const figures = [figure({ storagePath: "fig-a.png" })];

    const map = mapExtractedFiguresToQuestions(questions, figures);

    const assigned = questions
      .map((q) => map.get(q.recordKey ?? q.pathKey)?.questionDiagram)
      .filter((value): value is string => Boolean(value));
    expect(assigned).toEqual(["fig-a.png"]);
  });

  it("still moves a figure onto a page adjacent to the question's pages", () => {
    const q = question({ pageNos: [4] });
    const figures = [figure({ pageNo: 5, bbox: box })];

    const map = mapExtractedFiguresToQuestions([q], figures);

    expect(map.get(q.recordKey ?? q.pathKey)?.questionDiagram).toBe(
      "fig-a.png",
    );
  });

  it("attaches a figure printed on any page the question spans", () => {
    const q = question({ pageNos: [4, 5] });
    const figures = [figure({ pageNo: 5 })];

    const map = mapExtractedFiguresToQuestions([q], figures);

    expect(map.get(q.recordKey ?? q.pathKey)?.questionDiagram).toBe(
      "fig-a.png",
    );
  });

  it("refuses a figure from a distant page of the same file", () => {
    // Same printed path, different numbering stream (content rift).
    const q = question({ pageNos: [2], domainId: 0 });
    const figures = [figure({ pageNo: 40, domainId: 1 })];

    const map = mapExtractedFiguresToQuestions([q], figures);

    expect(map.has(q.recordKey ?? q.pathKey)).toBe(false);
  });

  it("refuses a near figure stamped with another domain segment", () => {
    const q = question({ pageNos: [4], domainId: 0, recordKey: "rift-q" });
    const figures = [figure({ pageNo: 5, domainId: 1 })];

    const map = mapExtractedFiguresToQuestions([q], figures);

    expect(map.get("rift-q")).toBeUndefined();
  });

  it("keeps option diagrams on the question that printed them", () => {
    const qa = question({
      options: [{ key: "A", text: "2 A", diagram: null }],
    });
    const qb = question({
      fileId: "file-b",
      pageNos: [4],
      recordKey: 'file-b|d0|["3"]',
      options: [{ key: "A", text: "2 A", diagram: null }],
    });
    const figures = [
      figure({
        figureType: "option",
        optionKey: "A",
        storagePath: "opt-a.png",
      }),
    ];

    const map = mapExtractedFiguresToQuestions([qa, qb], figures);

    expect(
      map.get(qa.recordKey ?? qa.pathKey)?.optionDiagrams.A,
    ).toBe("opt-a.png");
    expect(qb.options.length).toBe(1);
    expect(map.has(qb.recordKey ?? qb.pathKey)).toBe(false);
  });

  it("attaches a solutions-paper crop to the paired question paper's row", () => {
    // The question row is stored under the questions file; its diagram was
    // cropped from the solutions file. Page numbers restart per file, so the
    // page must NOT be used to reject this crop.
    const q = question({
      fileId: "file-questions",
      pageNos: [1],
      pathKey: JSON.stringify(["64"]),
      path: ["64"],
      recordKey: 'file-questions|d0|["64"]',
    });
    const figures = [
      figure({
        fileId: "file-solutions",
        pageNo: 2,
        pathKey: JSON.stringify(["64"]),
        path: ["64"],
        figureType: "solution",
        storagePath: "sol-64.png",
      }),
    ];

    const map = mapExtractedFiguresToQuestions([q], figures, {
      "file-solutions": "file-questions",
    });

    expect(map.get(q.recordKey!)?.solutionDiagram).toBe("sol-64.png");
    expect(map.get(q.recordKey!)?.questionDiagram).toBeNull();
  });

  it("keeps two paired papers' identical paths apart", () => {
    const qa = question({ recordKey: "pair-a-q" });
    const qb = question({
      fileId: "file-b-questions",
      recordKey: "pair-b-q",
    });
    const figures = [
      figure({
        fileId: "file-a-solutions",
        figureType: "solution",
        storagePath: "a-sol.png",
      }),
      figure({
        fileId: "file-b-solutions",
        figureType: "solution",
        storagePath: "b-sol.png",
      }),
    ];

    const map = mapExtractedFiguresToQuestions([qa, qb], figures, {
      "file-a-solutions": "file-a",
      "file-b-solutions": "file-b-questions",
    });

    expect(map.get("pair-a-q")?.solutionDiagram).toBe("a-sol.png");
    expect(map.get("pair-b-q")?.solutionDiagram).toBe("b-sol.png");
  });

  it("scopes the parent-figure alias to the question's own file", () => {
    const parentA = question({ recordKey: "parent-a" });
    const childB = question({
      fileId: "file-b",
      pageNos: [8],
      path: ["3", "i"],
      pathKey: JSON.stringify(["3", "i"]),
      recordKey: 'file-b|d0|["3","i"]',
    });
    const figures = [figure({ storagePath: "fig-a.png" })];

    const map = mapExtractedFiguresToQuestions([parentA, childB], figures);

    expect(map.get("parent-a")?.questionDiagram).toBe("fig-a.png");
    // The alias is file-qualified: a bare pathKey never becomes a lookup key,
    // so file B can never reach file A's parent crop through it.
    expect(map.has(JSON.stringify(["3"]))).toBe(false);
    expect(map.get("file-a::" + JSON.stringify(["3"]))?.questionDiagram).toBe(
      "fig-a.png",
    );
  });
});
