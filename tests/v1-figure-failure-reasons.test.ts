import { describe, expect, it } from "vitest";
import {
  FAILURE_REASONS,
  failureReasonEnum,
} from "../src/db/schemas/questions/questions";
import {
  buildFailureReasons,
  deriveFigureFailureReason,
  FIGURE_FAILURE_REASONS,
  READINESS_REASONS,
} from "../src/inngest/functions/v1/merge-entities/readiness";

/**
 * `FAILURE_REASONS` in the questions DB schema is the SINGLE source of
 * truth for the `not_ready_reason` array column. The pipeline's derivation
 * groups (readiness gaps + figure codes) must exactly partition it â€” the
 * repository inserts pipeline values straight into the enum array.
 */
describe("failure reasons: pipeline <-> db enum sync", () => {
  it("readiness + figure + text groups exactly partition the canonical list", () => {
    const union = [...READINESS_REASONS, ...FIGURE_FAILURE_REASONS].sort();
    expect(union).toEqual([...FAILURE_REASONS].sort());
  });

  it("the pgEnum carries the canonical list", () => {
    expect([...failureReasonEnum.enumValues].sort()).toEqual(
      [...FAILURE_REASONS].sort(),
    );
  });

  it("buildFailureReasons combines readiness + figure codes", () => {
    expect(
      buildFailureReasons(["incomplete_solution", "missing_answer_key"], null),
    ).toEqual(["incomplete_solution", "missing_answer_key"]);
    expect(buildFailureReasons([], "figure_unresolved")).toEqual([
      "figure_unresolved",
    ]);
  });

  it("derivation: figureNotFound true -> figure_unresolved", () => {
    expect(deriveFigureFailureReason({ figureNotFound: true })).toBe(
      "figure_unresolved",
    );
    // Stage 2 judged the entity needs no figure: no issue.
    expect(deriveFigureFailureReason({ figureNotFound: false })).toBeNull();
    // No figure verdict at all â€” no reason.
    expect(deriveFigureFailureReason({ figureNotFound: undefined })).toBeNull();
  });
});


