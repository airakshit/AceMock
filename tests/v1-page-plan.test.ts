import { describe, expect, it } from "vitest";
import { planFilePages } from "../src/inngest/functions/v1/extract-document/page-plan";

describe("extract-document page planning", () => {
  it("creates every page when no rows exist", () => {
    const plan = planFilePages([
      { fileId: "file-a", pageCount: 3, existingPages: [] },
    ]);

    expect(plan.pages.map((page) => page.pageNo)).toEqual([1, 2, 3]);
    expect(plan.pages.every((page) => page.fileId === "file-a")).toBe(true);
    expect(plan.rowsToCreate).toHaveLength(3);
    expect(new Set(plan.pages.map((page) => page.id)).size).toBe(3);
    expect(plan.stalePageIds).toEqual([]);
  });

  it("reuses existing ids and only creates the missing pages", () => {
    const plan = planFilePages([
      {
        fileId: "file-a",
        pageCount: 4,
        existingPages: [
          { id: "page-1", pageNo: 1 },
          { id: "page-3", pageNo: 3 },
        ],
      },
    ]);

    expect(plan.pages).toEqual([
      { id: "page-1", fileId: "file-a", pageNo: 1 },
      // Newly generated id; only the shape is asserted below.
      expect.objectContaining({ fileId: "file-a", pageNo: 2 }),
      { id: "page-3", fileId: "file-a", pageNo: 3 },
      expect.objectContaining({ fileId: "file-a", pageNo: 4 }),
    ]);
    expect(plan.rowsToCreate.map((page) => page.pageNo)).toEqual([2, 4]);
    expect(plan.stalePageIds).toEqual([]);
  });

  it("marks duplicate, out-of-range and invalid rows stale", () => {
    const plan = planFilePages([
      {
        fileId: "file-a",
        pageCount: 2,
        existingPages: [
          { id: "keep-1", pageNo: 1 },
          { id: "duplicate-1", pageNo: 1 },
          { id: "keep-2", pageNo: 2 },
          { id: "beyond", pageNo: 3 },
          { id: "zero", pageNo: 0 },
        ],
      },
    ]);

    expect(plan.pages.map((page) => page.id)).toEqual(["keep-1", "keep-2"]);
    expect(plan.rowsToCreate).toEqual([]);
    expect(plan.stalePageIds).toEqual(["duplicate-1", "beyond", "zero"]);
  });

  it("handles multiple files independently", () => {
    const plan = planFilePages([
      { fileId: "file-a", pageCount: 1, existingPages: [] },
      {
        fileId: "file-b",
        pageCount: 2,
        existingPages: [{ id: "b-1", pageNo: 1 }],
      },
    ]);

    expect(plan.pages.map((page) => `${page.fileId}:${page.pageNo}`)).toEqual([
      "file-a:1",
      "file-b:1",
      "file-b:2",
    ]);
    expect(plan.rowsToCreate.map((page) => `${page.fileId}:${page.pageNo}`)).toEqual([
      "file-a:1",
      "file-b:2",
    ]);
  });
});


