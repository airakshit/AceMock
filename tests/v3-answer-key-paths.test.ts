import { describe, expect, it } from "vitest";

import { mergeOcrResults } from "../src/inngest/functions/v3/merge-entities/merge-ocr-results";
import {
  inferPageKind,
  planAnswerKeyPathRenames,
  renamePagePaths,
  type PageKindList,
} from "../src/inngest/functions/v3/ocr-page/page-kind";
import {
  answerKeyFromPathSuffix,
  stripAnswerKeySuffix,
} from "../src/inngest/functions/v3/stitch/pairing";
import type { OcrPageResult } from "../src/inngest/functions/v3/ocr-page/types";
import type { StructuredPageParseResult } from "../src/inngest/functions/v3/ocr-page/super-schema";

const BOUNDARY = {
  top: { cutoff: false, firstLabelPath: null },
  bottom: { lastLabelPath: null, lastPieceCutOff: false },
};

function page(
  fileId: string,
  pageKind: PageKindList,
  entities: unknown[],
  pageNo = 1,
): OcrPageResult {
  return {
    pageNo,
    pageId: `${fileId}-p${pageNo}`,
    fileId,
    rawText: "page",
    status: "completed",
    survivedValidation: true,
    isRelevant: true,
    boundary: { top: { ...BOUNDARY.top }, bottom: { ...BOUNDARY.bottom } },
    parsedData: {
      pageNo,
      pageKind: pageKind as never,
      isRelevant: true,
      boundary: { top: { ...BOUNDARY.top }, bottom: { ...BOUNDARY.bottom } },
      entities: entities as never,
    },
  };
}

function questionEntity(n: number) {
  return {
    path: [String(n)],
    question: { text: `Question ${n} asks for a value.`, figures: [] },
    options: {
      A: { text: "first" },
      B: { text: "second" },
      C: { text: "third" },
      D: { text: "fourth" },
    },
    issues: [],
  };
}

/** Solutions entry: reprints the stem AND prints `serial(answerKey) working`. */
function solutionEntry(path: string[]) {
  return {
    path,
    question: { text: `Restated stem for ${path.join(".")}.`, figures: [] },
    solution: { text: `Working for ${path.join(".")}.`, figures: [] },
    issues: [],
  };
}

const QUESTION_NAME = "PEA_Engineering_Weekly_Mock_Test_Questions_9th.pdf";
const SOLUTION_NAME =
  "PEA_Engineering_Weekly_Mock_Test_Hints_&_Solution_9th.pdf";

describe("page kind inference", () => {
  it("classifies question, solution, answer-row and empty pages", () => {
    expect(inferPageKind([questionEntity(1)])).toEqual(["questions"]);
    expect(inferPageKind([solutionEntry(["1"])])).toEqual([
      "questions",
      "solutions",
    ]);
    expect(
      inferPageKind([
        { path: ["1"], solution: { text: "worked" }, issues: [] },
        { path: ["2"], solution: { text: "worked" }, issues: [] },
      ]),
    ).toEqual(["solutions"]);
    expect(
      inferPageKind([
        { path: ["3"], answerKey: "B", issues: [] },
        { path: ["4"], answerKey: "C", issues: [] },
      ]),
    ).toEqual(["answer_key"]);
    expect(inferPageKind([])).toEqual(["other"]);
  });
});

describe("answer-key path normalization: 1(a), 2(b), 4(a)", () => {
  it("moves the trailing letter from path to answerKey and binds the solutions", () => {
    const q = "q-file";
    const s = "s-file";
    const result = mergeOcrResults(
      [
        page(q, ["questions"], [1, 2, 3, 4].map(questionEntity)),
        page(
          s,
          ["solutions"],
          [
            solutionEntry(["1", "a"]),
            solutionEntry(["2", "b"]),
            solutionEntry(["4", "a"]),
          ],
        ),
      ],
      undefined,
      [
        { fileId: q, fileName: QUESTION_NAME },
        { fileId: s, fileName: SOLUTION_NAME },
      ],
    );

    // No solutions-paper rows: 4 questions, not 7.
    expect(result.questions).toHaveLength(4);
    const one = result.questions.find((question) => question.label === "1")!;
    expect(one.correctOption).toBe("A");
    expect(one.solution).toContain("Working for 1.a");
    const two = result.questions.find((question) => question.label === "2")!;
    expect(two.correctOption).toBe("B");
    expect(two.solution).toContain("Working for 2.b");
    expect(result.warnings.some((w) => w.includes("ANSWER KEYS"))).toBe(true);
  });

  it("keeps 1(a) and 1(b) as sub-questions when one serial prints both letters", () => {
    const q = "q-file";
    const s = "s-file";
    const result = mergeOcrResults(
      [
        page(
          q,
          ["questions"],
          [
            {
              path: ["1", "a"],
              question: { text: "Part a of question one.", figures: [] },
              options: { A: { text: "x" }, B: { text: "y" } },
              issues: [],
            },
            {
              path: ["1", "b"],
              question: { text: "Part b of question one.", figures: [] },
              options: { A: { text: "z" }, B: { text: "w" } },
              issues: [],
            },
          ],
        ),
        page(
          s,
          ["solutions"],
          [solutionEntry(["1", "a"]), solutionEntry(["1", "b"])],
        ),
      ],
      undefined,
      [
        { fileId: q, fileName: QUESTION_NAME },
        { fileId: s, fileName: SOLUTION_NAME },
      ],
    );

    expect(result.questions).toHaveLength(2);
    expect(result.questions.map((question) => question.pathKey)).toEqual([
      '["1","a"]',
      '["1","b"]',
    ]);
    expect(
      result.questions.every((question) => question.correctOption == null),
    ).toBe(true);
    expect(
      result.questions.map((question) => question.solution).join(" | "),
    ).toContain("Working for 1.b");
  });

  it("never rewrites paths on a questions page", () => {
    const plan = planAnswerKeyPathRenames([
      {
        fileId: "q-file",
        pageNo: 1,
        pageKind: ["questions"],
        entities: [solutionEntry(["1", "a"]) as never],
      },
    ]);
    expect(plan.renames.size).toBe(0);
    expect(plan.demoted).toBe(0);
  });

  it("keeps a lone lettered entry on a mixed page but demotes a varied series", () => {
    const lone = planAnswerKeyPathRenames([
      {
        fileId: "f",
        pageNo: 1,
        pageKind: ["questions", "solutions"],
        entities: [solutionEntry(["1", "a"]) as never],
      },
    ]);
    expect(lone.renames.size).toBe(0);
    expect(lone.kept).toBe(1);

    const series = planAnswerKeyPathRenames([
      {
        fileId: "f",
        pageNo: 1,
        pageKind: ["questions", "solutions"],
        entities: [
          solutionEntry(["1", "a"]),
          solutionEntry(["2", "c"]),
        ] as never,
      },
    ]);
    expect(series.renames.get('["1","a"]')).toEqual(["1"]);
    expect(series.answerKeys.get('["2","c"]')).toBe("C");
    expect(series.demoted).toBe(2);
  });

  it("moves the page boundary and section ranges with the demoted entity", () => {
    const parsed = {
      pageNo: 1,
      pageKind: ["solutions"],
      isRelevant: true,
      boundary: {
        top: { cutoff: true, firstLabelPath: ["7", "c"] },
        bottom: { lastLabelPath: ["7", "c"], lastPieceCutOff: false },
      },
      sections: [
        {
          label: "Section A",
          startPath: ["7", "c"],
          endPath: ["7", "c"],
        },
      ],
      entities: [solutionEntry(["7", "c"])],
    } as unknown as StructuredPageParseResult;

    const plan = planAnswerKeyPathRenames([
      {
        fileId: "s-file",
        pageNo: 1,
        pageKind: ["solutions"],
        entities: parsed.entities,
      },
    ]);
    const renamed = renamePagePaths(parsed, plan);

    expect(renamed.entities[0].path).toEqual(["7"]);
    expect(renamed.entities[0].answerKey).toBe("C");
    expect(renamed.boundary.top.firstLabelPath).toEqual(["7"]);
    expect(renamed.boundary.bottom.lastLabelPath).toEqual(["7"]);
    expect(renamed.sections?.[0].startPath).toEqual(["7"]);
    expect(renamed.sections?.[0].endPath).toEqual(["7"]);
  });
});

describe("answer-key path suffix fallback", () => {
  it("strips only a two-segment <serial><letter> path", () => {
    expect(stripAnswerKeySuffix('["21","a"]')).toBe('["21"]');
    expect(answerKeyFromPathSuffix('["21","a"]')).toBe("A");

    // A deeper sub-part chain ending in a letter is NOT an answer key. The
    // Q28 key prints "(vii)a" after "(vii)c"; stripping it would retarget A
    // onto 28(VII) and overwrite the correct C.
    expect(stripAnswerKeySuffix('["28","vii","a"]')).toBeNull();
    expect(answerKeyFromPathSuffix('["28","vii","a"]')).toBeNull();

    // The serial itself must be arabic.
    expect(stripAnswerKeySuffix('["iv","a"]')).toBeNull();
  });
});
