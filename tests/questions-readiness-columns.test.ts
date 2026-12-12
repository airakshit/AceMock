import { describe, expect, it } from "vitest";
import { deriveReadinessColumns } from "@/features/questions/repositories/questions.repository";

describe("questions repository readiness columns", () => {
  it("marks a row ready only when there is no reason", () => {
    expect(deriveReadinessColumns("q1", [], undefined)).toEqual({
      notReadyReason: [],
      isReady: true,
    });
    expect(deriveReadinessColumns("q1", undefined, undefined)).toEqual({
      notReadyReason: [],
      isReady: true,
    });
  });

  it("marks a row unready for every reason, without repeats", () => {
    expect(
      deriveReadinessColumns(
        "q1",
        [
          "incomplete_option",
          "missing_answer_key",
          "incomplete_option",
        ],
        undefined,
      ),
    ).toEqual({
      notReadyReason: ["incomplete_option", "missing_answer_key"],
      isReady: false,
    });
  });

  it("refuses an isReady that disagrees with the reasons", () => {
    expect(() =>
      deriveReadinessColumns("q1", ["incomplete_solution"], true),
    ).toThrow(/contradicts/);
    expect(() => deriveReadinessColumns("q1", [], false)).toThrow(
      /contradicts/,
    );
  });

  it("accepts an isReady that agrees with the reasons", () => {
    expect(
      deriveReadinessColumns("q1", ["figure_unresolved"], false).isReady,
    ).toBe(false);
    expect(deriveReadinessColumns("q1", [], true).isReady).toBe(true);
  });
});
