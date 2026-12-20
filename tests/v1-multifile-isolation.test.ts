import { describe, expect, it } from "vitest";

import { resolveEntities } from "../src/inngest/functions/v1/merge-entities/resolve-entities";
import {
  buildResolutionPrompt,
  rawTextKey,
} from "../src/inngest/functions/v1/merge-entities/resolver";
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
  } as never;
}

const OPTIONS = {
  A: { text: "one" },
  B: { text: "two" },
  C: { text: "three" },
  D: { text: "four" },
};

function stem(path: string[], text: string) {
  return { path, question: { text, figures: [] }, issues: [] };
}

function optionsOnly(path: string[]) {
  return { path, options: OPTIONS, issues: [] };
}

describe("stitcher: multi-file isolation", () => {
  it("never borrows an ancestor stem from another file's path tree", () => {
    const result = resolveEntities({
      files: [
        { fileId: "paper-a", fileName: "set_a.pdf" },
        { fileId: "paper-b", fileName: "set_b.pdf" },
      ],
      pages: [
        page("paper-a", 1, [stem(["3"], "A: what is the capital of Nepal?")]),
        // Paper B prints only the sub-part label of its own question 3.
        page("paper-b", 1, [
          stem(["3", "i"], "B: name the two rivers."),
          stem(["3", "ii"], "B: name the two lakes."),
        ]),
      ],
    });

    const bChild = result.questions.find((q) => q.label === "3(i)");
    expect(bChild).toBeDefined();
    expect(bChild!.question).not.toContain("capital of Nepal");
    expect(bChild!.question).toBe("B: name the two rivers.");
    expect(bChild!.parentContext).toBeUndefined();
  });

  it("does not adopt another question paper's stem through a lone-child fold", () => {
    const result = resolveEntities({
      files: [
        { fileId: "paper-a", fileName: "set_a.pdf" },
        { fileId: "paper-b", fileName: "set_b.pdf" },
      ],
      pages: [
        // Paper A's question 4 lost its stem: only the options were read.
        page("paper-a", 1, [optionsOnly(["4"])]),
        // Paper B's unrelated 4(i) carries the stem paper A is missing.
        page("paper-b", 1, [
          {
            path: ["4", "i"],
            question: { text: "B only: define osmosis.", figures: [] },
            solution: { text: "Movement of water across a membrane." },
            issues: [],
          },
        ]),
      ],
    });

    const aFour = result.questions.find(
      (q) => q.fileId === "paper-a" && q.pathKey === "[\"4\"]",
    );
    expect(aFour).toBeDefined();
    expect(aFour!.question).toBe("");
    const bChild = result.questions.find(
      (q) => q.fileId === "paper-b" && q.pathKey === "[\"4\",\"i\"]",
    );
    expect(bChild).toBeDefined();
    expect(bChild!.question).toBe("B only: define osmosis.");
  });

  it("never binds an answer row to a question printed in another file", () => {
    const result = resolveEntities({
      files: [
        { fileId: "paper-a", fileName: "set_a.pdf" },
        { fileId: "paper-b", fileName: "set_b.pdf" },
      ],
      pages: [
        page("paper-a", 1, [optionsOnly(["1"]), { path: ["7"], answerKey: "B" }]),
        page("paper-b", 1, [stem(["7"], "B only: state Ohm's law."), optionsOnly(["7"])]),
      ],
    });

    const bSeven = result.questions.find(
      (q) => q.fileId === "paper-b" && q.pathKey === "[\"7\"]",
    );
    expect(bSeven).toBeDefined();
    expect(bSeven!.correctOption).toBeNull();
  });

  it("scopes sibling detection to one file", () => {
    const result = resolveEntities({
      files: [
        { fileId: "paper-a", fileName: "set_a.pdf" },
        { fileId: "paper-b", fileName: "set_b.pdf" },
      ],
      pages: [
        page("paper-a", 1, [
          stem(["2"], "A: answer any two of the following."),
          {
            path: ["2", "i"],
            question: {
              text: "A: answer any two of the following.",
              figures: [],
            },
            solution: { text: "A: first worked answer." },
            issues: [],
          },
        ]),
        // Paper B prints a sibling label only in ITS numbering stream.
        page("paper-b", 1, [stem(["2", "ii"], "B: second sub-part.")]),
      ],
    });

    const aTwo = result.questions.find(
      (q) => q.fileId === "paper-a" && q.pathKey === "[\"2\"]",
    );
    expect(aTwo).toBeDefined();
    expect(aTwo!.solution).toBe("A: first worked answer.");
    expect(
      result.questions.filter((q) => q.fileId === "paper-a"),
    ).toHaveLength(1);
  });

  it("gives the resolver only the page text of the entity's own file", () => {
    const unresolved = [
      { id: "u-a", fileId: "paper-a", pageNo: 2, entity: { path: ["5"] }, reasons: ["no-usable-content"] },
      { id: "u-b", fileId: "paper-b", pageNo: 2, entity: { path: ["5"] }, reasons: ["no-usable-content"] },
    ] as never;
    const prompt = buildResolutionPrompt({
      unresolved,
      pageRawTexts: new Map([
        [rawTextKey("paper-a", 2), "ALPHA PAPER PAGE TWO"],
        [rawTextKey("paper-b", 2), "BETA PAPER PAGE TWO"],
      ]),
      neighbors: new Map(),
    });

    const aBlock = prompt
      .split(/\n(?=\d+\. id: )/)
      .find((block) => block.includes('"u-a"'))!;
    const bBlock = prompt
      .split(/\n(?=\d+\. id: )/)
      .find((block) => block.includes('"u-b"'))!;
    expect(aBlock).toContain("ALPHA PAPER PAGE TWO");
    expect(aBlock).not.toContain("BETA PAPER PAGE TWO");
    expect(bBlock).toContain("BETA PAPER PAGE TWO");
    expect(bBlock).not.toContain("ALPHA PAPER PAGE TWO");
  });

  it("still folds a paired solutions paper into its own question paper", () => {
    const result = resolveEntities({
      files: [
        { fileId: "paper-q", fileName: "physics_mock_solutions_and_questions.pdf" },
        { fileId: "paper-s", fileName: "physics_mock_solutions.pdf" },
      ],
      pages: [
        page("paper-q", 1, [stem(["21"], "Q21 stem"), optionsOnly(["21"])]),
        page("paper-s", 1, [
          { path: ["21", "a"], answerKey: "A", issues: [] },
        ]),
      ],
    });

    const q21 = result.questions.find((q) => q.fileId === "paper-q");
    expect(q21).toBeDefined();
    expect(q21!.path).toEqual(["21"]);
    expect(q21!.correctOption).toBe("A");
    expect(result.questions).toHaveLength(1);
  });
});


