import { describe, expect, it } from "vitest";

import { resolveEntities } from "../src/inngest/functions/v1/merge-entities/resolve-entities";
import { parsePartialStructuredOCR } from "../src/inngest/functions/v1/ocr-page/utils";
import {
  canonicalizeOptions,
  cleanOptionLabel,
  normalizeAnswerKey,
} from "../src/inngest/functions/v1/ocr-page/partial-schemas";
import { superPageSchema } from "../src/inngest/functions/v1/ocr-page/super-schema";

/** A complete stage-1 page payload with the given overrides. */
function rawPage(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    pageMeta: { layout: "single-column", columnCount: 1, readingOrder: [] },
    isRelevant: true,
    pageKind: null,
    hasAnyFigure: false,
    top: { firstLabelPath: null, continuation: null },
    bottom: { lastLabelPath: null, lastPieceCutOff: false },
    sections: null,
    entities: [],
    ...overrides,
  });
}

function parseEntity(entity: Record<string, unknown>) {
  const parsed = parsePartialStructuredOCR(
    rawPage({ entities: [{ path: ["5"], ...entity }] }),
  );
  expect(parsed.survivedValidation).toBe(true);
  return parsed.parsedStructuredData!.entities[0];
}

describe("stage-1 options: labels, bullets and incomplete options", () => {
  it("drops bullet markers and keeps the printed order", () => {
    const entity = parseEntity({
      question: { text: "Pick one." },
      options: [
        { label: "•", text: "one" },
        { label: "•", text: "two" },
        { label: null, text: "three" },
        { label: null, text: "four" },
      ],
    });

    expect(entity.options).toEqual([
      { label: null, text: "one" },
      { label: null, text: "two" },
      { label: null, text: "three" },
      { label: null, text: "four" },
    ]);
  });

  it("keeps a lone numbered option as printed, without renumbering it", () => {
    const entity = parseEntity({
      question: { text: "Pick one." },
      options: [{ label: "(3)", text: "third" }],
    });

    expect(entity.options).toEqual([{ label: "3", text: "third" }]);
  });

  it("keeps a marker-only (diagram) option without inventing text", () => {
    const entity = parseEntity({
      question: { text: "Pick one." },
      options: [{ label: "b.", text: null }],
    });

    expect(entity.options).toEqual([{ label: "B" }]);
  });

  it("keeps a fifth printed option in the list", () => {
    const entity = parseEntity({
      question: { text: "Pick one." },
      options: ["one", "two", "three", "four", "five"].map((text) => ({
        label: null,
        text,
      })),
    });

    expect(entity.options?.map((option) => option.text)).toEqual([
      "one",
      "two",
      "three",
      "four",
      "five",
    ]);
  });

  it("drops an options value that is not an array", () => {
    const entity = parseEntity({
      question: { text: "Pick one." },
      options: { B: { text: "text b" } },
    });

    // One option shape exists: the printed-order array.
    expect(entity.options).toBeUndefined();
  });

  it("marks an option correct only when the page does", () => {
    const entity = parseEntity({
      question: { text: "Pick one." },
      options: [
        { label: "a.", text: "one" },
        { label: "b.", text: "two", isCorrect: true },
      ],
    });

    expect(entity.options?.map((option) => option.isCorrect ?? false)).toEqual([
      false,
      true,
    ]);
  });

  it("keeps the stated correct reason as one fixed code", () => {
    const entity = parseEntity({
      question: { text: "Pick one." },
      options: [
        { label: "a.", text: "one", isCorrect: true, correctReason: "Answer Key" },
        { label: "b.", text: "two", correctReason: "filled circle" },
        { label: "c.", text: "three", correctReason: "made up wording" },
      ],
    });

    expect(
      entity.options?.map((option) => option.correctReason ?? null),
    ).toEqual(["printed-answer-key", "printed-filled-circle", null]);
  });

  it("keeps the correct reason through the super schema", () => {
    const page = superPageSchema.parse({
      isRelevant: true,
      boundary: {
        top: { cutoff: false, firstLabelPath: null },
        bottom: { lastLabelPath: null, lastPieceCutOff: false },
      },
      entities: [
        {
          path: ["5"],
          options: [
            {
              label: "A",
              text: "one",
              isCorrect: true,
              correctReason: "Ticked",
            },
          ],
        },
      ],
    });

    expect(page.entities[0].options?.[0].correctReason).toBe("printed-tick");
  });
});
describe("stage-1 issues: one code per text part", () => {
  it("keeps the new text codes, maps aliases and drops unknown codes", () => {
    const entity = parseEntity({
      question: { text: "Find x." },
      issues: ["missing question text", "incomplete_option_text", "bogus_code"],
    });

    expect(entity.issues).toEqual([
      "missing_question_text",
      "incomplete_option_text",
    ]);
  });

  it("drops an unknown issue code instead of failing the page", () => {
    const entity = parseEntity({
      question: { text: "Find x." },
      issues: ["incomplete_text", "missing_figure"],
    });

    // `incomplete_text` no longer exists; the page still parses.
    expect(entity.issues).toEqual(["missing_figure"]);
  });
});

describe("stage-1 continuation: one break can carry several elements", () => {
  function continuation(fragment: Record<string, unknown>) {
    const parsed = parsePartialStructuredOCR(
      rawPage({
        top: {
          firstLabelPath: null,
          continuation: {
            continues: null,
            passage: null,
            question: null,
            solution: null,
            options: null,
            answerKey: null,
            issues: [],
            ...fragment,
          },
        },
      }),
    );
    expect(parsed.survivedValidation).toBe(true);
    return parsed.parsedStructuredData!.top.continuation;
  }

  it("reads a single kind as a one-entry array", () => {
    const fragment = continuation({
      continues: ["option-text"],
      options: [{ label: null, text: "tail of one option." }],
    });

    expect(fragment?.continues).toEqual(["option-text"]);
  });

  it("keeps an ordered list of kinds and drops duplicates", () => {
    const fragment = continuation({
      continues: ["more-options", "solution-text", "more-options"],
      options: [
        { label: "(c)", text: "3" },
        { label: "(d)", text: "4" },
      ],
      solution: { text: "the working." },
    });

    expect(fragment?.continues).toEqual(["more-options", "solution-text"]);
  });

  it("re-reads option-text as more-options but keeps the other kinds", () => {
    const fragment = continuation({
      continues: ["option-text", "solution-text"],
      options: [
        { label: null, text: "first whole option" },
        { label: null, text: "second whole option" },
      ],
      solution: { text: "the working." },
    });

    expect(fragment?.continues).toEqual(["more-options", "solution-text"]);
  });
});

describe("stitcher: one band delivers options and working together", () => {
  const fileId = "q-file";

  function page(pageNo: number, entities: unknown[], opts: Record<string, unknown> = {}) {
    const boundary = {
      top: {
        cutoff: opts.topCutoff ?? false,
        firstLabelPath: null,
        continuation: opts.continuation,
      },
      bottom: {
        lastLabelPath: opts.bottomLast ?? null,
        lastPieceCutOff: opts.cutAtBottom ?? false,
      },
    };
    return {
      pageNo,
      pageId: `${fileId}-p${pageNo}`,
      fileId,
      rawText: "page",
      status: "completed" as const,
      survivedValidation: true,
      isRelevant: true,
      boundary,
      parsedData: { pageNo, isRelevant: true, boundary, entities: entities as never },
    };
  }

  it("places further options and appends the solution from the same fragment", () => {
    const result = resolveEntities({
      files: [{ fileId, fileName: "Mock_Test_Questions.pdf" }],
      figures: [],
      pages: [
        page(
          1,
          [
            {
              path: ["5"],
              question: { text: "Pick one.", figures: [] },
              options: { A: { text: "one" }, B: { text: "two" } },
              issues: [],
            },
          ],
          { bottomLast: ["5"], cutAtBottom: true },
        ),
        page(2, [], {
          topCutoff: true,
          continuation: {
            continues: ["more-options", "solution-text"],
            options: { C: { text: "three" }, D: { text: "four" } },
            solution: { text: "the working." },
            issues: [],
          },
          bottomLast: null,
        }),
      ] as never,
    });

    const five = result.questions.find((question) => question.label === "5");
    expect(five?.options.map((option) => option.text)).toEqual([
      "one",
      "two",
      "three",
      "four",
    ]);
    expect(five?.solution).toContain("the working.");
  });
});

describe("option labels, answer keys and persisted letters", () => {
  it("cleans decorations around a printed label", () => {
    const entity = parseEntity({
      question: { text: "Pick one." },
      options: [
        { label: "(b).", text: "second" },
        { label: "Option (c)", text: "third" },
        { label: "3)", text: "fourth" },
      ],
    });

    expect(entity.options?.map((option) => option.label)).toEqual([
      "B",
      "C",
      "3",
    ]);
  });

  it("drops a label that is only a symbol and keeps the option", () => {
    expect(cleanOptionLabel("•")).toBeNull();
    expect(cleanOptionLabel(" (a) ")).toBe("A");
    expect(cleanOptionLabel("d.")).toBe("D");
    expect(cleanOptionLabel(null)).toBeNull();
  });

  it("matches an answer key case- and decoration-insensitively", () => {
    expect(normalizeAnswerKey("(b).")).toBe("B");
    expect(normalizeAnswerKey("option c")).toBe("C");
    expect(normalizeAnswerKey("Ans: d")).toBe("D");
    expect(normalizeAnswerKey("2")).toBe("B");
    expect(normalizeAnswerKey("n/a")).toBeUndefined();
  });

  it("renumbers options to contiguous A-D and remaps the answer", () => {
    const result = canonicalizeOptions(
      [
        { key: "A", text: "one", diagram: "one.png" },
        { key: "C", text: "three", diagram: null },
      ],
      "c",
    );

    expect(result.options.map((option) => option.key)).toEqual(["A", "B"]);
    expect(result.options[0]?.diagram).toBe("one.png");
    expect(result.correctOption).toBe("B");
    expect(result.keyMap).toEqual({ A: "A", C: "B" });
  });

  it("does not renumber when the printed key names no option", () => {
    const result = canonicalizeOptions(
      [
        { key: "A", text: "one", diagram: null },
        { key: "C", text: "three", diagram: null },
      ],
      "d",
    );

    expect(result.options.map((option) => option.key)).toEqual(["A", "C"]);
    expect(result.correctOption).toBe("D");
    expect(result.unplacedKey).toBe("D");
    expect(result.keyMap).toEqual({});
  });
});

describe("stitcher: a printed answer key overrides a marked option", () => {
  const fileId = "q-file";

  function page(
    pageNo: number,
    entities: unknown[],
    opts: Record<string, unknown> = {},
  ) {
    const boundary = {
      top: { firstLabelPath: null, continuation: null },
      bottom: {
        lastLabelPath: opts.bottomLast ?? null,
        lastPieceCutOff: false,
      },
    };
    return {
      pageNo,
      pageId: `${fileId}-p${pageNo}`,
      fileId,
      rawText: "page",
      status: "completed" as const,
      survivedValidation: true,
      isRelevant: true,
      boundary,
      parsedData: {
        pageNo,
        isRelevant: true,
        boundary,
        entities: entities as never,
      },
    };
  }

  function markedPage() {
    return page(
      1,
      [
        {
          path: ["7"],
          question: { text: "Pick one.", figures: [] },
          options: [
            { label: "a", text: "one" },
            { label: "b", text: "two", isCorrect: true },
          ],
          issues: [],
        },
      ],
      { bottomLast: ["7"] },
    );
  }

  it("keeps a marked option when no key is printed", () => {
    const result = resolveEntities({
      files: [{ fileId, fileName: "Mock_Test_Questions.pdf" }],
      figures: [],
      pages: [markedPage()] as never,
    });

    const seven = result.questions.find((question) => question.label === "7")!;
    expect(seven.correctOption).toBe("B");
    expect(seven.correctOptionSource).toBe("marked");
  });

  it("flags a printed key that names no surviving option", () => {
    const result = resolveEntities({
      files: [{ fileId, fileName: "Mock_Test_Questions.pdf" }],
      figures: [],
      pages: [
        page(
          1,
          [
            {
              path: ["9"],
              question: { text: "Pick one.", figures: [] },
              options: [
                { label: "a", text: "one" },
                { label: "c", text: "three" },
              ],
              answerKey: "D",
              issues: [],
            },
          ],
          { bottomLast: ["9"] },
        ),
      ] as never,
    });

    const nine = result.questions.find((question) => question.label === "9")!;
    expect(nine.options.map((option) => option.key)).toEqual(["A", "C"]);
    expect(nine.correctOption).toBe("D");
    expect(nine.needsReview).toBe(true);
    expect(nine.reviewReasons?.join(" ")).toContain(
      "answer-key-not-among-options",
    );
  });

  it("lets a printed key on a later page win over the mark", () => {
    const result = resolveEntities({
      files: [{ fileId, fileName: "Mock_Test_Questions.pdf" }],
      figures: [],
      pages: [markedPage(), page(2, [{ path: ["7"], answerKey: "A" }])] as never,
    });

    const seven = result.questions.find((question) => question.label === "7")!;
    expect(seven.correctOption).toBe("A");
    expect(seven.correctOptionSource).toBe("printed");
    expect(seven.needsReview).toBe(true);
    expect(seven.reviewReasons?.join(" ")).toContain(
      "answer-key-option-conflict",
    );
  });
});

describe("a printed label is never a continuation", () => {
  function page(pageNo: number, entities: unknown[], opts: Record<string, unknown> = {}) {
    const boundary = {
      top: {
        cutoff: opts.topCutoff ?? false,
        firstLabelPath: null,
        continuation: opts.continuation ?? null,
      },
      bottom: {
        lastLabelPath: opts.bottomLast ?? null,
        lastPieceCutOff: opts.cutAtBottom ?? false,
      },
    };
    return {
      pageNo,
      pageId: `q-file-p${pageNo}`,
      fileId: "q-file",
      rawText: "page",
      status: "completed" as const,
      survivedValidation: true,
      isRelevant: true,
      boundary,
      parsedData: { pageNo, isRelevant: true, boundary, entities: entities as never },
    };
  }

  it("promotes a lone (ii) at the page top to an entity with that path", () => {
    const parsed = parsePartialStructuredOCR(
      rawPage({
        top: {
          firstLabelPath: null,
          continuation: {
            continues: ["question-text"],
            passage: null,
            question: { text: "(ii) The past tense of go is went." },
            solution: null,
            options: null,
            answerKey: null,
            issues: [],
          },
        },
        entities: [
          {
            path: ["12"],
            question: { text: "Choose the correct form." },
          },
        ],
      }),
    );

    expect(parsed.survivedValidation).toBe(true);
    const data = parsed.parsedStructuredData!;
    expect(data.top.continuation).toBeNull();
    expect(data.entities.map((entity) => entity.path)).toEqual([
      ["ii"],
      ["12"],
    ]);
    expect(data.entities[0].question?.text).toBe(
      "The past tense of go is went.",
    );
  });

  it("promotes a pathless entity that starts with a braced sub-part label", () => {
    const parsed = parsePartialStructuredOCR(
      rawPage({
        entities: [
          { path: null, question: { text: "{iii} The past tense of eat." } },
        ],
      }),
    );

    expect(parsed.survivedValidation).toBe(true);
    const data = parsed.parsedStructuredData!;
    expect(data.entities.map((entity) => entity.path)).toEqual([["iii"]]);
    expect(data.entities[0].question?.text).toBe(
      "The past tense of eat.",
    );
  });

  it("keeps a genuine unlabelled continuation as a continuation", () => {
    const parsed = parsePartialStructuredOCR(
      rawPage({
        top: {
          firstLabelPath: null,
          continuation: {
            continues: ["question-text"],
            passage: null,
            question: { text: "...continued mid-sentence here." },
            solution: null,
            options: null,
            answerKey: null,
            issues: [],
          },
        },
        entities: [],
      }),
    );

    expect(parsed.survivedValidation).toBe(true);
    expect(parsed.parsedStructuredData!.top.continuation?.question?.text).toBe(
      "...continued mid-sentence here.",
    );
    expect(parsed.parsedStructuredData!.entities).toEqual([]);
  });

  it("does not bind a labelled stem to the open item in the stitcher", () => {
    const result = resolveEntities({
      files: [{ fileId: "q-file", fileName: "Mock_Test_Questions.pdf" }],
      figures: [],
      pages: [
        page(
          1,
          [
            {
              path: ["12"],
              question: { text: "Choose the correct form.", figures: [] },
              options: { A: { text: "went" }, B: { text: "gone" } },
              issues: [],
            },
          ],
          { bottomLast: ["12"], cutAtBottom: true },
        ),
        page(2, [], {
          topCutoff: true,
          continuation: {
            continues: ["question-text"],
            question: { text: "(i) The past tense of go." },
            options: { A: { text: "went" }, B: { text: "gone" } },
            issues: [],
          },
          bottomLast: null,
        }),
      ] as never,
    });

    const twelve = result.questions.find((question) => question.label === "12")!;
    expect(twelve.question).toBe("Choose the correct form.");
    expect(
      result.unresolved.some((entry) =>
        entry.reasons.includes("labelled-content-in-continuation"),
      ),
    ).toBe(true);
  });
});

describe("page-top cut is derived from the continuation", () => {
  it("derives cutoff from the continuation and rejects a supplied one", () => {
    const parsed = parsePartialStructuredOCR(
      rawPage({
        top: {
          firstLabelPath: null,
          continuation: {
            continues: ["solution-text"],
            passage: null,
            question: null,
            solution: { text: "Substituting gives 2 A." },
            options: null,
            answerKey: null,
            issues: [],
          },
        },
      }),
    );

    expect(parsed.survivedValidation).toBe(true);
    expect(parsed.parsedStructuredData!.top.cutoff).toBe(true);

    const rejected = parsePartialStructuredOCR(
      rawPage({ top: { cutoff: false, firstLabelPath: null } }),
    );
    expect(rejected.survivedValidation).toBe(false);
    expect(rejected.validationErrors?.join(" ")).toContain("cutoff");
  });
});


