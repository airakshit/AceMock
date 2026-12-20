import { describe, expect, it } from "vitest";
import {
  applyContextPass,
  buildContextPassPrompt,
  type ContextPassVerdict,
} from "../src/inngest/functions/v1/merge-entities/context-pass";
import type { ResolvedQuestion } from "../src/inngest/functions/v1/merge-entities/types";

const parentBox = { xMin: 0.1, yMin: 0.2, xMax: 0.3, yMax: 0.4 };

function question(overrides: Partial<ResolvedQuestion> = {}): ResolvedQuestion {
  return {
    fileId: "file-1",
    pageNos: [1],
    path: ["4", "ii"],
    label: "4(ii)",
    pathKey: '["4","ii"]',
    recordKey: 'd0|Section A|["4","ii"]',
    question: "Find the current through R1.",
    options: [],
    correctOption: null,
    marks: 2,
    solution: "Using Ohm's law, $I = 2\\text{ A}$.",
    answerValue: "2",
    isReady: true,
    ...overrides,
  };
}

function verdict(
  id: string,
  overrides: Partial<ContextPassVerdict> = {},
): ContextPassVerdict {
  return {
    id,
    requiresParentFigure: false,
    figurePathKey: null,
    figureNotes: null,
    textStatus: "not_applicable",
    resolvedText: null,
    notes: null,
    ...overrides,
  };
}

describe("V1 context pass: parent figure dependency", () => {
  it("inherits the parent's resolved figure and clears missing_figure", () => {
    const q = question({
      issues: ["missing_figure"],
      parentContext: {
        label: "4",
        question: "In the given circuit, answer the following:",
        figureDescriptions: ["A circuit with a 12 V battery and R1"],
        questionFigures: [parentBox],
        pathKey: '["4"]',
      },
    });

    applyContextPass(
      [q],
      [verdict(q.recordKey!, { requiresParentFigure: true })],
    );

    expect(q.questionFigures).toEqual([parentBox]);
    expect(q.issues).toBeUndefined();
    expect(q.figureNotFound).toBeUndefined();
    expect(q.inheritedFigurePathKey).toBe('["4"]');
    expect(q.figureDescriptions).toEqual([
      "A circuit with a 12 V battery and R1",
    ]);
  });

  it("keeps missing_figure when the model says no parent figure is needed", () => {
    const q = question({
      issues: ["missing_figure"],
      parentContext: {
        label: "4",
        question: "Answer the following:",
        figureDescriptions: [],
        pathKey: '["4"]',
      },
    });

    applyContextPass(
      [q],
      [verdict(q.recordKey!, { requiresParentFigure: false })],
    );

    expect(q.questionFigures).toBeUndefined();
    expect(q.issues).toEqual(["missing_figure"]);
    expect(q.figureNotFound).toBe(true);
    expect(q.inheritedFigurePathKey).toBeUndefined();
  });
});

describe("V1 context pass: parent figure candidates", () => {
  const siblingBox = { xMin: 0.1, yMin: 0.2, xMax: 0.3, yMax: 0.4 };
  const otherBox = { xMin: 0.5, yMin: 0.6, xMax: 0.7, yMax: 0.8 };

  it("inherits from the first sub-part when the parent stem was merged into it", () => {
    const sibling = question({
      path: ["28", "vi", "i"],
      label: "28(VI)(i)",
      pathKey: '["28","vi","i"]',
      recordKey: 'd0|A|["28","vi","i"]',
      questionFigures: [siblingBox],
      figureDescriptions: ["A resistor network with nodes A to F."],
    });
    const child = question({
      path: ["28", "vi", "ii"],
      label: "28(VI)(ii)",
      pathKey: '["28","vi","ii"]',
      recordKey: 'd0|A|["28","vi","ii"]',
      question: "Across AD is",
      issues: ["missing_figure"],
    });

    applyContextPass(
      [sibling, child],
      [verdict(child.recordKey!, { requiresParentFigure: true })],
    );

    expect(child.questionFigures).toEqual([siblingBox]);
    expect(child.inheritedFigurePathKey).toBe('["28","vi","i"]');
    expect(child.issues).toBeUndefined();
    expect(child.figureNotFound).toBeUndefined();
    expect(child.figureDescriptions).toEqual([
      "A resistor network with nodes A to F.",
    ]);
  });

  it("uses the model's pathKey only when several candidates exist", () => {
    const first = question({
      path: ["28", "vi", "i"],
      label: "28(VI)(i)",
      pathKey: '["28","vi","i"]',
      recordKey: 'd0|A|["28","vi","i"]',
      questionFigures: [siblingBox],
      figureDescriptions: ["A circuit with nodes A, B, C."],
    });
    const second = question({
      path: ["28", "vi", "ii"],
      label: "28(VI)(ii)",
      pathKey: '["28","vi","ii"]',
      recordKey: 'd0|A|["28","vi","ii"]',
      questionFigures: [otherBox],
      figureDescriptions: ["A circuit with nodes D, E, F."],
    });
    const child = question({
      path: ["28", "vi", "iii"],
      label: "28(VI)(iii)",
      pathKey: '["28","vi","iii"]',
      recordKey: 'd0|A|["28","vi","iii"]',
      question: "Across AF is",
      issues: ["missing_figure"],
    });

    applyContextPass(
      [first, second, child],
      [
        verdict(child.recordKey!, {
          requiresParentFigure: true,
          figurePathKey: '["28","vi","ii"]',
        }),
      ],
    );

    expect(child.inheritedFigurePathKey).toBe('["28","vi","ii"]');
    expect(child.questionFigures).toEqual([otherBox]);
  });

  it("does not inherit when several candidates exist and the model picks none", () => {
    const first = question({
      path: ["28", "vi", "i"],
      label: "28(VI)(i)",
      pathKey: '["28","vi","i"]',
      recordKey: 'd0|A|["28","vi","i"]',
      questionFigures: [siblingBox],
      figureDescriptions: ["A circuit with nodes A, B, C."],
    });
    const second = question({
      path: ["28", "vi", "ii"],
      label: "28(VI)(ii)",
      pathKey: '["28","vi","ii"]',
      recordKey: 'd0|A|["28","vi","ii"]',
      questionFigures: [otherBox],
      figureDescriptions: ["A circuit with nodes D, E, F."],
    });
    const child = question({
      path: ["28", "vi", "iii"],
      label: "28(VI)(iii)",
      pathKey: '["28","vi","iii"]',
      recordKey: 'd0|A|["28","vi","iii"]',
      question: "Across AF is",
      issues: ["missing_figure"],
    });

    applyContextPass(
      [first, second, child],
      [verdict(child.recordKey!, { requiresParentFigure: true })],
    );

    expect(child.inheritedFigurePathKey).toBeUndefined();
    expect(child.issues).toEqual(["missing_figure"]);
    expect(child.figureNotFound).toBe(true);
  });

  it("never trusts a pathKey that is not a candidate", () => {
    const first = question({
      path: ["28", "vi", "i"],
      label: "28(VI)(i)",
      pathKey: '["28","vi","i"]',
      recordKey: 'd0|A|["28","vi","i"]',
      questionFigures: [siblingBox],
      figureDescriptions: ["A circuit with nodes A, B, C."],
    });
    const second = question({
      path: ["28", "vi", "ii"],
      label: "28(VI)(ii)",
      pathKey: '["28","vi","ii"]',
      recordKey: 'd0|A|["28","vi","ii"]',
      questionFigures: [otherBox],
      figureDescriptions: ["A circuit with nodes D, E, F."],
    });
    const child = question({
      path: ["28", "vi", "iii"],
      label: "28(VI)(iii)",
      pathKey: '["28","vi","iii"]',
      recordKey: 'd0|A|["28","vi","iii"]',
      question: "Across AF is",
      issues: ["missing_figure"],
    });

    applyContextPass(
      [first, second, child],
      [
        verdict(child.recordKey!, {
          requiresParentFigure: true,
          figurePathKey: '["99"]',
        }),
      ],
    );

    expect(child.inheritedFigurePathKey).toBeUndefined();
    expect(child.issues).toEqual(["missing_figure"]);
  });
});

describe("V1 context pass: incomplete text", () => {
  it("rewrites the stem when the model states resolved", () => {
    const q = question({
      question: "The distance covered by the car in 8",
      issues: ["incomplete_question_text"],
    });

    applyContextPass(
      [q],
      [
        verdict(q.recordKey!, {
          textStatus: "resolved",
          resolvedText:
            "The distance covered by the car in 8 s is $160\\text{ m}$.",
          notes: "Joined the split sentence from the next page.",
        }),
      ],
    );

    expect(q.question).toBe(
      "The distance covered by the car in 8 s is $160\\text{ m}$.",
    );
    expect(q.issues).toBeUndefined();
    expect(q.failureReasons ?? []).not.toContain("incomplete_question");
  });

  it("keeps the issue and flags review when the model states unresolved", () => {
    const q = question({
      question: "A solid sphere of mass $M$ rolls without slipping down",
      issues: ["incomplete_question_text"],
    });

    applyContextPass(
      [q],
      [
        verdict(q.recordKey!, {
          textStatus: "unresolved",
          notes: "The missing incline angle is not printed anywhere.",
        }),
      ],
    );

    expect(q.question).toBe(
      "A solid sphere of mass $M$ rolls without slipping down",
    );
    expect(q.issues).toEqual(["incomplete_question_text"]);
    // The unresolved issue must survive persistence, not just the logs.
    expect(q.failureReasons).toContain("incomplete_question");
    expect(q.isReady).toBe(false);
    expect(q.needsReview).toBe(true);
    expect(
      (q.reviewReasons ?? []).some((reason) =>
        reason.startsWith("incomplete_question_text_unresolved"),
      ),
    ).toBe(true);
  });
});

describe("V1 context pass: readiness after the pass", () => {
  it("keeps a diagram-only option complete", () => {
    const q = question({
      options: [
        { key: "A", text: "$1$", diagram: null },
        { key: "B", text: "$2$", diagram: null },
        { key: "C", text: "$3$", diagram: null },
        { key: "D", text: null, diagram: null },
      ],
      optionFigures: {
        D: { xMin: 0.1, yMin: 0.1, xMax: 0.2, yMax: 0.2 },
      },
      correctOption: "A",
    });

    applyContextPass([q], [verdict(q.recordKey!, {})]);

    expect(q.failureReasons ?? []).not.toContain("incomplete_option");
    expect(q.isReady).toBe(true);
  });
});

describe("V1 context pass: prompt", () => {
  it("passes text and figure descriptions, never an image", () => {
    const prompt = buildContextPassPrompt([
      {
        id: 'd0|A|["4","ii"]',
        label: "4(ii)",
        question: "Find the current through R1.",
        options: ["A. $2\\text{ A}$", "B. $4\\text{ A}$"],
        issues: ["missing_figure"],
        parent: {
          label: "4",
          question: "In the given circuit, answer the following:",
          figureDescriptions: ["A circuit with a 12 V battery and R1"],
        },
        figureCandidates: [
          {
            pathKey: '["4"]',
            label: "4",
            role: "parent",
            figureDescriptions: ["A circuit with a 12 V battery and R1"],
          },
        ],
        neighbors: [
          {
            role: "previous",
            label: "4(i)",
            question: "Find the equivalent resistance.",
            figureDescriptions: [],
          },
        ],
      },
    ]);

    expect(prompt).toContain("parent figure description");
    expect(prompt).toContain("A circuit with a 12 V battery and R1");
    expect(prompt).toContain('"missing_figure"');
    expect(prompt).toContain("requiresParentFigure");
    expect(prompt).toContain("figurePathKey");
    expect(prompt).toContain('pathKey: "[\\"4\\"]"');
    expect(prompt).toContain("resolvedText");
    expect(prompt).toContain("unresolved");
  });
});


