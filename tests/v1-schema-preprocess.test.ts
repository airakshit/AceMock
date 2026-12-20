import { describe, expect, it } from "vitest";
import {
  pageSchema,
  partialOCRJsonSchema,
  stage2RootSchema,
} from "../src/inngest/functions/v1/ocr-page/partial-schemas";
import { parsePartialStructuredOCR } from "../src/inngest/functions/v1/ocr-page/utils";

/**
 * All the defensive preprocessing v2 applied at the Zod layer, now ported to
 * the V1 path-based schema.
 */
describe("V1 schema preprocessing (ported from v2)", () => {
  const basePage = {
    isRelevant: true,
    hasAnyFigure: false,
    top: { firstLabelPath: null },
    bottom: { lastLabelPath: null, lastPieceCutOff: false },
  };

  it("cleans printed option labels: (a) -> A, text order kept", () => {
    const parsed = pageSchema.parse({
      ...basePage,
      entities: [
        {
          path: ["2"],
          question: {
            text: "Pick one.",
            needsFigure: false,
            isStandalone: true,
          },
          options: [
            { label: "(a)", text: "one" },
            { label: "2", text: "two" },
          ],
        },
      ],
    });

    const options = parsed.entities[0].options!;
    expect(options.map((option) => option.text)).toEqual(["one", "two"]);
    expect(options[0]?.label).toBe("A");
  });

  it("cleans answerKey decorations and uppercases", () => {
    const parsed = pageSchema.parse({
      ...basePage,
      entities: [
        {
          path: ["3"],
          answerKey: "(b).",
          // NOTE: production routes responses through nullsToUndefined before
          // pageSchema, so an explicit null answerValue never reaches the
          // Zod layer; fixtures model the post-normalization payload.
          solution: { text: null, needsFigure: false, isStandalone: false },
        },
      ],
    });
    expect(parsed.entities[0].answerKey).toBe("B");
  });

  it("maps the schema-permitted STRING \"null\" to absent instead of failing the page (subject)", () => {
    const parsed = pageSchema.parse({
      ...basePage,
      entities: [
        {
          path: ["4"],
          question: {
            text: "q",
            needsFigure: false,
            marks: "null",
            subject: "null",
            isStandalone: true,
          },
          answerKey: null,
        },
      ],
    });
    const question = parsed.entities[0].question!;
    expect(question.subject).toBeUndefined();
    expect(question.marks).toBeUndefined();
  });

  it("maps the schema-permitted STRING \"null\" to absent instead of failing the page (answerKey)", () => {
    const parsed = pageSchema.parse({
      ...basePage,
      entities: [
        {
          path: ["5"],
          solution: { text: "s", needsFigure: false, isStandalone: true, answerValue: "null" },
          answerKey: "null",
        },
      ],
    });
    expect(parsed.entities[0].answerKey).toBeUndefined();
    expect(parsed.entities[0].solution!.answerValue).toBeUndefined();
  });

  it("keeps a genuine 0 marks/eachMarks while mapping \"null\"/empty to absent", () => {
    const parsed = pageSchema.parse({
      ...basePage,
      sections: [
        {
          label: "Section A",
          startPath: "4",
          endPath: "20",
          eachMarks: 0,
        },
      ],
      entities: [
        {
          path: ["6"],
          question: { text: "q", needsFigure: false, marks: 0, isStandalone: true },
        },
      ],
    });
    expect(parsed.sections![0].eachMarks).toBe(0);
    expect(parsed.sections![0].startPath).toEqual(["4"]);
    expect(parsed.sections![0].endPath).toEqual(["20"]);
    expect(parsed.entities[0].question!.marks).toBe(0);
  });

  it("subject is the exact \"maths\" enum value â€” no alias folding, no case tolerance", () => {
    const parsed = pageSchema.parse({
      ...basePage,
      entities: [
        {
          path: ["4"],
          question: {
            text: "q",
            needsFigure: false,
            subject: "maths",
            isStandalone: false,
          },
        },
      ],
    });
    expect(parsed.entities[0].question?.subject).toBe("maths");

    // Deliberately NOT normalized: any other spelling makes the page fail so
    // the prompt contract ("always emit maths") stays honest.
    expect(() =>
      pageSchema.parse({
        ...basePage,
        entities: [
          {
            path: ["4"],
            question: {
              text: "q",
              needsFigure: false,
              subject: "Maths",
              isStandalone: false,
            },
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      pageSchema.parse({
        ...basePage,
        entities: [
          {
            path: ["4"],
            question: {
              text: "q",
              needsFigure: false,
              subject: "math",
              isStandalone: false,
            },
          },
        ],
      }),
    ).toThrow();
  });

  it("coerces booleans from strings and numbers", () => {
    const parsed = pageSchema.parse({
      ...basePage,
      isRelevant: "true",
      entities: [
        {
          path: ["5"],
          question: { text: "q", needsFigure: "false", isStandalone: "true" },
        },
      ],
    });
    expect(parsed.isRelevant).toBe(true);
    // Legacy figure flags are stripped â€” stage 1 no longer judges figures.
    expect(parsed.entities[0].question).not.toHaveProperty("needsFigure");
  });

  it("requires hasAnyFigure as a non-null boolean on stage-1 output and JSON schema", () => {
    const withTrue = pageSchema.parse({ ...basePage, hasAnyFigure: true });
    expect(withTrue.hasAnyFigure).toBe(true);

    const withFalse = pageSchema.parse({ ...basePage, hasAnyFigure: false });
    expect(withFalse.hasAnyFigure).toBe(false);

    expect(() =>
      pageSchema.parse({ ...basePage, hasAnyFigure: null }),
    ).toThrow();
    expect(() =>
      pageSchema.parse({ ...basePage, hasAnyFigure: undefined }),
    ).toThrow();

    expect(partialOCRJsonSchema.schema.required).toContain("hasAnyFigure");
    // Stage 1 no longer emits a per-entity figure verdict.
    expect(partialOCRJsonSchema.schema.required).not.toContain("needsFigure");
    const props = partialOCRJsonSchema.schema.properties as Record<
      string,
      { type?: string }
    >;
    expect(props.hasAnyFigure.type).toBe("boolean");
  });

  it("coerces the page boundary and defaults a missing one", () => {
    const page = (overrides: Record<string, unknown>) => ({
      isRelevant: true,
      hasAnyFigure: false,
      sections: null,
      entities: [],
      ...overrides,
    });

    const parsed = pageSchema.parse(
      page({
        top: { firstLabelPath: "4.ii" },
        bottom: { lastLabelPath: [4, "ii", null, ""], lastPieceCutOff: 1 },
      }),
    );
    expect(parsed.top).toEqual({
      firstLabelPath: ["4.ii"],
      continuation: null,
      cutoff: false,
    });
    expect(parsed.bottom).toEqual({
      lastLabelPath: ["4", "ii"],
      lastPieceCutOff: true,
    });

    const clean = pageSchema.parse(page({}));
    expect(clean.top).toEqual({
      firstLabelPath: null,
      continuation: null,
      cutoff: false,
    });

    // `cutoff` is derived from the continuation, never supplied by the model.
    expect(
      pageSchema.safeParse(
        page({ top: { cutoff: true, firstLabelPath: null } }),
      ).success,
    ).toBe(false);
    expect(clean.bottom).toEqual({
      lastLabelPath: null,
      lastPieceCutOff: false,
    });

    // Garbage paths collapse to null, never inferred.
    const noisy = pageSchema.parse(
      page({
        top: { firstLabelPath: { nested: true } },
        bottom: { lastLabelPath: "null", lastPieceCutOff: false },
      }),
    );
    expect(noisy.top.firstLabelPath).toBeNull();
    expect(noisy.bottom.lastLabelPath).toBeNull();
  });

  it("coerces path segments (numbers -> strings) and drops empty segments", () => {
    const parsed = pageSchema.parse({
      ...basePage,
      entities: [
        {
          path: [4, "ii", null, ""],
          question: { text: "q", needsFigure: false, isStandalone: false },
        },
      ],
    });
    expect(parsed.entities[0].path).toEqual(["4", "ii"]);
  });

  it("collapses a bare string path into a one-segment chain and drops garbage paths", () => {
    const parsed = pageSchema.parse({
      ...basePage,
      entities: [
        {
          path: "4.ii",
          question: { text: "q", needsFigure: false, isStandalone: false },
        },
        {
          path: { nested: true },
          question: { text: "q2", needsFigure: false, isStandalone: false },
        },
      ],
    });
    expect(parsed.entities[0].path).toEqual(["4.ii"]);
    // Garbage path -> treated as "no printed label" instead of failing.
    expect(parsed.entities[1].path).toBeUndefined();
  });

  it("coerces numeric-looking answerValue strings into numbers", () => {
    const parsed = pageSchema.parse({
      ...basePage,
      entities: [
        {
          path: ["6"],
          solution: {
            text: null,
            needsFigure: false,
            isStandalone: false,
            answerValue: "42",
          },
        },
      ],
    });
    expect(parsed.entities[0].solution?.answerValue).toBe(42);
  });

  it("coerces marks from strings and tolerates null entities array", () => {
    const parsed = pageSchema.parse({
      ...basePage,
      entities: null,
      sections: null,
    });
    expect(parsed.entities).toEqual([]);
    expect(parsed.sections).toBeUndefined();
  });

  it("drops content-less entities instead of failing the page (was: refine rejection)", () => {
    // A bare path marker with no question/solution/options/answerKey would
    // previously fail the whole page. It is dropped + logged now.
    const parsed = pageSchema.parse({
      ...basePage,
      entities: [
        { path: ["7"] },
        {
          path: ["8"],
          question: { text: "q", needsFigure: false, isStandalone: false },
        },
      ],
    });
    expect(parsed.entities).toHaveLength(1);
    expect(parsed.entities[0].path).toEqual(["8"]);
  });

  it("stage-2: coerces string coordinates and fixes swapped min/max orientation", () => {
    const parsed = stage2RootSchema.parse({
      items: [
        {
          path: ["9"],
          figures: [
            {
              kind: "question",
              boundingBox: {
                xMin: "300",
                yMin: "400",
                xMax: "100",
                yMax: "200",
              },
            },
          ],
          optionFigures: {
            "(a)": { xMin: "10", yMin: "20", xMax: "30", yMax: "40" },
            B: null,
            C: null,
            D: null,
          },
        },
      ],
    });

    const item = parsed.items[0];
    expect(item.figures).toEqual([
      { kind: "question", boundingBox: { xMin: 100, yMin: 200, xMax: 300, yMax: 400 } },
    ]);
    // The key stays as the model printed it; the merge resolves it to the
    // option that printed that marker (see mergeOptions).
    expect(item.optionFigures?.["(a)"]).toEqual({
      xMin: 10,
      yMin: 20,
      xMax: 30,
      yMax: 40,
    });
    expect(item.figures).toHaveLength(1);
  });

  it("stage-2: rejects a figure without a question/solution kind", () => {
    const result = stage2RootSchema.safeParse({
      items: [
        {
          path: ["9"],
          figures: [{ boundingBox: { xMin: 1, yMin: 2, xMax: 3, yMax: 4 } }],
        },
      ],
    });
    expect(result.success).toBe(false);
  });

  it("stage-2: tolerates null items and normalizes them to an empty array", () => {
    expect(stage2RootSchema.parse({ items: null }).items).toEqual([]);
  });

  it("entities: [null, null] parses as an empty page (all-null entities are dropped, not rejected)", () => {
    const parsed = pageSchema.parse({
      ...basePage,
      entities: [null, null],
    });
    expect(parsed.entities).toEqual([]);
  });
});


