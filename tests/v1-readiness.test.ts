import { describe, expect, it } from "vitest";

import { resolveEntities } from "../src/inngest/functions/v1/merge-entities/resolve-entities";
import {
  buildFailureReasons,
  buildReadiness,
  deriveReadiness,
  isMissingText,
} from "../src/inngest/functions/v1/merge-entities/readiness";

const BOUNDARY = {
  top: { cutoff: false, firstLabelPath: null },
  bottom: { lastLabelPath: null, lastPieceCutOff: false },
};

function page(fileId: string, pageNo: number, entities: unknown[]): unknown {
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

describe("V1 readiness: answer-row amendment", () => {
  it("removes missing solution when an answer row supplies a key (key-only paper is complete)", () => {
    const fileId = "q-file";
    const result = resolveEntities({
      files: [{ fileId, fileName: "questions.pdf" }],
      pages: [
        page(fileId, 1, [question(["5"], "A printed question.", true)]),
        page(fileId, 2, [answerRow(["5"], "B")]),
      ],
    });

    const q = result.questions[0];
    expect(q.correctOption).toBe("B");
    // Answer row supplied the key, but solution text is still missing.
    expect(q.isReady).toBe(false);
    expect(q.failureReasons ?? []).toContain("incomplete_solution");
    expect(q.failureReasons ?? []).not.toContain("missing_answer_key");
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
    expect(q.failureReasons ?? []).toContain("incomplete_solution");
    expect(q.failureReasons ?? []).toContain("missing_answer_key");
  });
});

describe("V1 readiness: isMissingText", () => {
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

describe("V1 readiness: missing solution assignment", () => {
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
    expect(reasons).toContain("incomplete_solution");
    expect(reasons).toContain("missing_answer_key");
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
    expect(reasons).toContain("incomplete_solution");
    expect(reasons).not.toContain("missing_answer_key");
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
    expect(reasons).toContain("incomplete_solution");
    expect(reasons).not.toContain("missing_answer_key");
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
    expect(reasons).toContain("incomplete_solution");
    expect(reasons).toContain("missing_answer_key");
  });
});

describe("V1 readiness: buildFailureReasons", () => {
  it("combines readiness, figure, and text reasons in order", () => {
    const reasons = buildFailureReasons(
      ["incomplete_solution", "missing_answer_key"],
      "figure_unresolved",
    );
    expect(reasons).toEqual([
      "incomplete_solution",
      "missing_answer_key",
      "figure_unresolved",
    ]);
  });

  it("omits a null figure reason", () => {
    const reasons = buildFailureReasons(["incomplete_solution"], null);
    expect(reasons).toEqual(["incomplete_solution"]);
  });

  it("drops duplicate codes", () => {
    const reasons = buildFailureReasons(
      ["incomplete_question", "incomplete_question"],
      "figure_unresolved",
    );
    expect(reasons).toEqual(["incomplete_question", "figure_unresolved"]);
  });
});

describe("V1 readiness: the five DB codes", () => {
  const base = {
    question: "What is 2+2?",
    questionFigureCount: 0,
    hasOptions: true,
    optionCount: 4,
    solution: "Add the two numbers.",
    answerKey: "C",
    answerValue: null,
  };

  it("marks fewer than four options incomplete", () => {
    expect(deriveReadiness({ ...base, optionCount: 3 }).reasons).toEqual([
      "incomplete_option",
    ]);
    expect(deriveReadiness({ ...base, optionCount: 0 }).reasons).toEqual([
      "incomplete_option",
    ]);
  });

  it("counts an option with neither text nor a diagram as missing", () => {
    expect(
      deriveReadiness({ ...base, optionCount: 4, completeOptionCount: 3 })
        .reasons,
    ).toEqual(["incomplete_option"]);
  });

  it("marks a stem issue incomplete even when text is present", () => {
    expect(
      deriveReadiness({ ...base, questionTextIncomplete: true }).reasons,
    ).toEqual(["incomplete_question"]);
  });

  it("marks a cut-off solution incomplete", () => {
    expect(
      deriveReadiness({ ...base, solutionTextIncomplete: true }).reasons,
    ).toEqual(["incomplete_solution"]);
  });

  it("is ready with a key-only answer when all four parts are present", () => {
    expect(deriveReadiness(base)).toEqual({ isReady: true, reasons: [] });
  });

  it("reports every gap at once, with no code lost or repeated", () => {
    const { isReady, reasons } = deriveReadiness({
      question: "",
      questionFigureCount: 0,
      questionTextIncomplete: true,
      hasOptions: true,
      optionCount: 2,
      completeOptionCount: 1,
      solution: null,
      solutionTextIncomplete: true,
      answerKey: null,
      answerValue: null,
    });
    expect(isReady).toBe(false);
    expect(reasons).toEqual([
      "incomplete_question",
      "incomplete_option",
      "incomplete_solution",
      "missing_answer_key",
    ]);
    expect(reasons).toHaveLength(new Set(reasons).size);
  });

  it("does not let completeOptionCount hide fewer printed options", () => {
    expect(
      deriveReadiness({ ...base, optionCount: 3, completeOptionCount: 4 })
        .reasons,
    ).toEqual(["incomplete_option"]);
  });

  it("does not treat a blank answer key or value as an answer", () => {
    expect(
      deriveReadiness({ ...base, answerKey: "  ", answerValue: "" }).reasons,
    ).toEqual(["missing_answer_key"]);
  });
});

describe("V1 readiness: buildReadiness", () => {
  const base = {
    question: "What is 2+2?",
    questionFigureCount: 0,
    hasOptions: true,
    optionCount: 4,
    solution: "Add the two numbers.",
    answerKey: "C",
    answerValue: null,
  };

  it("ties isReady to the persisted array", () => {
    expect(buildReadiness(base, null)).toEqual({
      failureReasons: [],
      isReady: true,
    });

    const unready = buildReadiness(base, "figure_unresolved");
    expect(unready.failureReasons).toEqual(["figure_unresolved"]);
    expect(unready.isReady).toBe(false);
  });
});


