import { describe, expect, it } from "vitest";

import { resolveEntities } from "../src/inngest/functions/v1/merge-entities/resolve-entities";
import { partialOCRJsonSchema } from "../src/inngest/functions/v1/ocr-page/partial-schemas";
import { parsePartialStructuredOCR } from "../src/inngest/functions/v1/ocr-page/utils";

const fileId = "q-file";

interface PageOpts {
  topCutoff?: boolean;
  firstLabelPath?: string[] | null;
  bottomLast?: string[] | null;
  cutAtBottom?: boolean;
  continuation?: unknown;
}

/** One OCR page in the super-schema shape the stitcher consumes. */
function page(
  pageNo: number,
  entities: unknown[],
  opts: PageOpts = {},
) {
  const boundary = {
    top: {
      cutoff: opts.topCutoff ?? false,
      firstLabelPath: opts.firstLabelPath ?? null,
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
    parsedData: {
      pageNo,
      isRelevant: true,
      boundary,
      entities: entities as never,
    },
  };
}

function question(
  path: string[],
  text: string,
  options?: Record<string, { text: string }>,
) {
  return {
    path,
    question: { text, figures: [] },
    options,
    issues: [],
  };
}

function run(pages: unknown[]) {
  return resolveEntities({
    files: [{ fileId, fileName: "Mock_Test_Questions.pdf" }],
    figures: [],
    pages: pages as never,
  });
}

describe("stitcher: top.continuation channel", () => {
  it("appends continuation question text to the item the previous page left open", () => {
    const result = run([
      page(
        1,
        [question(["5"], "The value of")],
        { bottomLast: ["5"], cutAtBottom: true },
      ),
      page(2, [question(["6"], "Next question.")], {
        topCutoff: true,
        continuation: { question: { text: "x is 5." }, issues: [] },
        bottomLast: ["6"],
      }),
    ]);

    expect(result.questions).toHaveLength(2);
    const five = result.questions.find((q) => q.label === "5");
    expect(five?.question).toContain("The value of");
    expect(five?.question).toContain("x is 5.");
  });

  it("keeps a continuation out of the entity list (no phantom question)", () => {
    const result = run([
      page(1, [question(["7"], "A stem")], {
        bottomLast: ["7"],
        cutAtBottom: true,
      }),
      page(2, [], {
        topCutoff: true,
        continuation: { solution: { text: "and the rest of the working." } },
      }),
    ]);

    expect(result.questions).toHaveLength(1);
    expect(result.questions[0].label).toBe("7");
    expect(result.questions[0].solution).toContain("and the rest of the working.");
  });
});

describe("stitcher: options split across a page break", () => {
  it("attaches the printed final option to its own slot", () => {
    const result = run([
      page(
        1,
        [
          question(["1"], "In the circuit shown, the current is:", {
            A: { text: "$1$" },
            B: { text: "$2$" },
            C: { text: "$3$" },
          }),
        ],
        { bottomLast: ["1"], cutAtBottom: true },
      ),
      page(2, [question(["2"], "Unrelated.")], {
        topCutoff: true,
        continuation: { options: { D: { text: "$4$" } }, issues: [] },
        bottomLast: ["2"],
      }),
    ]);

    const one = result.questions.find((q) => q.label === "1");
    expect(one?.options.map((o) => o.key)).toEqual(["A", "B", "C", "D"]);
    expect(one?.options.find((o) => o.key === "D")?.text).toBe("$4$");
    // The continuation did not become a question of its own.
    expect(result.questions).toHaveLength(2);
  });

  it("places an UNLABELLED continuation option in the next free slot", () => {
    // A page-split option with no readable marker is normalised to slot A by
    // position; the stitcher must not overwrite the existing option A.
    const result = run([
      page(
        1,
        [
          question(["1"], "Pick one:", {
            A: { text: "$1$" },
            B: { text: "$2$" },
            C: { text: "$3$" },
          }),
        ],
        { bottomLast: ["1"], cutAtBottom: true },
      ),
      page(2, [question(["2"], "Unrelated.")], {
        topCutoff: true,
        continuation: { options: { A: { text: "$4$" } }, issues: [] },
        bottomLast: ["2"],
      }),
    ]);

    const one = result.questions.find((q) => q.label === "1");
    expect(one?.options.map((o) => o.key)).toEqual(["A", "B", "C", "D"]);
    expect(one?.options.find((o) => o.key === "A")?.text).toBe("$1$");
    expect(one?.options.find((o) => o.key === "D")?.text).toBe("$4$");
  });
});

describe("stitcher: continuation cut mode (continues)", () => {
  it("appends an 'option-text' fragment to the option printed last, never a new slot", () => {
    const result = run([
      page(
        1,
        [
          question(["1"], "Pick one:", {
            A: { text: "$1$" },
            B: { text: "$2$" },
            C: { text: "$3$" },
            D: { text: "$4$ and" },
          }),
        ],
        { bottomLast: ["1"], cutAtBottom: true },
      ),
      page(2, [question(["2"], "Unrelated.")], {
        topCutoff: true,
        continuation: {
          continues: ["option-text"],
          options: { A: { text: "then the rest of it." } },
          issues: [],
        },
        bottomLast: ["2"],
      }),
    ]);

    const one = result.questions.find((q) => q.label === "1")!;
    // Four options, not five: the tail belongs to D.
    expect(one.options.map((o) => o.key)).toEqual(["A", "B", "C", "D"]);
    expect(one.options.find((o) => o.key === "D")?.text).toBe(
      "$4$ and then the rest of it.",
    );
    expect(one.options.find((o) => o.key === "A")?.text).toBe("$1$");
  });

  it("keeps option text that overflows four slots instead of dropping it", () => {
    const result = run([
      page(
        1,
        [
          question(["1"], "Pick one:", {
            A: { text: "$1$" },
            B: { text: "$2$" },
            C: { text: "$3$" },
            D: { text: "$4$" },
          }),
        ],
        { bottomLast: ["1"], cutAtBottom: true },
      ),
      page(2, [question(["2"], "Unrelated.")], {
        topCutoff: true,
        continuation: {
          continues: ["more-options"],
          options: { A: { text: "plus one more line" } },
          issues: [],
        },
        bottomLast: ["2"],
      }),
    ]);

    const one = result.questions.find((q) => q.label === "1")!;
    expect(one.options.find((o) => o.key === "D")?.text).toBe(
      "$4$ plus one more line",
    );
  });

  it("routes a stem fragment to the resolver when the previous page was not cut", () => {
    const result = run([
      // Page 1 ends with a COMPLETE question: nothing can continue from it.
      page(1, [question(["5"], "A complete stem.")], {
        bottomLast: ["5"],
        cutAtBottom: false,
      }),
      page(2, [], {
        topCutoff: true,
        continuation: {
          continues: ["question-text"],
          question: { text: "a sentence with no label of its own." },
        },
      }),
    ]);

    const five = result.questions.find((q) => q.label === "5")!;
    expect(five.question).toBe("A complete stem.");
    expect(result.unresolved).toHaveLength(1);
    expect(result.unresolved[0].reasons).toContain("continuation-without-cut");
  });

  it("binds but flags a solution fragment whose cut the previous page denied", () => {
    const result = run([
      page(1, [question(["6"], "Stem.")], {
        bottomLast: ["6"],
        cutAtBottom: false,
      }),
      page(2, [], {
        topCutoff: true,
        continuation: {
          continues: ["solution-text"],
          solution: { text: "the rest of the working." },
        },
      }),
    ]);

    const six = result.questions.find((q) => q.label === "6")!;
    expect(six.solution).toContain("the rest of the working.");
    expect(six.needsReview).toBe(true);
    expect(six.reviewReasons).toContain("continuation-without-cut:page 2");
  });

  it("does not flag a solution fragment when the previous page WAS cut", () => {
    const result = run([
      page(1, [question(["7"], "Stem.")], {
        bottomLast: ["7"],
        cutAtBottom: true,
      }),
      page(2, [], {
        topCutoff: true,
        continuation: {
          continues: ["solution-text"],
          solution: { text: "the rest of the working." },
        },
      }),
    ]);

    const seven = result.questions.find((q) => q.label === "7")!;
    expect(seven.solution).toContain("the rest of the working.");
    expect(seven.needsReview).toBeFalsy();
  });
});

describe("stage 1: continuation cut mode is part of the contract", () => {
  it("parses 'continues', normalizes aliases, and never puts it on an entity", () => {
    const parsed = parsePartialStructuredOCR(
      JSON.stringify({
        isRelevant: true,
        hasAnyFigure: false,
        pageKind: ["questions"],
        top: {
          firstLabelPath: null,
          continuation: {
            continues: ["option text"],
            passage: null,
            question: null,
            solution: null,
            answerKey: null,
            issues: [],
            options: [{ label: null, text: "tail of the last option" }],
          },
        },
        bottom: { lastLabelPath: ["9"], lastPieceCutOff: false },
        sections: null,
        entities: [
          { path: ["9"], question: { text: "q" }, continues: "more-options" },
        ],
      }),
    );

    expect(parsed.survivedValidation).toBe(true);
    expect(parsed.parsedStructuredData?.top.continuation?.continues).toEqual([
      "option-text",
    ]);
    // An entity starts content; it must never carry the cut mode.
    expect(parsed.parsedStructuredData?.entities[0]).not.toHaveProperty(
      "continues",
    );

    const continuation = (
      partialOCRJsonSchema.schema as {
        properties: {
          top: {
            properties: {
              continuation: {
                required: string[];
                properties: { continues: { items: { enum: string[] } } };
              };
            };
          };
        };
      }
    ).properties.top.properties.continuation;
    expect(continuation.required).toContain("continues");
    expect(continuation.properties.continues.items.enum).toEqual([
      "question-text",
      "solution-text",
      "option-text",
      "more-options",
      "answer-row",
      "passage",
    ]);
  });
});

describe("stage 1: continuation content is accepted as a fragment", () => {
  it("parses top.continuation options with printed labels", () => {
    const parsed = parsePartialStructuredOCR(
      JSON.stringify({
        isRelevant: true,
        hasAnyFigure: false,
        pageKind: ["questions"],
        top: {
          firstLabelPath: null,
          continuation: {
            passage: null,
            question: null,
            solution: null,
            answerKey: null,
            issues: [],
            options: [{ label: "(d)", text: "fourth" }],
          },
        },
        bottom: { lastLabelPath: ["9"], lastPieceCutOff: false },
        sections: null,
        entities: [],
      }),
    );

    expect(parsed.survivedValidation).toBe(true);
    expect(parsed.parsedStructuredData?.top.continuation?.options?.[0]?.text).toBe(
      "fourth",
    );
  });
});


