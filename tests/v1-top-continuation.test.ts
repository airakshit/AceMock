import { describe, expect, it, vi } from "vitest";
import { parsePartialStructuredOCR } from "../src/inngest/functions/v1/ocr-page/utils";
import { structuredTextExtractionPromptV1 } from "../src/inngest/functions/v1/ocr-page/prompts";

function page(raw: unknown) {
  const result = parsePartialStructuredOCR(JSON.stringify(raw));
  expect(result.survivedValidation).toBe(true);
  return result.parsedStructuredData!;
}

function rawPage(overrides: Record<string, unknown>) {
  return {
    isRelevant: true,
    hasAnyFigure: false,
    top: { firstLabelPath: null },
    bottom: { lastLabelPath: null, lastPieceCutOff: false },
    sections: null,
    entities: [],
    ...overrides,
  };
}

/** A stage-1 fragment with every content field null except the supplied one. */
function fragment(overrides: Record<string, unknown>) {
  return {
    passage: null,
    question: null,
    solution: null,
    options: null,
    answerKey: null,
    issues: [],
    ...overrides,
  };
}

describe("V1 top edge: one placement rule", () => {
  it("moves EVERY pathless content entity into top.continuation, in print order", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const parsed = page(
      rawPage({
        top: {
          firstLabelPath: null,
          continuation: {
            continues: ["solution-text"],
            ...fragment({ solution: { text: "first half." } }),
          },
        },
        entities: [
          {
            path: ["3"],
            ...fragment({ question: { text: "Find x." } }),
          },
          // The model ignored the contract and emitted the band's tail as
          // pathless entities. Both must join the continuation.
          { path: null, ...fragment({ solution: { text: "second half." } }) },
          { path: [], ...fragment({ question: { text: "and y." } }) },
        ],
      }),
    );
    warn.mockRestore();

    // Nothing pathless survives in `entities`...
    expect(parsed.entities).toHaveLength(1);
    expect(parsed.entities[0].path).toEqual(["3"]);
    // ...and no content was lost: prose is joined, issues are kept.
    expect(parsed.top.continuation?.solution?.text).toBe(
      "first half.\nsecond half.",
    );
    expect(parsed.top.continuation?.question?.text).toBe("and y.");
    expect(parsed.top.continuation?.continues).toEqual(["solution-text"]);
    expect(parsed.top.cutoff).toBe(true);
  });

  it("creates the continuation from a lone pathless entity", () => {
    const parsed = page(
      rawPage({
        entities: [
          {
            path: null,
            ...fragment({ solution: { text: "...continued." } }),
          },
        ],
      }),
    );

    expect(parsed.entities).toEqual([]);
    expect(parsed.top.continuation?.solution?.text).toBe("...continued.");
    expect(parsed.top.cutoff).toBe(true);
  });

  it("keeps a pathless passage as an entity (passages have no printed label)", () => {
    const parsed = page(
      rawPage({
        entities: [
          {
            path: null,
            ...fragment({ passage: { text: "A reading passage." } }),
          },
        ],
      }),
    );

    expect(parsed.entities).toHaveLength(1);
    expect(parsed.top.continuation).toBeNull();
  });

  it("derives top.cutoff from the continuation instead of trusting a second answer", () => {
    const parsed = page(
      rawPage({
        top: {
          // The model said the page opens cleanly but transcribes a fragment.
          firstLabelPath: ["4"],
          continuation: {
            continues: ["question-text"],
            ...fragment({ question: { text: "more of question 4." } }),
          },
        },
      }),
    );

    expect(parsed.top.continuation?.question?.text).toBe("more of question 4.");
    expect(parsed.top.cutoff).toBe(true);
  });

  it("reports no cut when the label was re-printed and there is no fragment", () => {
    const parsed = page(
      rawPage({
        top: { firstLabelPath: ["4"], continuation: null },
      }),
    );

    expect(parsed.top.continuation).toBeNull();
    // The cut is derived from the fragment only: a re-printed label starts
    // fresh content, so the page does not open mid-content.
    expect(parsed.top.cutoff).toBe(false);
  });
});

describe("V1 continuation fragments: option text vs working", () => {
  it("moves a hint glued onto an option into the fragment's solution", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const parsed = page(
      rawPage({
        top: {
          firstLabelPath: ["76"],
          continuation: {
            continues: ["option-text"],
            ...fragment({
              options: [
                {
                  label: null,
                  text: "$\\frac{8}{3}\\text{ sq. units}$\n**Hints:** It is area enclosed by the parabola.",
                },
              ],
            }),
          },
        },
      }),
    );
    warn.mockRestore();

    expect(parsed.top.continuation?.options?.[0]?.text).toBe(
      "$\\frac{8}{3}\\text{ sq. units}$",
    );
    expect(parsed.top.continuation?.solution?.text).toBe(
      "**Hints:** It is area enclosed by the parabola.",
    );
    // The option is complete and the working follows it: not a mid-option cut.
    expect(parsed.top.continuation?.continues).toEqual(["more-options"]);
  });

  it("re-reads a multi-option fragment claimed as option-text as more-options", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const parsed = page(
      rawPage({
        top: {
          firstLabelPath: ["62"],
          continuation: {
            continues: ["option-text"],
            ...fragment({
              options: [
                { label: null, text: "to provide light" },
                { label: null, text: "Both (a) and (b)" },
              ],
            }),
          },
        },
      }),
    );
    warn.mockRestore();

    // Two whole options can never be one option's sentence tail.
    expect(parsed.top.continuation?.continues).toEqual(["more-options"]);
    expect(parsed.top.continuation?.options?.[1]?.text).toBe("Both (a) and (b)");
  });

  it("keeps a single clean option tail as option-text", () => {
    const parsed = page(
      rawPage({
        top: {
          firstLabelPath: ["5"],
          continuation: {
            continues: ["option-text"],
            ...fragment({
              options: [{ label: null, text: "of the same sentence." }],
            }),
          },
        },
      }),
    );

    expect(parsed.top.continuation?.continues).toEqual(["option-text"]);
  });

  it("moves a hint out of an entity's option text into its solution", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const parsed = page(
      rawPage({
        entities: [
          {
            path: ["12"],
            ...fragment({
              options: [{ label: "a.", text: "$2$\n**Hints:** divide by 2" }],
            }),
          },
        ],
      }),
    );
    warn.mockRestore();

    expect(parsed.entities[0].options?.[0]?.text).toBe("$2$");
    expect(parsed.entities[0].solution?.text).toBe("**Hints:** divide by 2");
  });
});

describe("V1 stage-1 prompt: top edge contract", () => {
  const prompt = structuredTextExtractionPromptV1;

  it("no longer says unlabelled top content is the page's first entity", () => {
    expect(prompt).not.toContain("FIRST entity");
    expect(prompt).toContain("THE LABEL BELOW IS NOT ITS LABEL");
  });

  it("no longer asks the model to also report top.cutoff", () => {
    expect(prompt).not.toContain("top.cutoff");
  });

  it("asks for one boundary report and no second edge check", () => {
    expect(prompt).not.toContain("edgeCheck");
    expect(prompt).toContain("SCAN THE WHOLE PAGE FIRST");
    expect(prompt).toContain("NEVER put a path-labelled entity in a continuation object");
    expect(prompt).toContain("These two objects are the ONLY boundary report");
  });

  it("asks for the top edge before anything is transcribed", () => {
    const step0 = prompt.indexOf("## STEP 0 â€” THE TOP EDGE");
    expect(step0).toBeGreaterThan(-1);
    expect(step0).toBeLessThan(prompt.indexOf("## PAGE KIND"));
    expect(step0).toBeLessThan(prompt.indexOf("## Entity kinds"));
    // The top edge is decided right after the layout, before any extraction.
    expect(step0).toBeGreaterThan(prompt.indexOf("## PAGE META"));
  });

  it("warns that the top band can drift across items without a new label", () => {
    expect(prompt).toContain("A band can DRIFT");
    expect(prompt).toContain("never split it");
    expect(prompt).toContain("a drift adds that element's kind");
  });

  it("keeps unlabelled and picture-only options inside the options list", () => {
    expect(prompt).toContain("marks that stem's options, not new entities");
    expect(prompt).toContain("that mark IS the printed answer");
    // The shaded-answer rule must not leak the mark into text fields.
    expect(prompt).toContain("Never describe the shading");
  });

  it("never files the top band's hint under the entity below it", () => {
    expect(prompt).toContain("a hint printed above a stem does not belong to that stem");
  });

  it("keeps working text out of option text", () => {
    expect(prompt).toContain(
      'those **Hints:** / **Solution:** lines go in the entity\'s "solution", never inside an option\'s "text"',
    );
    // "option-text" is only a mid-sentence tail.
    expect(prompt).toContain("a complete stand-alone option");
  });

  it("re-checks the top band as the last thing before returning", () => {
    const finalCheck = prompt.lastIndexOf("### 8. Final check â€” the top band");
    expect(finalCheck).toBeGreaterThan(prompt.indexOf("## Entity kinds"));
    expect(finalCheck).toBeGreaterThan(prompt.indexOf("## PAGE BOUNDARIES"));
  });
});


