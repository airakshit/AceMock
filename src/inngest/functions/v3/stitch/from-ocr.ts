/**
 * OCR page result → page profile input.
 *
 * This is the ONLY bridge between the OCR stage and the stitch core: the OCR
 * side owns transcription and the boundary contract, the stitch side owns
 * page shape and complexity. Keeping the projection in one function means the
 * probe never reads an OCR schema and the OCR code never reads stitch types.
 */
import type { OcrPageResult, PageHints } from "../ocr-page/types";
import type { SuperEntity } from "../ocr-page/super-schema";
import type {
  PageProfileInput,
  ProfileEntityPart,
} from "./profile";

/**
 * Which content parts an entity carries, reduced to the profiler's vocabulary.
 * Bare answer-key rows are reported as `answer` (not `solution`) so a page of
 * answer rows is counted as an answer source rather than as solutions.
 */
export function entityParts(entity: SuperEntity): ProfileEntityPart[] {
  const answerOnly =
    !entity.passage &&
    !entity.question &&
    !entity.options &&
    !entity.solution?.text?.trim() &&
    (entity.answerKey !== undefined ||
      entity.solution?.answerValue !== undefined);

  if (answerOnly) return ["answer"];

  const parts: ProfileEntityPart[] = [];
  if (entity.passage) parts.push("passage");
  if (entity.question) parts.push("question");
  if (entity.solution) parts.push("solution");
  if (entity.options) parts.push("options");
  return parts;
}

/** Projects one OCR page result into the profiler's input shape. */
export function toPageProfileInput(
  result: OcrPageResult,
  options: {
    hints?: PageHints | null;
    streamHint?: string;
    answerSourceId?: string | null;
  } = {},
): PageProfileInput {
  const parsed = result.parsedData;
  const boundary = parsed?.boundary ?? result.boundary;
  // Unlabelled page-top continuation content is a fragment, not an entity:
  // the profile only needs to know WHICH parts it carries (a stem, a solution
  // body, an option tail...) so page shape and counts stay correct.
  const continuation = parsed?.boundary.top.continuation;

  return {
    fileId: result.fileId,
    pageNo: result.pageNo,
    isRelevant: result.isRelevant,
    boundary: {
      top: {
        cutoff: boundary.top.cutoff,
        firstLabelPath: boundary.top.firstLabelPath ?? null,
        continuation: continuation
          ? { parts: entityParts(continuation) }
          : null,
      },
      bottom: {
        lastLabelPath: boundary.bottom.lastLabelPath ?? null,
        lastPieceCutOff: boundary.bottom.lastPieceCutOff,
      },
    },
    sections: parsed?.sections?.map((section) => ({
      label: section.label,
      eachMarks: section.eachMarks,
    })),
    entities: (parsed?.entities ?? []).map((entity) => ({
      path: entity.path,
      parts: entityParts(entity),
    })),
    answerSourceId: options.answerSourceId ?? null,
    hints: options.hints ?? result.hints ?? null,
    streamHint: options.streamHint,
  };
}
