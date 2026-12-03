import { describe, expect, it } from "vitest";

import { resolveEntities } from "../src/inngest/functions/v3/extract-questions/resolve-entities";
import {
  buildFailureReasons,
  deriveReadiness,
  isMissingText,
} from "../src/inngest/functions/v3/extract-questions/readiness";

const BOUNDARY = {
  top: { cutoff: false, firstLabelPath: null },
  bottom: { lastLabelPath: null, lastPieceCutOff: false },
};

function page(
  fileId: string,
  pageNo: number,
  entities: unknown[],
): unknown {
  return {
    pageNo,
    pageId: `${fileId}-p${pageNo}`,
    fileId,
    rawText: "page",
    status: "completed",
    survivedValidation: true,
    isRelevant: true,
    boundary: BOUNDARY,
    parsedData: {
      pageNo,
      isRelevant: true,
      boundary: BOUNDARY,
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

function question(path: string[], text = "", options = true) {
  return {
    path,
    question: { text, figures: [] },
    options: options ? OPTIONS : undefined,
    issues: [],
  };
}

function answerRow(path: string[], answerKey?: string, answerValue?: string) {
  return {
    path,
    answerKey,
    answerValue,
    issues: [],
  };
}

describe("v3 readiness: answer-row amendment", () => {
  it("removes missing solution when an answer row supplies a key (key-only paper is complete)", () => {
    const fileId = "q-file";
    const result = resolveEntities({
      files: [{ fileId, fileName: "questions.pdf" }],
      pages: [
        page(fileId, 1, [
          question(["5"], "A printed question.", true),
        ]),
        page(fileId, 2, [answerRow(["5"], "B")]),
      ],
    });

    const q = result.questions[0];
    expect(q.correctOption).toBe("B");
    // Answer row supplied the key, but solution text is still missing.
    expect(q.isReady).toBe(false);
    expect(q.failureReasons ?? []).toContain("missing solution");
    expect(q.failureReasons ?? []).not.toContain("missing answer key");
  });

  it("keeps missing solution when no answer row matches", () => {
    const fileId = "q-file";
    const result = resolveEntities({
      files: [{ fileId, fileName: "questions.pdf" }],
      pages: [
        page(fileId, 1, [
          question(["5"], "A printed question with no answer.", true),
        ]),
      ],
    });

    const q = result.questions[0];
    expect(q.correctOption).toBeNull();
    expect(q.isReady).toBe(false);
    expect(q.failureReasons ?? []).toContain("missing solution");
    expect(q.failureReasons ?? []).toContain("missing answer key");
  });
});

describe("v3 readiness: isMissingText", () => {
  it("treats null, undefined, and empty strings as missing", () => {
    expect(isMissingText(null)).toBe(true);
    expect(isMissingText(undefined)).toBe(true);
    expect(isMissingText("")).toBe(true);
    expect(isMissingText("   ")).toBe(true);
  });

  it("treats non-empty strings as present", () => {
    expect(isMissingText("hello")).toBe(false);
    expect(isMissingText("  x  ")).toBe(false);
    expect(isMissingText("0")).toBe(false);
  });
});

describe("v3 readiness: missing solution assignment", () => {
  it("pushes missing solution + missing answer key when solution and answer are both absent", () => {
    const { isReady, reasons } = deriveReadiness({
      question: "What is 2+2?",
      questionFigureCount: 0,
      hasOptions: true,
      optionCount: 4,
      solution: null,
      answerKey: null,
      answerValue: null,
    });
    expect(isReady).toBe(false);
    expect(reasons).toContain("missing solution");
    expect(reasons).toContain("missing answer key");
  });

  it("pushes missing solution when solution text is missing even with an answer key", () => {
    const { isReady, reasons } = deriveReadiness({
      question: "What is 2+2?",
      questionFigureCount: 0,
      hasOptions: true,
      optionCount: 4,
      solution: null,
      answerKey: "C",
      answerValue: null,
    });
    expect(isReady).toBe(false);
    expect(reasons).toContain("missing solution");
    expect(reasons).not.toContain("missing answer key");
  });

  it("pushes missing solution when solution text is missing even with an answer value", () => {
    const { isReady, reasons } = deriveReadiness({
      question: "What is 2+2?",
      questionFigureCount: 0,
      hasOptions: false,
      optionCount: 0,
      solution: null,
      answerKey: null,
      answerValue: "4",
    });
    expect(isReady).toBe(false);
    expect(reasons).toContain("missing solution");
    expect(reasons).not.toContain("missing answer key");
  });

  it("pushes missing solution when solution text is empty string and no answer", () => {
    const { reasons } = deriveReadiness({
      question: "What is 2+2?",
      questionFigureCount: 0,
      hasOptions: true,
      optionCount: 4,
      solution: "",
      answerKey: null,
      answerValue: null,
    });
    expect(reasons).toContain("missing solution");
    expect(reasons).toContain("missing answer key");
  });
});

describe("v3 readiness: buildFailureReasons", () => {
  it("combines readiness, figure, and text reasons in order", () => {
    const reasons = buildFailureReasons(
      ["missing solution", "missing answer key"],
      "figure_unresolved",
      "incomplete_text",
    );
    expect(reasons).toEqual([
      "missing solution",
      "missing answer key",
      "figure_unresolved",
      "incomplete_text",
    ]);
  });

  it("omits null figure and text reasons", () => {
    const reasons = buildFailureReasons(
      ["missing solution"],
      null,
      null,
    );
    expect(reasons).toEqual(["missing solution"]);
  });
});

