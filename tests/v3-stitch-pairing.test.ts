import { describe, expect, it } from "vitest";

import { resolveEntities } from "../src/inngest/functions/v3/merge-entities/resolve-entities";
import type { OcrPageResult } from "../src/inngest/functions/v3/ocr-page/types";
import { pairQuestionAndSolutionFiles } from "../src/inngest/functions/v3/stitch/pairing";

const BOUNDARY = {
  top: { cutoff: false, firstLabelPath: null },
  bottom: { lastLabelPath: null, lastPieceCutOff: false },
};

/**
 * One whole paper printed on a single page. Real files have several pages;
 * the stitching decisions exercised here are per printed path, so a single
 * page keeps the fixture honest and small.
 */
function page(fileId: string, entities: unknown[]): OcrPageResult {
  return {
    pageNo: 1,
    pageId: `${fileId}-p1`,
    fileId,
    rawText: "page",
    status: "completed",
    survivedValidation: true,
    isRelevant: true,
    boundary: { ...BOUNDARY },
    parsedData: {
      pageNo: 1,
      isRelevant: true,
      boundary: { ...BOUNDARY },
      entities: entities as never,
    },
  };
}

/** Question-paper entry: stem + four options, no solution. */
function questionEntity(n: number) {
  return {
    path: [String(n)],
    question: {
      text: `Question number ${n} about topic ${n * 7}.`,
      figures: [],
    },
    options: {
      A: { text: "first choice" },
      B: { text: "second choice" },
      C: { text: "third choice" },
      D: { text: "fourth choice" },
    },
    issues: [],
  };
}

/**
 * Solutions-paper entry: it RE-PRINTS the stem in its own wording (no shared
 * words with the question paper) and carries the worked solution. The old
 * text-similarity gate rejects this; path identity must accept it.
 */
function solutionEntity(n: number) {
  return {
    path: [String(n)],
    question: {
      text: `Worked below using the standard method for item ${n}.`,
      figures: [],
    },
    solution: {
      text: `Solution ${n}: apply the formula and simplify.`,
      figures: [],
    },
    issues: [],
  };
}

const QUESTION_9 =
  "PEA_Engineering_Weekly_Mock_Test_Questions_9th_of_Jestha_2083.pdf";
const QUESTION_16 =
  "PEA_Engineering_Weekly_Mock_Test_Questions_16th_of_Jestha_2083.pdf";
const SOLUTION_9 =
  "PEA_Engineering_Weekly_Mock_Test_Hints_&_Solution_9th_of_Jestha.pdf";
const SOLUTION_16 =
  "PEA_Engineering_Weekly_Mock_Test_Hints_&_Solution_16th_of_Jestha.pdf";

function ids(prefix: string) {
  return `${prefix}-file`;
}

function fourFileDocument(count = 100) {
  const q9 = ids("q9");
  const q16 = ids("q16");
  const s9 = ids("s9");
  const s16 = ids("s16");
  const numbers = Array.from({ length: count }, (_, i) => i + 1);

  return {
    q9,
    q16,
    s9,
    s16,
    files: [
      { fileId: s9, fileName: SOLUTION_9 },
      { fileId: q9, fileName: QUESTION_9 },
      { fileId: s16, fileName: SOLUTION_16 },
      { fileId: q16, fileName: QUESTION_16 },
    ],
    pages: [
      page(s9, numbers.map(solutionEntity)),
      page(q9, numbers.map(questionEntity)),
      page(s16, numbers.map(solutionEntity)),
      page(q16, numbers.map(questionEntity)),
    ],
  };
}

describe("stitch pairing: question paper <-> solutions paper", () => {
  it("pairs each solutions paper with its own question paper, not the twin", () => {
    const doc = fourFileDocument(100);
    const result = pairQuestionAndSolutionFiles(
      doc.files,
      doc.pages.flatMap((p) =>
        (
          p.parsedData!.entities as Array<{
            path: string[];
            options?: unknown;
            question?: unknown;
            solution?: unknown;
          }>
        ).map((entity) => ({
          fileId: p.fileId,
          pathKey: JSON.stringify(entity.path),
          hasOptions: Boolean(entity.options),
          hasQuestionText: Boolean(entity.question),
          hasSolutionText: Boolean(entity.solution),
        })),
      ),
    );

    expect(result.bySolutionFile.get(doc.s9)).toBe(doc.q9);
    expect(result.bySolutionFile.get(doc.s16)).toBe(doc.q16);
    expect(result.byQuestionFile.get(doc.q9)).toBe(doc.s9);
    expect(result.pairings).toHaveLength(2);
  });

  it("folds every solution onto its question by printed path, with no duplicates", () => {
    const doc = fourFileDocument(100);
    const result = resolveEntities({ pages: doc.pages, files: doc.files });

    // 2 question papers x 100 printed paths -- solutions must not add rows.
    expect(result.questions).toHaveLength(200);

    const fromNine = result.questions.filter((q) => q.fileId === doc.q9);
    expect(fromNine).toHaveLength(100);
    const fortyTwo = fromNine.find((q) => q.label === "42");
    expect(fortyTwo).toBeDefined();
    expect(fortyTwo!.solution).toContain("Solution 42");
    expect(fortyTwo!.options).toHaveLength(4);

    // Every produced question is unique by (file, pathKey).
    const keys = result.questions.map((q) => `${q.fileId}::${q.pathKey}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("does not send a deterministic path fold to review", () => {
    const doc = fourFileDocument(10);
    const result = resolveEntities({ pages: doc.pages, files: doc.files });

    // Attaching the solutions entry printed under ["94"] to the question
    // printed under ["94"] is decidable, so it is not an ambiguity. Only
    // guesses may flag a question for review.
    expect(result.questions).toHaveLength(20);
    expect(
      result.questions.flatMap((question) => question.reviewReasons ?? []),
    ).not.toContain("paired-file-path");
    expect(result.questions.filter((q) => q.needsReview)).toHaveLength(0);
    expect(result.questions.every((q) => Boolean(q.solution))).toBe(true);
  });

  it("attaches a bare answer key printed in the paired solutions paper", () => {
    const q9 = "q9-file";
    const q16 = "q16-file";
    const s9 = "s9-file";
    const s16 = "s16-file";
    const keyRow = (n: number, key: string) => ({
      path: [String(n)],
      answerKey: key,
      issues: [],
    });

    const result = resolveEntities({
      files: [
        { fileId: s9, fileName: SOLUTION_9 },
        { fileId: q9, fileName: QUESTION_9 },
        { fileId: s16, fileName: SOLUTION_16 },
        { fileId: q16, fileName: QUESTION_16 },
      ],
      pages: [
        page(
          s9,
          [1, 2, 3].map((n) => keyRow(n, "A")),
        ),
        page(q9, [1, 2, 3].map(questionEntity)),
        page(
          s16,
          [1, 2, 3].map((n) => keyRow(n, "C")),
        ),
        page(q16, [1, 2, 3].map(questionEntity)),
      ],
    });

    // Both papers print paths ["1"]..["3"]. The key belongs to the paper its
    // solutions file is paired with — never to the other paper's question.
    expect(result.questions).toHaveLength(6);
    expect(
      result.questions
        .filter((question) => question.fileId === q9)
        .map((question) => question.correctOption),
    ).toEqual(["A", "A", "A"]);
    expect(
      result.questions
        .filter((question) => question.fileId === q16)
        .map((question) => question.correctOption),
    ).toEqual(["C", "C", "C"]);
    expect(
      result.warnings.filter((warning) =>
        warning.includes("matched no question"),
      ),
    ).toHaveLength(0);
    // A key-only solutions paper prints no working: the answered
    // multiple-choice question still reports missing solution since the
    // solution text itself is absent.
    expect(
      result.questions.every((question) => Boolean(question.solution)),
    ).toBe(false);
    expect(result.questions.every((question) => question.isReady)).toBe(false);
    expect(
      result.questions.flatMap((question) => question.failureReasons ?? []),
    ).toContain("missing solution");
  });

  it("drops a solution whose path is missing from the question paper", () => {
    const q = ids("q");
    const s = ids("s");
    const result = resolveEntities({
      files: [
        { fileId: q, fileName: QUESTION_9 },
        { fileId: s, fileName: SOLUTION_9 },
      ],
      pages: [
        page(q, [1, 2, 3].map(questionEntity)),
        page(s, [...[1, 2, 3].map(solutionEntity), solutionEntity(999)]),
      ],
    });

    // Never a question: the solutions paper annotates the paper, it does not
    // add to it. The mismatch is reported, not materialized.
    expect(result.questions).toHaveLength(3);
    expect(result.questions.some((question) => question.label === "999")).toBe(
      false,
    );
    expect(
      result.warnings.some((warning) => warning.includes("has no question")),
    ).toBe(true);
  });

  it("attaches a solutions page that spans two question files by unique path", () => {
    const qa = "qa-file";
    const qb = "qb-file";
    const sa = "sa-file";
    const sb = "sb-file";
    const s = "s-file";
    // One question paper uploaded as two files (1-6, 7-12), its working split
    // across three pages: 1-2, 3-10 and 11-12. The middle solutions page
    // covers the tail of qa and the head of qb, loses both one-to-one contests
    // and is paired with NEITHER. Several of its paths land in EACH file, so
    // its entries bind by printed path on both sides.
    const result = resolveEntities({
      files: [
        { fileId: qa, fileName: QUESTION_9 },
        { fileId: qb, fileName: QUESTION_9 },
        { fileId: sa, fileName: SOLUTION_9 },
        { fileId: sb, fileName: SOLUTION_9 },
        { fileId: s, fileName: SOLUTION_9 },
      ],
      pages: [
        page(qa, [1, 2, 3, 4, 5, 6].map(questionEntity)),
        page(qb, [7, 8, 9, 10, 11, 12].map(questionEntity)),
        page(sa, [1, 2].map(solutionEntity)),
        page(sb, [11, 12].map(solutionEntity)),
        page(s, [3, 4, 5, 6, 7, 8, 9, 10].map(solutionEntity)),
      ],
    });

    expect(result.questions).toHaveLength(12);
    const byLabel = (label: string) =>
      result.questions.find((question) => question.label === label)!;
    for (const label of [
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
      "10",
      "11",
      "12",
    ]) {
      expect(byLabel(label).solution).toContain(`Solution ${label}`);
    }
    // The boundary is respected: a question keeps the file it was printed in.
    expect(byLabel("3").fileId).toBe(qa);
    expect(byLabel("9").fileId).toBe(qb);
  });

  it("does not cross files on the evidence of a single shared label", () => {
    const qa = "qa-file";
    const qb = "qb-file";
    const sa = "sa-file";
    const sb = "sb-file";
    const s = "s-file";
    // qb prints ["3"] uniquely and its OWN working (sb) covers 5-6, so the
    // orphan page carrying only ["3"] cannot win qb's one-to-one pairing. One
    // shared label could belong to an unrelated paper that numbers its
    // questions the same way: nothing may attach.
    const result = resolveEntities({
      files: [
        { fileId: qa, fileName: QUESTION_9 },
        { fileId: qb, fileName: QUESTION_9 },
        { fileId: sa, fileName: SOLUTION_9 },
        { fileId: sb, fileName: SOLUTION_9 },
        { fileId: s, fileName: "scan.pdf" },
      ],
      pages: [
        page(qa, [1, 2].map(questionEntity)),
        page(qb, [3, 4, 5, 6].map(questionEntity)),
        page(sa, [1, 2].map(solutionEntity)),
        page(sb, [5, 6].map(solutionEntity)),
        // Bare working: a solutions page re-prints no stem here, so the entry
        // cannot become a question of its own file either.
        page(s, [
          { path: ["3"], solution: { text: "Solution 3", figures: [] }, issues: [] },
        ]),
      ],
    });

    expect(result.questions).toHaveLength(6);
    const three = result.questions.find(
      (question) => question.fileId === qb && question.label === "3",
    )!;
    expect(three.solution ?? null).toBeNull();
    expect(result.unresolved.length).toBeGreaterThan(0);
  });

  it("refuses a cross-file attachment when two papers print the same path", () => {
    const qa = "qa-file";
    const qb = "qb-file";
    const qc = "qc-file";
    const s = "s-file";
    // The solutions page also prints ["9"], but two OTHER papers print ["9"]:
    // the owner is ambiguous, so the entry is dropped rather than guessed.
    const result = resolveEntities({
      files: [
        { fileId: qa, fileName: QUESTION_9 },
        { fileId: qb, fileName: QUESTION_9 },
        { fileId: qc, fileName: QUESTION_9 },
        { fileId: s, fileName: SOLUTION_9 },
      ],
      pages: [
        page(qa, [1, 2].map(questionEntity)),
        page(qb, [9].map(questionEntity)),
        page(qc, [9].map(questionEntity)),
        page(s, [
          solutionEntity(1),
          solutionEntity(2),
          solutionEntity(9),
        ]),
      ],
    });

    expect(result.questions).toHaveLength(4);
    for (const label of ["9"]) {
      expect(
        result.questions
          .filter((question) => question.label === label)
          .every((question) => question.solution == null),
      ).toBe(true);
    }
    expect(
      result.warnings.some((warning) => warning.includes("has no question")),
    ).toBe(true);
  });

  it("does nothing when the document has no solutions paper", () => {
    const q = ids("q");
    const result = resolveEntities({
      files: [{ fileId: q, fileName: QUESTION_9 }],
      pages: [page(q, [1, 2].map(questionEntity))],
    });

    expect(result.questions).toHaveLength(2);
    expect(result.warnings.some((w) => w.includes("no question paper"))).toBe(
      false,
    );
  });
  it("reads 21(a) as question 21 plus answer key A", () => {
    const q = ids("q");
    const s = ids("s");
    const result = resolveEntities({
      files: [
        { fileId: q, fileName: QUESTION_9 },
        { fileId: s, fileName: SOLUTION_9 },
      ],
      pages: [
        page(q, [20, 21, 22].map(questionEntity)),
        page(s, [
          {
            path: ["21", "a"],
            question: { text: "worked", figures: [] },
            solution: { text: "Sol 21", figures: [] },
            issues: [],
          },
        ]),
      ],
    });

    expect(result.questions).toHaveLength(3);
    const twentyOne = result.questions.find(
      (question) => question.label === "21",
    );
    expect(twentyOne!.correctOption).toBe("A");
    expect(twentyOne!.solution).toContain("Sol 21");
  });

  it("never emits questions from a paired solutions paper", () => {
    const q = ids("q");
    const s = ids("s");
    const result = resolveEntities({
      files: [
        { fileId: q, fileName: QUESTION_9 },
        { fileId: s, fileName: SOLUTION_9 },
      ],
      pages: [
        page(q, [1, 2, 3].map(questionEntity)),
        // The solutions paper covers 100 questions, but only 3 are printed.
        page(s, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(solutionEntity)),
      ],
    });

    expect(result.questions).toHaveLength(3);
    expect(result.questions.every((question) => question.fileId === q)).toBe(
      true,
    );
    expect(
      result.warnings.filter((warning) => warning.includes("has no question")),
    ).toHaveLength(7);
  });
});
