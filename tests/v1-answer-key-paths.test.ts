import { describe, expect, it } from "vitest";

import { mergeOcrResults } from "../src/inngest/functions/v1/merge-entities/merge-ocr-results";
import {
  inferPageKind,
  planAnswerKeyPathRenames,
  renamePagePaths,
  type AmbiguousAnswerKey,
  type PageKindList,
} from "../src/inngest/functions/v1/ocr-page/page-kind";
import { parseAnswerKeyDecisions } from "../src/inngest/functions/v1/merge-entities/answer-key-adjudicator";
import {
  answerKeyFromPathSuffix,
  stripAnswerKeySuffix,
} from "../src/inngest/functions/v1/stitch/pairing";
import type { OcrPageResult } from "../src/inngest/functions/v1/ocr-page/types";
import type { StructuredPageParseResult } from "../src/inngest/functions/v1/ocr-page/super-schema";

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

  it("never rewrites a lone lettered path on a questions page", () => {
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

  it("demotes 19.c on a page misclassified as questions, from its neighbours", () => {
    const q = "q-file";
    const s = "s-file";
    // The solutions page was NOT classified "solutions": only the numbering
    // stream can prove that "c" is the answer key. Reported real case.
    const result = mergeOcrResults(
      [
        page(
          q,
          ["questions"],
          [17, 18, 19, 20].map(questionEntity),
        ),
        page(
          s,
          ["questions"],
          [
            solutionEntry(["17"]),
            solutionEntry(["18"]),
            solutionEntry(["19", "c"]),
            solutionEntry(["20"]),
          ],
        ),
      ],
      undefined,
      [
        { fileId: q, fileName: QUESTION_NAME },
        { fileId: s, fileName: SOLUTION_NAME },
      ],
    );

    expect(result.questions).toHaveLength(4);
    const nineteen = result.questions.find(
      (question) => question.pathKey === '["19"]',
    )!;
    expect(nineteen.correctOption).toBe("C");
    expect(nineteen.solution).toContain("Working for 19.c");
    expect(
      result.warnings.some((warning) =>
        warning.includes("one level deeper than their neighbours"),
      ),
    ).toBe(true);
  });

  it("reads decorated labels ((19). / (c).) as the same <serial><letter> shape", () => {
    const plan = planAnswerKeyPathRenames([
      {
        fileId: "s-file",
        pageNo: 1,
        pageKind: ["solutions"],
        entities: [
          solutionEntry(["(17)."]),
          solutionEntry(["(18)."]),
          solutionEntry(["(19).", "(c)."]),
        ] as never,
      },
    ]);
    expect(plan.renames.get('["19","c"]')).toEqual(["(19)."]);
    expect(plan.answerKeys.get('["19","c"]')).toBe("C");
  });

  it("keeps the section prefix when the serial sits under a section", () => {
    const plan = planAnswerKeyPathRenames([
      {
        fileId: "s-file",
        pageNo: 1,
        pageKind: ["solutions"],
        entities: [
          solutionEntry(["Section A", "17"]),
          solutionEntry(["Section A", "18"]),
          solutionEntry(["Section A", "19", "c"]),
        ] as never,
      },
    ]);
    expect(plan.renames.get('["section a","19","c"]')).toEqual([
      "Section A",
      "19",
    ]);
    expect(plan.demoted).toBe(1);
  });

  it("keeps a real sub-question series even when neighbours are plain serials", () => {
    const plan = planAnswerKeyPathRenames([
      {
        fileId: "s-file",
        pageNo: 1,
        pageKind: ["solutions"],
        entities: [
          solutionEntry(["17"]),
          solutionEntry(["18"]),
          solutionEntry(["19", "a"]),
          solutionEntry(["19", "b"]),
          solutionEntry(["20"]),
        ] as never,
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

    // A serial+key printed as ONE segment keeps its separator: ["19.c"].
    expect(stripAnswerKeySuffix('["19.c"]')).toBe('["19"]');
    expect(answerKeyFromPathSuffix('["section a","19.c"]')).toBe("C");
    // No separator -> could be a sub-part label, never stripped.
    expect(stripAnswerKeySuffix('["19c"]')).toBeNull();

    // A section prefix is fine: the segment before the letter is the serial.
    expect(stripAnswerKeySuffix('["section a","19","c"]')).toBe(
      '["section a","19"]',
    );
    expect(answerKeyFromPathSuffix('["section a","19","c"]')).toBe("C");
  });
});

describe("answer-key evidence: structural rules", () => {
  it("demotes 19.c when the working was transcribed as the question text", () => {
    // The reported shape: the model read "19.c <working>" and filed the
    // working under `question.text` (no solution block). The MCQ parent is the
    // only evidence needed â€” no page kind, no neighbours, no solution text.
    const plan = planAnswerKeyPathRenames([
      {
        fileId: "s-file",
        pageNo: 1,
        pageKind: ["questions"],
        entities: [
          questionEntity(19),
          {
            path: ["19", "c"],
            question: { text: "Using v = u + at, the body reaches 20 m/s." },
            issues: [],
          },
        ] as never,
      },
    ]);

    expect(plan.renames.get('["19","c"]')).toEqual(["19"]);
    expect(plan.answerKeys.get('["19","c"]')).toBe("C");
    expect(plan.demoted).toBe(1);
    expect(plan.ambiguous).toHaveLength(0);
  });

  it("demotes every entry of a file that annotates its serials, whatever the page kind", () => {
    const plan = planAnswerKeyPathRenames([
      {
        fileId: "s-file",
        pageNo: 1,
        pageKind: ["questions"],
        entities: [
          solutionEntry(["17", "a"]),
          solutionEntry(["18", "b"]),
          solutionEntry(["19", "c"]),
          solutionEntry(["20", "a"]),
        ] as never,
      },
    ]);

    expect(plan.demoted).toBe(4);
    expect(plan.renames.get('["19","c"]')).toEqual(["19"]);
    expect(plan.answerKeys.get('["20","a"]')).toBe("A");
  });

  it("demotes a key fused into the serial segment (19.c as one label)", () => {
    const plan = planAnswerKeyPathRenames([
      {
        fileId: "s-file",
        pageNo: 1,
        pageKind: ["solutions"],
        entities: [solutionEntry(["19.c"])] as never,
      },
    ]);

    expect(plan.renames.get('["19.c"]')).toEqual(["19"]);
    expect(plan.answerKeys.get('["19.c"]')).toBe("C");
    expect(plan.demoted).toBe(1);
  });

  it("does not split a bare 19c with no separator", () => {
    const plan = planAnswerKeyPathRenames([
      {
        fileId: "s-file",
        pageNo: 1,
        pageKind: ["solutions"],
        entities: [solutionEntry(["19c"])] as never,
      },
    ]);

    expect(plan.renames.size).toBe(0);
  });

  it("never treats a lettered entry that prints its own options as a key", () => {
    const plan = planAnswerKeyPathRenames([
      {
        fileId: "q-file",
        pageNo: 1,
        pageKind: ["questions"],
        entities: [
          {
            path: ["1", "a"],
            question: { text: "Which value is correct?" },
            options: { A: { text: "1" }, B: { text: "2" } },
            issues: [],
          },
        ] as never,
      },
    ]);

    expect(plan.renames.size).toBe(0);
    expect(plan.ambiguous).toHaveLength(0);
    expect(plan.kept).toBe(0);
  });

  it("returns undecidable cases instead of guessing, and applies a model verdict", () => {
    const pages = [
      {
        fileId: "f",
        pageNo: 1,
        pageKind: ["questions"] as PageKindList,
        entities: [solutionEntry(["1", "a"]) as never],
      },
    ];

    const undecided = planAnswerKeyPathRenames(pages as never);
    expect(undecided.renames.size).toBe(0);
    expect(undecided.ambiguous.map((entry) => entry.key)).toEqual([
      '["1","a"]',
    ]);
    expect(undecided.ambiguous[0].letter).toBe("A");

    const adjudicated = planAnswerKeyPathRenames(pages as never, {
      verdicts: new Map([['["1","a"]', "answer-key" as const]]),
    });
    expect(adjudicated.renames.get('["1","a"]')).toEqual(["1"]);
    expect(adjudicated.adjudicated).toBe(1);

    const confirmed = planAnswerKeyPathRenames(pages as never, {
      verdicts: new Map([['["1","a"]', "sub-question" as const]]),
    });
    expect(confirmed.renames.size).toBe(0);
    expect(confirmed.kept).toBe(1);
  });

  it("ignores model decisions for keys it never sent", () => {
    const cases: AmbiguousAnswerKey[] = [
      {
        key: '["19","c"]',
        fileId: "f",
        pageNo: 1,
        path: ["19", "c"],
        letter: "C",
        pageKind: ["questions"],
        contentPreview: "working",
        neighbours: [],
        parentPrintsOptions: false,
        parentPrintsQuestion: false,
        reasons: ["no-numbering-stream"],
      },
    ];

    const parsed = parseAnswerKeyDecisions(
      JSON.stringify({
        decisions: [
          { key: '["99","a"]', verdict: "answer-key", reason: null },
          { key: '["19","c"]', verdict: "answer-key", reason: "mcq" },
          { key: '["19","c"]', verdict: "sub-question", reason: "duplicate" },
        ],
      }),
      cases,
    );
    expect(parsed?.size).toBe(1);
    expect(parsed?.get('["19","c"]')).toBe("answer-key");
    expect(parseAnswerKeyDecisions("not json", cases)).toBeNull();
    expect(parseAnswerKeyDecisions("", cases)).toBeNull();
  });

  it("binds 19.c end to end when the solutions page was mislabelled", () => {
    const q = "q-file";
    const s = "s-file";
    const result = mergeOcrResults(
      [
        page(q, ["questions"], [17, 18, 19, 20].map(questionEntity)),
        page(s, ["questions"], [
          solutionEntry(["17"]),
          solutionEntry(["18"]),
          // Working filed as question text â€” the shape that used to slip
          // through every guard.
          {
            path: ["19", "c"],
            question: { text: "Working for 19.c.", figures: [] },
            issues: [],
          },
          solutionEntry(["20"]),
        ]),
      ],
      undefined,
      [
        { fileId: q, fileName: QUESTION_NAME },
        { fileId: s, fileName: SOLUTION_NAME },
      ],
    );

    expect(result.questions).toHaveLength(4);
    const nineteen = result.questions.find(
      (question) => question.pathKey === '["19"]',
    )!;
    expect(nineteen.correctOption).toBe("C");
    expect(nineteen.solution).toContain("Working for 19.c");
  });
});


