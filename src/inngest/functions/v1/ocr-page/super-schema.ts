/**
 * V1 SUPER SCHEMA â€” the merged production output of the two-stage OCR flow.
 *
 * Shape mirrors ./partial-schemas (stage 1) plus the figure data merged in
 * from stage 2 (stage 1 makes no figure judgement):
 *   - question/solution:  figures: BoundingBox[]
 *   - options:            figure?: BoundingBox  (one box per option)
 *
 * Bounding boxes are NORMALIZED 0-1 fractions (origin top-left). Stage 2
 * emits 0-1000 native Gemini grounding integers; the deterministic /1000
 * rescale happens exactly once, in the stage-1/stage-2 merge.
 */
import { z } from "zod";
import {
  CONTINUATION_KINDS,
  PAGE_KINDS,
  PAGE_LAYOUTS,
  OPTION_CORRECT_REASONS,
  cleanOptionLabel,
  entityIssueSchema,
  normalizeAnswerKey,
  normalizeOptionCorrectReason,
} from "./partial-schemas";

export type { EntityIssue, PageKind, PageLayout } from "./partial-schemas";

/**
 * Stage 1's layout decision, carried through the merge unchanged. It is the
 * record of the reading order the page was transcribed in: content downstream
 * never re-orders entities, so this is what explains their order.
 */
export const superPageMetaSchema = z.object({
  layout: z.enum(PAGE_LAYOUTS),
  columnCount: z.number().int(),
  /** Regions/bands of the page in the order they were read. */
  readingOrder: z.array(z.string()),
});

export type SuperPageMeta = z.infer<typeof superPageMetaSchema>;

export const boundingBoxSchema = z.object({
  xMin: z.number(),
  yMin: z.number(),
  xMax: z.number(),
  yMax: z.number(),
});

export type BoundingBox = z.infer<typeof boundingBoxSchema>;

const contentWithFiguresSchema = z.object({
  text: z.string().optional(),
  figures: z.array(boundingBoxSchema),
});

const richContentSchema = contentWithFiguresSchema.extend({
  marks: z.number().optional(),
  subject: z
    .enum(["maths", "physics", "chemistry", "grammar", "comprehension"])
    .optional(),
  /**
   * Standalone printed answer value (subjective / numeric). Lives on the
   * solution block: a solution entity carries its answer here.
   */
  answerValue: z.union([z.string(), z.number()]).optional(),
});

const superOptionSchema = z.object({
  /** Printed marker cleaned to its bare label ("(b)." -> "B"; a bullet -> null). */
  label: z
    .preprocess((value) => cleanOptionLabel(value), z.string().nullable())
    .optional(),
  text: z.string().optional(),
  /** True when the page itself marks this option as the correct answer. */
  isCorrect: z.boolean().optional(),
  /** WHY this option was read as the answer (see OPTION_CORRECT_REASONS). */
  correctReason: z
    .preprocess(
      (value) => normalizeOptionCorrectReason(value),
      z.enum(OPTION_CORRECT_REASONS).optional(),
    ),
  /** Stage-2 bounding box of this option's own diagram, when it has one. */
  figure: boundingBoxSchema.optional(),
});

const superOptionsSchema = z.array(superOptionSchema).optional();
export const superPassageSchema = z.object({
  text: z.string(),
  /** Printed label chain of the first question the passage covers. */
  startQuestionPath: z.array(z.string()).optional(),
  /** Printed label chain of the last question the passage covers. */
  endQuestionPath: z.array(z.string()).optional(),
});

export type SuperPassage = z.infer<typeof superPassageSchema>;

/**
 * A resolved-content entity on a page. Exactly one "kind" is populated
 * (enforced by prompts + downstream validation, not by the schema):
 *   - passage entity:  `passage` set
 *   - question entity: `question` and/or `solution` / `options`
 *   - answer row:      only `path` + `answerKey`, with `answerValue` inside `solution`
 *
 * `path` may be a printed SUFFIX of the full label chain (the page did not
 * print the ancestors); the stitching engine reconstructs full chains
 * structurally from the numbering context â€” there is no explicit flag for
 * this, the identity inference is driven by path shape alone.
 */
export const superEntitySchema = z.object({
  path: z.array(z.string()).optional(),
  passage: superPassageSchema.optional(),
  question: richContentSchema.optional(),
  solution: richContentSchema.optional(),
  options: superOptionsSchema.optional(),
  answerKey: z
    .preprocess((value) => normalizeAnswerKey(value), z.enum(["A", "B", "C", "D"]).optional()),
  /**
   * Final content issues for this entity after the stage-1 / stage-2 merge â€”
   * exactly the codes of `ENTITY_ISSUES`:
   *  - the six stage-1 text codes (`missing_question_text`,
   *    `incomplete_question_text`, `missing_solution_text`,
   *    `incomplete_solution_text`, `missing_option_text`,
   *    `incomplete_option_text`), carried through unchanged because stage 2
   *    has no evidence about text;
   *  - `missing_figure`: stage 2 requires a figure here but none was
   *    resolved (mirrors `figureNotFound`, so the two can never disagree);
   */
  issues: z.array(entityIssueSchema).optional(),
  /**
   * Stage-2 description of the figure(s) it localized for this entity â€”
   * what the matching diagram depicts (its drawn objects, labels, the data
   * it supplies). Stage 2 is the only stage that sees the figure, so this
   * is its durable record: figures are never re-sent downstream, and the
   * standalone rewrite pass reasons about them from this text instead.
   */
  figureDescription: z.string().optional(),
  /**
   * True when no figure was found for this entity: stage 2 analysed the
   * entity's question/solution/option texts and either explicitly reported
   * no matching diagram on the page, or judged a figure was required but
   * delivered none. Directly maps to the `figure_unresolved` failure
   * reason on the questions table. False/absent when a figure was resolved
   * or stage 2 judged the entity needs no figure.
   */
  figureNotFound: z.boolean().optional(),
});

/**
 * A page-boundary fragment: exactly the entity shape minus `path`. The
 * populated content field(s) declare the fragment's type. Figure boxes are
 * merged in by stage 2 exactly like entities; a pathless fragment's crops
 * are keyed under a synthetic slot ("@start" / "@end") and re-bound to the
 * paired item's path during stitching.
 */
export const superFragmentSchema = superEntitySchema
  .omit({ path: true })
  /**
   * What the page break cut (see CONTINUATION_KINDS). Carried so the stitcher
   * can tell the remainder of one option's text from a further whole option,
   * and so the chosen binding evidence is recorded on the page.
   */
  .extend({ continues: z.array(z.enum(CONTINUATION_KINDS)).optional() });

export type SuperFragment = z.infer<typeof superFragmentSchema>;
export type SuperContinuationKind = (typeof CONTINUATION_KINDS)[number];

/**
 * PAGE-TOP boundary. `cutoff` says the page opens mid-content. A labelled
 * continuation is an ordinary entity in `entities`; an unlabelled one is the
 * pathless `continuation` fragment. `firstLabelPath` is the printed label
 * available at the top, or null when nothing is printed.
 */
export const superPageTopSchema = z.object({
  cutoff: z.boolean(),
  firstLabelPath: z.array(z.string()).nullable(),
  /**
   * Content continuing from the previous page when its label was NOT
   * re-printed (question stem, solution body, the tail of an option list, an
   * answer row, a passage). It has no path of its own â€” the stitcher binds it
   * to the item the previous page left open â€” so it is kept out of `entities`
   * and merged by the stitcher's explicit continuation channel.
   */
  continuation: superFragmentSchema.optional(),
});

/**
 * PAGE-BOTTOM boundary. `lastLabelPath` is the printed path of the page's
 * last entity (null when it has none), and `lastPieceCutOff` says the page
 * stops mid-entity â€” the next page continues it.
 */
export const superPageBottomSchema = z.object({
  lastLabelPath: z.array(z.string()).nullable(),
  lastPieceCutOff: z.boolean(),
});

/**
 * The two page boundaries â€” the single boundary contract downstream reads.
 * Replaces the old startState/endState pair: the top continuation's CONTENT
 * now lives in the page's entities, so the boundary is pure shape.
 */
export const superPageBoundarySchema = z.object({
  top: superPageTopSchema,
  bottom: superPageBottomSchema,
});

export type SuperPageTop = z.infer<typeof superPageTopSchema>;
export type SuperPageBottom = z.infer<typeof superPageBottomSchema>;
export type PageBoundary = z.infer<typeof superPageBoundarySchema>;

/** The boundary of a page that is neither cut at the top nor at the bottom. */
export const EMPTY_PAGE_BOUNDARY: PageBoundary = {
  top: { cutoff: false, firstLabelPath: null },
  bottom: { lastLabelPath: null, lastPieceCutOff: false },
};

const superPageSectionsSchema = z.object({
  label: z.string(),
  /** Printed label chain where the section's question range begins. */
  startPath: z.array(z.string()).optional(),
  /** Printed label chain where the section's question range ends. */
  endPath: z.array(z.string()).optional(),
  /** True when the section's range continues a section from the previous page. */
  continuesPathFromPrevious: z.boolean().optional(),
  eachMarks: z.number().optional(),
});

export const superPageSchema = z.object({
  /** Layout + reading order, decided by stage 1 before extraction. */
  pageMeta: superPageMetaSchema.optional(),
  isRelevant: z.boolean(),
  /**
   * Page classification emitted by stage 1 and carried through the merge.
   * Array because one page can print several layouts: e.g. ["questions",
   * "solutions"] for a page that prints both stems and worked answers.
   * Values: "questions" | "solutions" | "answer_key" | "other".
   * The answer-key path normalization (./page-kind) reads it to tell a
   * solutions entry's answer-key letter ("21(a)" -> 21 + key A) from a real
   * sub-question label ("21(a) ... 21(b)" -> ["21","a"] / ["21","b"]).
   */
  pageKind: z.array(z.enum(PAGE_KINDS)).optional(),
  /** Page shape at its top edge and bottom edge. */
  boundary: superPageBoundarySchema,
  sections: z.array(superPageSectionsSchema).optional(),
  entities: z.array(superEntitySchema),
});

export type Subject =
  | "maths"
  | "physics"
  | "chemistry"
  | "grammar"
  | "comprehension";
export type ContentWithFigures = z.infer<typeof contentWithFiguresSchema>;
export type RichContent = z.infer<typeof richContentSchema>;
export type SuperOptions = NonNullable<z.infer<typeof superOptionsSchema>>;
export type OptionContent = SuperOptions[number];
export type SuperEntity = z.infer<typeof superEntitySchema>;
export type SuperPageSection = z.infer<typeof superPageSectionsSchema>;
export type StructuredPageParseResult = z.infer<typeof superPageSchema>;
/**
 * Alias kept for call-site brevity â€” the merged two-stage output for a page.
 */
export type StructuredSchemaParseResult = StructuredPageParseResult;



