import { describe, expect, it } from "vitest";

import {
  PAGE_LAYOUTS,
  pageSchema,
  partialOCRJsonSchema,
} from "../src/inngest/functions/v3/ocr-page/partial-schemas";
import { mergeStage1AndStage2 } from "../src/inngest/functions/v3/ocr-page/utils";

const basePage = {
  pageNo: 1,
  isRelevant: true,
  hasAnyFigure: false,
  top: { cutoff: false, firstLabelPath: null },
  bottom: { lastLabelPath: null, lastPieceCutOff: false },
};

describe("v3 page meta (layout + reading order)", () => {
  it("defaults to a single-column reading when pageMeta is absent or null", () => {
    const missing = pageSchema.parse({ ...basePage });
    expect(missing.pageMeta).toEqual({
      layout: "single-column",
      columnCount: 1,
      readingOrder: [],
    });

    const nulled = pageSchema.parse({ ...basePage, pageMeta: null });
    expect(nulled.pageMeta.layout).toBe("single-column");
  });

  it("normalizes layout aliases, the column count and the reading order", () => {
    const parsed = pageSchema.parse({
      ...basePage,
      pageMeta: {
        layout: "Two-Column",
        columnCount: "2",
        readingOrder: [" left column ", "", 3, "right column"],
      },
    });

    expect(parsed.pageMeta).toEqual({
      layout: "two-column",
      columnCount: 2,
      readingOrder: ["left column", "right column"],
    });
  });

  it("never fails a page on a garbage pageMeta", () => {
    const asString = pageSchema.parse({ ...basePage, pageMeta: "two column" });
    expect(asString.pageMeta.layout).toBe("single-column");

    const badCount = pageSchema.parse({
      ...basePage,
      pageMeta: { layout: "table", columnCount: 9, readingOrder: "body" },
    });
    expect(badCount.pageMeta.columnCount).toBe(1);
    expect(badCount.pageMeta.readingOrder).toEqual(["body"]);
  });

  it("is a required root field in the JSON schema, with every layout value", () => {
    expect(partialOCRJsonSchema.schema.required).toContain("pageMeta");
    const props = partialOCRJsonSchema.schema.properties as Record<
      string,
      { properties?: Record<string, { enum?: string[] }> }
    >;
    expect(props.pageMeta.properties?.layout.enum).toEqual([...PAGE_LAYOUTS]);
  });

  it("carries pageMeta through the stage-1/stage-2 merge", () => {
    const stage1 = pageSchema.parse({
      ...basePage,
      pageMeta: {
        layout: "two-column",
        columnCount: 2,
        readingOrder: ["left column", "right column"],
      },
      entities: [{ path: ["1"], question: { text: "q" } }],
    });

    const merged = mergeStage1AndStage2(stage1, { items: [] });
    expect(merged.pageMeta).toEqual({
      layout: "two-column",
      columnCount: 2,
      readingOrder: ["left column", "right column"],
    });
  });
});
