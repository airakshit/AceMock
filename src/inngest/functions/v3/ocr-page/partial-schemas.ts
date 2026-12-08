import { z } from "zod";
import type { StructuredJsonOptions } from "@/services/llm/base";


/**
 * Removes symbols from option keys and uppercases them, exactly like v2:
 * "(a)" / "a." / "b)" -> "A"/"B". Additionally accept numeric labels
 * "(1)".."(4)" mapped by visual order to A..D (the prompt asks for letters
 * but some providers echo the printed numeric labels).
 */
export const optionsSchemaPreprocessCb = (value: unknown) => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return value;
  }

  const normalized: Record<string, unknown> = {
    ...(value as Record<string, unknown>),
  };

  for (const key of Object.keys(normalized)) {
    const trimmed = key.trim();
    let cleanedKey = trimmed.replace(
      /^\(?([a-d])\)?\.?$/i,
      (_, letter: string) => letter.toUpperCase(),
    );

    const numericMatch = trimmed.match(/^\(?([1-4])\)?\.?$/);
    if (numericMatch) {
      cleanedKey = ["A", "B", "C", "D"][Number(numericMatch[1]) - 1];
    }

    if (cleanedKey !== key) {
      // Existing canonical key wins (v2 semantics).
      if (normalized[cleanedKey] === undefined) {
        normalized[cleanedKey] = normalized[key];
      }
      delete normalized[key];
    }
  }
  return normalized;
};

/**
 * PAGE KIND — the page-level classification the model emits before it extracts
 * entities. It is now an ARRAY because a single page can mix printed layouts
 * (e.g. a page that prints both question stems and worked solutions).
 * Allowed values: "questions" | "solutions" | "answer_key" | "other".
 * "mixed" and "front_matter" are removed — a questions+solutions page is
 * ["questions","solutions"] and a cover/instructions page is ["other"].
 *
 * It exists because solutions papers print `<serial><answerKey><working>`:
 * "1(a) 2(b) 4(a)" are answer keys, while "1(a) 1(b) 1(c)" are sub-question
 * labels. Deciding that per page — and normalizing the paths deterministically
 * afterwards (./page-kind) — is what keeps a solution's path identical to the
 * path of the question it answers.
 */
export const PAGE_KINDS = [
  "questions",
  "solutions",
  "answer_key",
  "other",
] as const;

export type PageKind = (typeof PAGE_KINDS)[number];
export type PageKindList = readonly PageKind[];

/** Free-text tolerant: case/punctuation folded, absent or garbage -> absent. */
const pageKindSchema = z.preprocess((value: unknown) => {
  if (value == null) return undefined;
  if (Array.isArray(value)) {
    // Normalize each entry; drop empties/garbage; dedupe preserving order.
    const seen = new Set<string>();
    const cleaned: PageKind[] = [];
    for (const entry of value) {
      if (typeof entry !== "string") continue;
      const normalized = entry.trim().toLowerCase().replace(/[\s-]+/g, "_");
      if (normalized === "" || normalized === "null") continue;
      if (PAGE_KINDS.includes(normalized as PageKind) && !seen.has(normalized)) {
        seen.add(normalized);
        cleaned.push(normalized as PageKind);
      }
    }
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (normalized === "" || normalized === "null") return undefined;
  if (PAGE_KINDS.includes(normalized as PageKind)) return [normalized as PageKind];
  return undefined;
}, z.array(z.enum(PAGE_KINDS)).optional());

/** Canonical subject values, exactly as the model must emit them. */
const subjectEnum = z.enum([
  "maths",
  "physics",
  "chemistry",
  "grammar",
  "comprehension",
]);

/**
 * Per-entity CONTENT ISSUES. Stage 1 transcribes the page and reports, for
 * each entity, whether its content is perceptibly broken:
 *
 *  - `missing_figure`: the text needs a figure to be understood, but no
 *    figure is present with it. Stage 2 corroborates or refutes this (see
 *    mergeStage1AndStage2): a stage-2 "needs no figure" verdict clears it, a
 *    stage-2 "needs a figure" verdict without a box sets it, and a resolved
 *    box clears it.
 *  - `incomplete_text`: the question/options/solution read as cut off or
 *    lacking context (a mangled cross-page join, a stem that starts
 *    mid-sentence, missing premises). These are re-tried after stitching by
 *    the context pass, which must state resolved or unresolved.
 */
export const ENTITY_ISSUES = ["missing_figure", "incomplete_text"] as const;

export const entityIssueSchema = z.enum(ENTITY_ISSUES);

export type EntityIssue = (typeof ENTITY_ISSUES)[number];

/**
 * The strict JSON schema expresses "absent" with the STRING "null" for
 * enum/number fields (and nullable types with JSON null). Map both — plus
 * empty strings — to undefined BEFORE the inner schema, so a schema-permitted
 * "null" never fails the whole page (JSON null is already stripped by
 * nullsToUndefined upstream, this catches the string form).
 */
const nullableToUndefined = (value: unknown) =>
  value === "null" || value === "" || value == null ? undefined : value;

const subjectSchema = z.preprocess(nullableToUndefined, subjectEnum.optional());

const numberSchema = z.preprocess(
  nullableToUndefined,
  z.coerce.number().optional(),
);

const answerKeyEnum = z.enum(["A", "B", "C", "D"]);

/** v2 semantics: strip "."/"("/") decorations and uppercase before enum. */
const answerKeySchema = z.preprocess(
  nullableToUndefined,
  z
    .string()
    .transform((value) =>
      value
        .toUpperCase()
        .replace(/[.()\s]/g, "")
        .trim(),
    )
    .pipe(answerKeyEnum)
    .optional(),
);

/** Boolean coercion (v2 semantics): booleans may arrive as true/false,
 *  "true"/"false", "1"/"0" strings, or 1/0 numbers.
 */
const booleanSchema = z.preprocess((value) => {
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0") return false;
  }
  return value;
}, z.boolean());

/** Printed label chain — the verbatim path. Coercions (v2 semantics):
 *  numbers -> strings, null/empty segments dropped, a bare string collapses
 *  to a one-segment chain, and garbage values collapse to "no printed label"
 *  (undefined) instead of failing the whole page.
 */
const pathSchema = z.preprocess(
  (value) => {
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed === "" ? undefined : [trimmed];
    }
    if (!Array.isArray(value)) return undefined;
    const segments = value
      .filter((segment) => segment != null)
      .map((segment) => String(segment).trim())
      .filter((segment) => segment !== "");
    return segments.length > 0 ? segments : undefined;
  },
  // `.optional()` INSIDE: garbage collapses to "no printed label" (path
  // absent) instead of failing the whole page. An outer .optional() would
  // let the inner z.array fail on undefined.
  z.array(z.string()).optional(),
);

/** Numeric-looking answer strings ("42") coerce to numbers (v2 semantics). */
const answerValueSchema = z.preprocess(
  (value) => {
    if (value === "null") return undefined;
    return typeof value === "string"
      ? /^[+-]?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/.test(value.trim())
        ? Number(value.trim())
        : value
      : value;
  },
  z.union([z.string(), z.number()]).optional(),
);

/**
 * A text block — content transcribed verbatim. Stage 1 makes NO RESOLVED figure
 * judgement: which figure belongs where, how many there are and whether one is
 * missing are entirely stage 2's job. Stage 1 only screens for POSSIBILITY
 * (`canNeedFigure`, below).
 */
const textBlockSchema = z.object({
  text: z
    .preprocess((value) => (value == null ? "" : value), z.string())
    .optional(),
});

/**
 * Cheap POSSIBILITY screen — NOT a verdict. `true` when the block has ANY
 * chance of needing a figure (it references/describes/assumes a drawing, its
 * options differ only by data a drawing would supply, or it prints no words at
 * all because it is figure-only); `false` only when the block is certainly
 * self-contained. Stage 2 receives just the flagged blocks
 * (utils.collectStage2Entities) and makes the real decision.
 *
 * Absent → `true`: a non-compliant response must not silently hide a block
 * from figure analysis.
 */
const canNeedFigureSchema = booleanSchema
  .nullish()
  .transform((value) => value ?? true);

const questionSchema = textBlockSchema.extend({
  marks: numberSchema,
  subject: subjectSchema,
  /** Any chance this question needs a figure? Stage-2 input filter. */
  canNeedFigure: canNeedFigureSchema,
});

const solutionSchema = textBlockSchema.extend({
  marks: numberSchema,
  subject: subjectSchema,
  /** Any chance this solution needs a figure? Stage-2 input filter. */
  canNeedFigure: canNeedFigureSchema,
  // Final solution value if possible.
  answerValue: answerValueSchema.optional(),
});

const passageSchema = z.object({
  text: z.string(),
  /** Printed label chain of the first question the passage covers. */
  startQuestionPath: z.array(z.string()).optional(),
  /** Printed label chain of the last question the passage covers. */
  endQuestionPath: z.array(z.string()).optional(),
});

/** Canonical option slots. An MCQ block prints at most four options. */
export const OPTION_SLOTS = ["A", "B", "C", "D"] as const;

const ROMAN_OPTION_LABELS: Record<string, number> = {
  i: 0,
  ii: 1,
  iii: 2,
  iv: 3,
};

/**
 * Reads an option's PRINTED marker and returns its canonical slot index, or
 * null when the marker does not identify one. Accepted, after stripping
 * brackets/dots and lowercasing: `a`..`d`, `1`..`4`, `i`..`iv`.
 *
 * The printed marker is the option's identity across a page break: a page that
 * prints only "(d)" contributes slot D, whatever its position on the page.
 */
export function optionLabelIndex(label: unknown): number | null {
  if (typeof label !== "string") return null;
  const normalized = label
    .trim()
    .toLowerCase()
    .replace(/^[\(\[]+|[\).\]:]+$/g, "")
    .trim();
  if (normalized.length === 0) return null;
  if (/^[a-d]$/.test(normalized)) return normalized.charCodeAt(0) - 97;
  if (/^[1-4]$/.test(normalized)) return Number(normalized) - 1;
  if (normalized in ROMAN_OPTION_LABELS) return ROMAN_OPTION_LABELS[normalized];
  return null;
}

/**
 * OPTIONS — an ORDERED list of what the page actually prints, each entry with
 * its printed marker (or null when it prints none).
 *
 * The model never pads the list to four and never invents a missing option:
 * three options on this page with the fourth on the next page is normal, and a
 * single unlabelled option continuing a block is normal. This preprocess turns
 * the list into the canonical A-D slots the rest of the pipeline uses:
 *   1. an entry whose printed marker identifies a slot takes THAT slot (so a
 *      lone "(d)" continuation is D, not A);
 *   2. the remaining entries fill the lowest free slots in printed order;
 *   3. anything beyond four slots is dropped with a warning.
 *
 * A legacy letter-keyed object (older cached pages, hand-built fixtures) is
 * still accepted and normalized the same way.
 */
function normalizeOptionsInput(value: unknown): unknown {
  if (value == null) return undefined;
  if (!Array.isArray(value)) return optionsSchemaPreprocessCb(value);

  const entries = value.map((entry) =>
    typeof entry === "string" ? { label: null, text: entry } : entry,
  );
  const slots: Array<unknown> = [undefined, undefined, undefined, undefined];
  const positional: unknown[] = [];

  for (const entry of entries) {
    const record =
      entry && typeof entry === "object" && !Array.isArray(entry)
        ? (entry as Record<string, unknown>)
        : null;
    const index = optionLabelIndex(record?.label);
    if (index !== null && slots[index] === undefined) {
      slots[index] = entry;
    } else {
      positional.push(entry);
    }
  }

  for (const entry of positional) {
    const free = slots.findIndex((slot) => slot === undefined);
    if (free === -1) {
      console.warn(
        "[v3-ocr] More than four options printed on one entity; ignoring the extras.",
      );
      break;
    }
    slots[free] = entry;
  }

  return { A: slots[0], B: slots[1], C: slots[2], D: slots[3] };
}

const optionsSchema = z.preprocess(
  normalizeOptionsInput,
  z.object({
    A: textBlockSchema.optional(),
    B: textBlockSchema.optional(),
    C: textBlockSchema.optional(),
    D: textBlockSchema.optional(),
  }),
);

/** Issue list: null/absent collapses to [] and duplicates are removed. */
const issuesSchema = z
  .array(entityIssueSchema)
  .nullish()
  .transform((value) => Array.from(new Set(value ?? [])));

/**
 * WHAT the page-top fragment PHYSICALLY continues.
 *
 * This is NOT a content kind — the content fields already say what was
 * transcribed. It answers the one question the content cannot: did the page
 * break inside a single element's sentence, or between whole elements?
 *
 * The stitcher needs that distinction because the two look identical after
 * option normalisation: an unlabelled option on the next page may be the
 * REMAINDER of the previous option's text (`option-text`) or a NEW option of
 * the same question (`more-options`). Guessing wrong either overwrites a
 * printed option or loses the tail of one.
 */
export const CONTINUATION_KINDS = [
  "question-text",
  "solution-text",
  "option-text",
  "more-options",
  "answer-row",
  "passage",
] as const;

export type ContinuationKind = (typeof CONTINUATION_KINDS)[number];

/** Common non-canonical spellings a model produces for a continuation. */
const CONTINUATION_KIND_ALIASES: Record<string, ContinuationKind> = {
  question: "question-text",
  "question text": "question-text",
  stem: "question-text",
  "question stem": "question-text",
  solution: "solution-text",
  "solution text": "solution-text",
  working: "solution-text",
  option: "option-text",
  "option text": "option-text",
  "option tail": "option-text",
  options: "more-options",
  "more options": "more-options",
  "next options": "more-options",
  answer: "answer-row",
  "answer row": "answer-row",
  "answer key": "answer-row",
  table: "answer-row",
};

/**
 * Tolerant by design: garbage/absent collapses to undefined and the stitcher
 * falls back to content-derived placement, so a non-compliant page is still
 * parsed instead of failing.
 */
export const continuationKindSchema = z.preprocess((value) => {
  if (typeof value !== "string") return undefined;
  const spaced = value.trim().toLowerCase().replace(/[_-]+/g, " ");
  const dashed = spaced.replace(/\s+/g, "-");
  if ((CONTINUATION_KINDS as readonly string[]).includes(dashed)) {
    return dashed;
  }
  return CONTINUATION_KIND_ALIASES[spaced];
}, z.enum(CONTINUATION_KINDS).optional());

/**
 * One page-boundary FRAGMENT: exactly the entity shape minus `path`.
 *
 * The fragment's CONTENT TYPE is declared by which content field(s) are
 * populated (question / solution / options / answerKey / passage) — there is no
 * separate content-kind flag, so a kind/fields mismatch is impossible.
 * `continues` is not a content kind: it declares what the page break cut, which
 * is what lets the stitcher bind the fragment instead of guessing.
 *
 * Content printed at a page edge (a cut entity) lives here, never in
 * `entities`. Stage 1 records content and any content issues it can see
 * (`issues`); it makes NO figure verdict — stage 2 decides figures from the
 * page image.
 */
export const fragmentSchema = z.object({
  passage: passageSchema.optional(),
  question: questionSchema.optional(),
  solution: solutionSchema.optional(),
  options: optionsSchema.optional(),
  answerKey: answerKeySchema,
  /** What the page break cut. Only the page-top continuation carries it. */
  continues: continuationKindSchema,
  /** Content issues observed while transcribing this entity. */
  issues: issuesSchema,
});

/**
 * One stage-1 entity. NOTE: content-less entities (question/solution/
 * options/answerKey/passage all null — e.g. a bare path marker) are NOT
 * rejected here; they are dropped (and logged) in the `entities` transform
 * of `pageSchema` / in `normalizePartialPage`, because a page that happens
 * to print only unextractable markers must not fail extraction.
 */
export const entitySchema = fragmentSchema
  .extend({
    path: pathSchema,
  })
  // `continues` describes a CUT, so it belongs to the page-top continuation
  // only: a labelled entity starts content instead of continuing it. Dropping
  // it here keeps one meaning per field.
  .omit({ continues: true });

const pageSectionsSchema = z.object({
  label: z.string(),
  /** Printed label chain where the section's question range begins. */
  startPath: pathSchema,
  /** Printed label chain where the section's question range ends. */
  endPath: pathSchema,
  /** True when the section's range continues a section from the previous page. */
  continuesPathFromPrevious: booleanSchema.optional(),
  eachMarks: numberSchema,
});

/**
 * The printed path of a page-boundary reference, EXACTLY as printed —
 * never inferred. "null"/""/null/garbage all collapse to null (no anchor).
 */
const refPathSchema = z.preprocess(
  (value) => {
    if (value == null || value === "null" || value === "") return null;
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed === "" ? null : [trimmed];
    }
    if (!Array.isArray(value)) return null;
    const segments = value
      .filter((segment) => segment != null)
      .map((segment) => String(segment).trim())
      .filter((segment) => segment !== "");
    return segments.length > 0 ? segments : null;
  },
  z.array(z.string()).nullish().transform((value) => value ?? null),
);

/** True when a fragment actually carries extracted content. */
export function fragmentHasContent(
  fragment: PartialFragment | null | undefined,
): boolean {
  return Boolean(
    fragment &&
      (fragment.passage ||
        fragment.question ||
        fragment.solution ||
        fragment.options ||
        fragment.answerKey),
  );
}

/**
 * PAGE-TOP boundary.
 *
 * `cutoff` = the page opens mid-content. `firstLabelPath` is the label printed
 * at the top, or null when none is printed.
 *
 * `continuation` carries the content that continues from the previous page
 * when NO label was re-printed for it: exactly the entity shape minus `path`,
 * so it can hold a question stem, a solution body, the tail of an option list,
 * an answer row or a passage. Content at the page top that DOES re-print its
 * label is an ordinary entity in `entities` under that path.
 *
 * Continuation content is deliberately not an entity: it has no identity of
 * its own (its path lives on the previous page), and keeping it out of the
 * entity list is what makes the stitcher's join explicit instead of
 * positional.
 */
export const pageTopSchema = z.object({
  cutoff: booleanSchema.nullish().transform((value) => value ?? false),
  firstLabelPath: refPathSchema,
  continuation: fragmentSchema
    .nullish()
    .transform((value) => (fragmentHasContent(value) ? value : null)),
});

/**
 * PAGE-BOTTOM boundary. `lastLabelPath` = printed path of the last entity;
 * `lastPieceCutOff` = the page stops mid-entity and the next page continues it.
 */
export const pageBottomSchema = z.object({
  lastLabelPath: refPathSchema,
  lastPieceCutOff: booleanSchema.nullish().transform((value) => value ?? false),
});

/**
 * PAGE EDGE CHECK — an explicit, edge-ONLY reading emitted by the same stage-1
 * call that transcribes the page (it used to be a separate image-only "page
 * hints" function).
 *
 * It deliberately re-states `top.cutoff` / `bottom.lastPieceCutOff` as its own
 * two answers, because the stitcher compares the two reports: a page whose
 * transcription says "continues the previous page" while its edge check says
 * otherwise gets a `boundary-hint-disagreement` issue. Hints CORROBORATE —
 * they never override the boundary (see stitch/profile.ts).
 */
export const HINT_CONFIDENCE = ["low", "medium", "high"] as const;

/** Case-tolerant, and never fatal: garbage/absent confidence degrades to "low". */
export const hintConfidenceSchema = z.preprocess(
  (value) => (typeof value === "string" ? value.trim().toLowerCase() : value),
  z.enum(HINT_CONFIDENCE).optional().catch("low"),
);

export const pageEdgeCheckSchema = z
  .object({
    topContinuesPrevious: booleanSchema
      .nullish()
      .transform((value) => value ?? false),
    bottomIsCut: booleanSchema.nullish().transform((value) => value ?? false),
    confidence: hintConfidenceSchema,
  })
  .nullish()
  .transform((value) => value ?? undefined);

// ---------------------------------------------------------------------------
// PAGE META — layout + reading order, decided BEFORE any extraction
// ---------------------------------------------------------------------------

/**
 * The physical shapes a page can print. Kept coarse on purpose: the model only
 * has to commit to how the page is meant to be READ, not to describe it.
 */
export const PAGE_LAYOUTS = [
  "single-column",
  "two-column",
  "multi-column",
  "table",
  "mixed",
] as const;

export type PageLayout = (typeof PAGE_LAYOUTS)[number];

/** Common non-canonical spellings a model produces for a layout. */
const LAYOUT_ALIASES: Record<string, PageLayout> = {
  single: "single-column",
  "single column": "single-column",
  "one column": "single-column",
  "1 column": "single-column",
  "two column": "two-column",
  "2 column": "two-column",
  "2-column": "two-column",
  double: "two-column",
  "two column layout": "two-column",
  "three column": "multi-column",
  "3 column": "multi-column",
  "3-column": "multi-column",
  "four column": "multi-column",
  "multi column": "multi-column",
  grid: "table",
  "answer key": "table",
  "answer-key": "table",
  "one column with a table": "mixed",
};

/** Never fatal: an unrecognizable layout degrades to the commonest one. */
function normalizeLayout(value: unknown): PageLayout {
  if (typeof value !== "string") return "single-column";
  const key = value.trim().toLowerCase().replace(/[_-]+/g, " ");
  const dashed = key.replace(/\s+/g, "-");
  if ((PAGE_LAYOUTS as readonly string[]).includes(dashed)) {
    return dashed as PageLayout;
  }
  return LAYOUT_ALIASES[key] ?? LAYOUT_ALIASES[dashed] ?? "single-column";
}

const columnCountSchema = z.preprocess(
  (value) => {
    if (typeof value === "number" && Number.isFinite(value)) {
      return Math.trunc(value);
    }
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value.trim());
      if (Number.isFinite(parsed)) return Math.trunc(parsed);
    }
    return value;
  },
  z.number().int().min(1).max(4).catch(1),
);

const readingOrderSchema = z.preprocess(
  (value) => {
    if (value == null) return [];
    const list = Array.isArray(value) ? value : [value];
    return list
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .slice(0, 12);
  },
  z.array(z.string()),
);

/**
 * PAGE META — the model's layout decision, emitted FIRST.
 *
 * Stage 1 used to read a page straight into entities, which made reading order
 * an implicit guess: a two-column page invites interleaving the columns line by
 * line, and a table invites reading across rows that belong to different
 * questions. Committing to the layout and to an explicit `readingOrder` before
 * transcribing makes that order a stated decision the extraction must follow
 * (and a value downstream can log and diff) instead of a hidden assumption.
 *
 * Tolerant by design: a missing/null/garbage value degrades to the default
 * single-column, no-regions reading so a non-compliant page is still parsed.
 */
export const pageMetaSchema = z.preprocess(
  (value) =>
    value && typeof value === "object" && !Array.isArray(value) ? value : {},
  z.object({
    layout: z.preprocess(normalizeLayout, z.enum(PAGE_LAYOUTS)),
    columnCount: columnCountSchema,
    /** Regions/bands of the page in the exact order they must be read. */
    readingOrder: readingOrderSchema,
  }),
);

export const pageSchema = z
  .object({
    // The layout + reading order, decided before any extraction.
    pageMeta: pageMetaSchema,
    // page no printed on the page.
    pageNo: numberSchema,
    isRelevant: booleanSchema,
    pageKind: pageKindSchema,
    /** True if any diagram, figure, graph, or visual illustration is present on the page (never null). */
    hasAnyFigure: booleanSchema,
    /** Page TOP edge: does it continue content, what label is printed, and
     *  the pathless content itself when the label was not repeated. */
    top: pageTopSchema.nullish().transform(
      (value) => value ?? { cutoff: false, firstLabelPath: null, continuation: null },
    ),
    /** Page BOTTOM edge: last printed path, and whether it is cut. */
    bottom: pageBottomSchema.nullish().transform(
      (value) => value ?? { lastLabelPath: null, lastPieceCutOff: false },
    ),
    /** Edge-only re-read emitted beside the transcription (optional). */
    edgeCheck: pageEdgeCheckSchema,
    sections: z
      .array(pageSectionsSchema)
      .nullish()
      .transform((value) => value ?? undefined),
    entities: z
      // Null array items are dropped, not rejected: a page whose entities
      // are all null is an empty page (logged upstream in
      // normalizePartialPage), never a validation failure.
      .array(entitySchema.nullable())
      .nullish()
      .transform((value) =>
        (value ?? []).filter(
          (entity): entity is z.infer<typeof entitySchema> =>
            entity != null &&
            // Content-less entities (question/solution/options/answerKey/
            // passage all null — e.g. a bare path marker) are model noise:
            // dropped + logged upstream, never a page failure.
            !!(
              entity.passage ||
              entity.question ||
              entity.solution ||
              entity.options ||
              entity.answerKey
            ),
        ),
      ),
  })
  .strict();

// ---------------------------------------------------------------------------
// STAGE 2 — bounding boxes keyed by path
// ---------------------------------------------------------------------------

/**
 * Native Gemini grounding convention: boxes are emitted as INTEGER
 * coordinates on a 0-1000 grid.
 *
 * Scale classification and repair happen in the parse utilities
 * (rescaleNativeGroundingBoxes / repairStage2ItemScale).
 *
 * The transform fixes swapped min/max orientation,
 * which stray grounding outputs occasionally produce.
 */
const stage2BBoxCoordSchema = z.coerce.number();

export const stage2BoundingBoxSchema = z
  .object({
    xMin: stage2BBoxCoordSchema,
    yMin: stage2BBoxCoordSchema,
    xMax: stage2BBoxCoordSchema,
    yMax: stage2BBoxCoordSchema,
  })
  .transform(({ xMin, yMin, xMax, yMax }) => ({
    xMin: Math.min(xMin, xMax),
    xMax: Math.max(xMin, xMax),
    yMin: Math.min(yMin, yMax),
    yMax: Math.max(yMin, yMax),
  }));

export const stage2OptionFiguresSchema = z.preprocess(
  optionsSchemaPreprocessCb,
  z.object({
    A: stage2BoundingBoxSchema.nullish().transform((v) => v ?? undefined),
    B: stage2BoundingBoxSchema.nullish().transform((v) => v ?? undefined),
    C: stage2BoundingBoxSchema.nullish().transform((v) => v ?? undefined),
    D: stage2BoundingBoxSchema.nullish().transform((v) => v ?? undefined),
  }),
);

/**
 * One diagram stage 2 localized for a block, tagged with the part it belongs
 * to. The tag lives ON the figure: stage 2 states "this box is the question's
 * diagram" or "it is the solution's" once per box, instead of routing each box
 * into one of two parallel arrays where a slip silently mis-attaches a diagram.
 */
export const stage2FigureSchema = z.object({
  kind: z.enum(["question", "solution"]),
  boundingBox: stage2BoundingBoxSchema,
});

/** Path null/omitted = the unlabeled continuation entity. */
export const stage2ItemSchema = z.object({
  // Same coercion as stage 1 so echo paths survive number/null/empty issues
  // and stay bindable by pathKey.
  path: pathSchema,
  /**
   * ONE ordered list of the diagrams found for this block, each carrying its
   * own part. A box can therefore only ever bind to the question or solution
   * its `kind` names.
   */
  figures: z
    .array(stage2FigureSchema)
    .nullish()
    .transform((value) => value ?? []),
  optionFigures: stage2OptionFiguresSchema
    .nullish()
    .transform((value) => value ?? undefined),
  /**
   * Stage 2's verdict on whether this entity's content requires a figure.
   * Stage 1 makes NO figure judgement — this is the single decision point
   * in the pipeline. `false` means the entity needs no figure: any boxes it
   * still reported are contradictory output and are dropped downstream.
   */
  needsFigure: booleanSchema
    .nullish()
    .transform((value) => value ?? undefined),
  /**
   * True when stage 2 read the entity's question/option text and found NO
   * diagram on the page that actually corresponds to it. Drives the
   * `figure_unresolved` failure reason downstream (distinct from a stray
   * missing box).
   */
  noMatchingFigure: booleanSchema
    .nullish()
    .transform((value) => value ?? undefined),
  /**
   * Set ONLY AFTER a figure is found: when stage 2 localized at least one
   * box for this entity, a concise description of the diagram it sees —
   * its drawn objects, the labels printed inside it, and the data it
   * supplies. Stage 2 is the only stage that actually SEES the figure, so
   * this description is the durable record of it: figures are never re-sent
   * downstream, and the standalone rewrite pass reasons about them from
   * this text instead. It must NEVER be reconstructed from the entity's
   * text alone — no figure found, no description (null).
   */
  figureDescription: z.preprocess(nullableToUndefined, z.string().optional()),
});

export const stage2RootSchema = z.object({
  items: z
    .array(stage2ItemSchema)
    .nullish()
    .transform((value) => value ?? []),
});

// ---------------------------------------------------------------------------
// Exported_TYPES
// ---------------------------------------------------------------------------

export type PartialTextBlock = z.infer<typeof textBlockSchema>;
export type PartialQuestion = z.infer<typeof questionSchema>;
export type PartialSolution = z.infer<typeof solutionSchema>;
export type PartialPassage = z.infer<typeof passageSchema>;
export type PartialOptions = z.infer<typeof optionsSchema>;
export type PartialFragment = z.infer<typeof fragmentSchema>;
export type PartialEntity = z.infer<typeof entitySchema>;
export type PartialPageSection = z.infer<typeof pageSectionsSchema>;
export type PartialPageEdgeCheck = z.infer<typeof pageEdgeCheckSchema>;
export type PartialPageMeta = z.infer<typeof pageMetaSchema>;
export type { ContinuationKind as PartialContinuationKind };
export type PartialPageParseResult = z.infer<typeof pageSchema>;

export type Stage2BoundingBox = z.infer<typeof stage2BoundingBoxSchema>;
export type Stage2OptionFigures = z.infer<typeof stage2OptionFiguresSchema>;
export type Stage2Figure = z.infer<typeof stage2FigureSchema>;
export type Stage2Item = z.infer<typeof stage2ItemSchema>;
export type Stage2BoundingBoxResult = z.infer<typeof stage2RootSchema>;


// JSON schema for structured output.

const nullableString = { type: ["string", "null"] } as const;
const nullableNumber = { type: ["number", "null"] } as const;
const nullableInteger = { type: ["integer", "null"] } as const;

const textBlockJsonSchema = {
  type: ["object", "null"],
  properties: {
    text: {
      ...nullableString,
      description:
        'Printed option text including math/LaTeX, WITHOUT the option label ("(a)", "A."). Null when the option prints no text at all (e.g. a diagram-only option) — stage 2 finds and assigns any diagram.',
    },
  },
  required: ["text"],
  additionalProperties: false,
} as const;

const questionAndSolutionJsonSchema = {
  type: ["object", "null"],
  properties: {
    text: {
      ...nullableString,
      description:
        'Verbatim content including math/LaTeX, but WITHOUT the entity\'s own printed label — the label chain lives in "path" and is never repeated inside the text (strip "4.", "Q.7", "(ii)", "Sol. 12:", "H&W 4.b" decorations). Empty string "" ONLY when the block is purely a figure. Never write "[see figure]" unless those words are literally printed. Transcribe the printed content faithfully with clean, render-ready LaTeX — do NOT decide whether a figure is needed; that analysis happens in a later stage.',
    },
    marks: {
      ...nullableNumber,
      description:
        "Marks printed on this individual question; null when not printed (section-level marks are assigned downstream).",
    },
    subject: {
      type: ["string", "null"],
      enum: [
        "maths",
        "physics",
        "chemistry",
        "grammar",
        "comprehension",
        "null",
      ],
      description:
        "Subject classification when determinable; null when not inferable. No difficulty is extracted anywhere.",
    },
    answerValue: {
      type: ["string", "number", "null"],
      description:
        "SOLUTION block only. The FINAL VALUE of the worked solution (subjective / numeric). Only when 100% confirmed correct from the printed derivation; never guessed; not for explanation-type answers. Used downstream to cross-check which option is correct.",
    },
    canNeedFigure: {
      type: "boolean",
      description:
        'POSSIBILITY screen, not a verdict: true when this block has ANY chance of needing a figure, false only when it is certainly self-contained. True for a text reference to a figure/diagram/graph/circuit; named drawn objects (triangle ABC, circle O, the shaded region); a quantity asked for whose value is printed nowhere; options differing only by data a drawing supplies; and for a block that prints no words at all (figure-only). False for self-contained text, grammar/comprehension content, and solutions that are pure algebra over printed data. When in doubt use true — false permanently hides the block from figure analysis, true only costs a closer look. Never true merely because a diagram sits beside the block (adjacency is zero evidence). A block whose issues include "missing_figure" must be true.',
    },
  },
  required: ["text", "marks", "subject", "canNeedFigure"],
  additionalProperties: false,
} as const;

const passageJsonSchema = {
  type: ["object", "null"],
  properties: {
    text: {
      type: "string",
      description: "The reading-passage content.",
    },
    startQuestionPath: {
      type: ["array", "null"],
      items: { type: "string" },
      description:
        'Printed label chain of the FIRST question the passage covers (["15"]); null when not determinable.',
    },
    endQuestionPath: {
      type: ["array", "null"],
      items: { type: "string" },
      description:
        'Printed label chain of the LAST question the passage covers (["16"]); null when not determinable.',
    },
  },
  required: ["text", "startQuestionPath", "endQuestionPath"],
  additionalProperties: false,
} as const;

const optionItemJsonSchema = {
  type: "object",
  properties: {
    label: {
      type: ["string", "null"],
      description:
        'The option\'s printed marker VERBATIM — "a.", "(B)", "1", "(iii)" — or null when the option prints no readable marker. Never invent a label for an unlabelled option.',
    },
    text: {
      type: ["string", "null"],
      description:
        'Printed option text including math/LaTeX, WITHOUT the label. Null when the option prints no text at all (a diagram-only option) — stage 2 finds and assigns any diagram.',
    },
  },
  required: ["label", "text"],
  additionalProperties: false,
} as const;

const optionsJsonSchema = {
  type: ["array", "null"],
  items: optionItemJsonSchema,
  description:
    "The options printed WITH this entity, in visual order — only what is actually printed here. Three options with the fourth on the next page is normal, and so is a single option continuing a block from the previous page: never pad the list to four and never invent a missing option. A page-split option list continues on the next page (see the PAGE BOUNDARIES contract).",
} as const;

const fragmentJsonSchema = {
  type: ["object", "null"],
  properties: {
    passage: passageJsonSchema,
    question: questionAndSolutionJsonSchema,
    solution: questionAndSolutionJsonSchema,
    options: optionsJsonSchema,
    answerKey: {
      type: ["string", "null"],
      enum: ["A", "B", "C", "D", "null"],
      description:
        "Printed MCQ answer key. Answer-ROW entities (key tables / standalone printed answers) carry only path + answerKey and/or solution.answerValue — never question/options content. Never set for a question entity unless the key is printed on it.",
    },
    issues: {
      type: "array",
      items: { type: "string", enum: ["missing_figure", "incomplete_text"] },
      description:
        'Content problems you can SEE for this entity. "missing_figure": the text needs a figure/diagram to be understood or answered, but none is present with the entity on this page. "incomplete_text": the text is cut off, starts mid-sentence, or visibly lacks context needed to understand it. Empty array when nothing is wrong; never omit.',
    },
  },
  required: [
    "passage",
    "question",
    "solution",
    "options",
    "answerKey",
    "issues",
  ],
  additionalProperties: false,
} as const;

const entityJsonSchema = {
  type: "object",
  properties: {
    path: {
      type: ["array", "null"],
      items: { type: "string" },
      description:
        'Printed label chain of the entity, VERBATIM (e.g. ["4","ii"]). NEVER inferred. Null ONLY for a passage entity (passages carry no printed label of their own) — every question/solution/option/answer-row entity here carries its printed path. Unlabelled page-top continuation content is NOT an entity: it belongs in "top.continuation". The path depth must MATCH the neighbouring entries of the same numbering stream: a solutions entry written "19.c <working>" between entries 18 and 20 has path ["19"] and answerKey "C" — the trailing single letter is the correct option, never a path segment.',
    },
    ...fragmentJsonSchema.properties,
  },
  required: ["path", ...fragmentJsonSchema.required],
  additionalProperties: false,
} as const;

const pageSectionsJsonSchema = {
  type: ["object", "null"],
  properties: {
    label: {
      type: "string",
      description:
        'The section\'s printed heading text, VERBATIM. Should always be something like "Group A", "Section C", "A1" or whatever is printed on the page that can identify the section. For a bare numeric annotation ("1x60=60"), the printed text itself is the label.',
    },
    startPath: {
      type: ["array", "null"],
      items: { type: "string" },
      description:
        "Printed label chain of the FIRST question the section covers (e.g. [\"4\"]). Fill when the section states where it begins or a numeric pattern fixes it (\"1x60=60\" -> [\"1\"]); null otherwise.",
    },
    endPath: {
      type: ["array", "null"],
      items: { type: "string" },
      description:
        "Printed label chain of the LAST question the section covers. STRICT: only when the end is explicitly stated (\"Q.4 to Q.20\") or exactly derivable from a printed numeric pattern (\"1x60=60\" -> [\"60\"]). NEVER guess from where the page's content stops or extend across pages. Null when the end is not stated.",
    },
    continuesPathFromPrevious: {
      type: "boolean",
      description:
        "True ONLY when this declaration continues a section from an earlier page (header repeats here, or prints \"(contd.)\"); then ONE object covers the whole continued range with the same label. False when the section starts fresh on this page.",
    },
    eachMarks: {
      ...nullableNumber,
      description:
        "Marks per question stated by the section: \"2 marks each\" -> 2, \"1x60=60\" -> 1, \"5x8=40\" -> 5. Null when not stated.",
    },
  },
  required: [
    "label",
    "startPath",
    "endPath",
    "continuesPathFromPrevious",
    "eachMarks",
  ],
  additionalProperties: false,
} as const;

const partialOCRRawJsonSchema = {
  type: "object",
  properties: {
    pageMeta: {
      type: "object",
      properties: {
        layout: {
          type: "string",
          enum: [...PAGE_LAYOUTS],
          description:
            'The page\'s printed layout, decided from the PAGE IMAGE BEFORE reading a single word: "single-column" (one continuous column), "two-column" (two columns split by a gutter), "multi-column" (three or more columns), "table" (the body is tabular — an answer-key grid, a marks table), "mixed" (columns plus a full-width band or an embedded table).',
        },
        columnCount: {
          type: "integer",
          minimum: 1,
          maximum: 4,
          description:
            "How many text columns the page body is divided into. 1 for a single continuous column and for a pure table.",
        },
        readingOrder: {
          type: "array",
          items: { type: "string" },
          description:
            'The regions/bands of this page IN THE EXACT ORDER you will read them, e.g. ["top header", "left column", "right column", "answer-key table"] (1-8 short entries). Decide this from the layout, then read and emit entities in exactly this order — a column is read top-to-bottom to its end BEFORE the next column starts, and a table row by row.',
        },
      },
      required: ["layout", "columnCount", "readingOrder"],
      additionalProperties: false,
      description:
        "ALWAYS the FIRST field you fill. Before transcribing anything, look at the page as a layout and commit to how it is read: its column structure and the order of its regions. Every entity you emit afterwards must follow this order, so multi-column and tabular pages can never be interleaved. Emit this object on EVERY page, including blank/other pages (single-column, 1, [] when the page has no content).",
    },
    pageNo: {
      ...nullableInteger,
      description: "Page number printed on the page, or null when not present.",
    },
    isRelevant: {
      type: "boolean",
      description:
        "False ONLY for blank / instruction-only / header-only pages (then entities is null or []). Every content page is true.",
    },
    hasAnyFigure: {
      type: "boolean",
      description:
        "ALWAYS a real boolean (true or false, NEVER null). True if ANY figure, diagram, graph, circuit, geometric drawing, or visual illustration is present anywhere on this page; false if the page contains text/equations only.",
    },
    top: {
      type: "object",
      properties: {
        cutoff: {
          type: "boolean",
          description:
            "True when this page OPENS mid-content: the top of the page continues something from the previous page. False when the page starts cleanly (a fresh entity, a section header, or a header/cover). The continuation's content still goes in `entities` (as the FIRST entity), never anywhere else.",
        },
        firstLabelPath: {
          type: ["array", "null"],
          items: { type: "string" },
          description:
            'Printed label chain visible at the page TOP, VERBATIM (e.g. ["4"]). When cutoff is true and the printer repeated the entity label, echo it here and put it on that first entity\'s "path" too. Null when no label is printed at the top (unlabelled continuation) or the page has no labelled content.',
        },
        continuation: {
          type: ["object", "null"],
          properties: {
            continues: {
              type: "string",
              enum: [...CONTINUATION_KINDS],
              description:
                'WHAT the page break cut — the one thing the content cannot say by itself. "question-text": the remainder of a question stem sentence. "solution-text": the remainder of a solution body. "option-text": the remainder of ONE option\'s text whose marker was printed on the previous page (a single, often unlabelled option that starts mid-sentence). "more-options": further WHOLE options of the same question (each entry is a complete option, printed markers or not). "answer-row": an answer-key row/table split by the break. "passage": the remainder of a reading passage. Judge it from the visible text: a fragment that starts mid-sentence continues that element; a fragment that starts a new element continues the series.',
            },
            ...fragmentJsonSchema.properties,
          },
          required: ["continues", ...fragmentJsonSchema.required],
          additionalProperties: false,
          description:
            'Content at the page TOP that continues an entity from the previous page AND re-prints NO label: the same shape as one entity without "path", plus "continues". Transcribe everything visible there — question stem, solution body, the tail of an option list (labels included when printed), answer row, or passage — exactly as printed. It is NOT an entity: never repeat it in "entities", and never put it here when the printer DID repeat the label (then it is an ordinary entity under that path).',
        },
      },
      required: ["cutoff", "firstLabelPath", "continuation"],
      additionalProperties: false,
    },
    bottom: {
      type: "object",
      properties: {
        lastLabelPath: {
          type: ["array", "null"],
          items: { type: "string" },
          description:
            "Printed path of the page's LAST entity, VERBATIM (same PATH rules as entities). Null only when that entity has no printed path of its own (a passage) or the page prints no entities.",
        },
        lastPieceCutOff: {
          type: "boolean",
          description:
            "True when the page stops MID-ENTITY: the last piece is cut off and continues on the next page. That cut entity is the LAST entry in `entities`, under its printed path when it has one. False when the page's last entity is complete.",
        },
      },
      required: ["lastLabelPath", "lastPieceCutOff"],
      additionalProperties: false,
    },
    edgeCheck: {
      type: ["object", "null"],
      properties: {
        topContinuesPrevious: {
          type: "boolean",
          description:
            "Edge-only re-read: true when the content at the very TOP of the page continues something begun on the previous page (an opening sentence that starts mid-thought, a list/table/diagram that is clearly the tail of one begun earlier, a solution body whose question is not on this page). False when the page opens with a fresh labelled item, a section header, a page header, or otherwise starts cleanly.",
        },
        bottomIsCut: {
          type: "boolean",
          description:
            "Edge-only re-read: true when the page's content stops mid-item at the BOTTOM edge (a sentence breaks off, an equation/option list is unfinished, the last question visibly continues). False when the last item on the page looks complete, even if the page is full.",
        },
        confidence: {
          type: ["string", "null"],
          enum: [...HINT_CONFIDENCE, "null"],
          description:
            'Your confidence in BOTH edge answers together: "low" | "medium" | "high". Use "low" when the edge content is ambiguous — a missing closing punctuation mark is weak evidence. Never judge from page numbers or headers alone.',
        },
      },
      required: ["topContinuesPrevious", "bottomIsCut", "confidence"],
      additionalProperties: false,
    },
    pageKind: {
      type: ["array", "null"],
      items: {
        type: "string",
        enum: [...PAGE_KINDS, "null"],
      },
      description:
        'The PAGE classification, decided BEFORE extracting anything, as an ARRAY because one page can print several layouts. "questions": question stems/options (no worked solutions). "solutions": worked answers — may re-print the stem but owns no options. "answer_key": serials plus correct letter/value only. "other": formula sheet, passage-only, cover, instructions, anything else. Never describes one entity. At least one value required when present.',
    },
    sections: {
      type: ["array", "null"],
      items: pageSectionsJsonSchema,
      description:
        "One object per section header / range annotation printed on THIS page, in printed order; null when the page declares none.",
    },
    entities: {
      type: ["array", "null"],
      items: entityJsonSchema,
      description:
        "Every labelled question, solution, passage, and answer-row extracted from THIS page, in reading order. Content-less entities (all fields null) must not be emitted at all. Content cut at the page BOTTOM is the LAST entity here (even if its text stops mid-sentence). Content at the page TOP goes here ONLY when its label is re-printed (then it carries that path); unlabelled continuation content belongs in \"top.continuation\" and is never repeated here. At most ONE entity is cut per boundary.",
    },
  },
  required: [
    "pageMeta",
    "pageNo",
    "isRelevant",
    "hasAnyFigure",
    "pageKind",
    "top",
    "bottom",
    "edgeCheck",
    "sections",
    "entities",
  ],
  additionalProperties: false,
} as const;

const stage2BoundingBoxJsonSchema = {
  type: ["object", "null"],
  properties: {
    xMin: {
      type: "integer",
      minimum: 0,
      maximum: 1000,
      description:
        "Native grounding grid scaled to the FULL page (origin top-left). Two-column pages measure x across the whole width (left column ≈ 0..500).",
    },
    yMin: { type: "integer", minimum: 0, maximum: 1000 },
    xMax: { type: "integer", minimum: 0, maximum: 1000 },
    yMax: { type: "integer", minimum: 0, maximum: 1000 },
  },
  required: ["xMin", "yMin", "xMax", "yMax"],
  additionalProperties: false,
} as const;

const stage2OptionFiguresJsonSchema = {
  type: ["object", "null"],
  properties: {
    A: stage2BoundingBoxJsonSchema,
    B: stage2BoundingBoxJsonSchema,
    C: stage2BoundingBoxJsonSchema,
    D: stage2BoundingBoxJsonSchema,
  },
  required: ["A", "B", "C", "D"],
  additionalProperties: false,
} as const;

const stage2ItemJsonSchema = {
  type: "object",
  properties: {
    path: {
      type: ["array", "null"],
      items: { type: "string" },
      description:
        'The supplied block\'s printed label chain, echoed VERBATIM (same labels, form and order): e.g. ["4","ii"]. Copy it from the supplied block list — never re-derive it from the page image. Null for the unlabeled continuation block at the page top. Exactly one item per supplied block.',
    },
    figures: {
      type: ["array", "null"],
      items: {
        type: "object",
        properties: {
          kind: {
            type: "string",
            enum: ["question", "solution"],
            description:
              '"question" when the box is a diagram of the entity\'s question stem, "solution" when it is a diagram of the entity\'s solution block. Judge each part independently: a stem may need a figure while its algebraic solution does not, and vice versa.',
          },
          boundingBox: stage2BoundingBoxJsonSchema,
        },
        required: ["kind", "boundingBox"],
        additionalProperties: false,
      },
      description:
        "ONE entry per separate diagram belonging to this block, each tagged with the part it belongs to. Use the supplied question/solution text to judge need (explicit figure references, named drawn objects, data only a drawing supplies), then localize a diagram that matches its specified labels/shape/values. Empty array when no supplied part needs a figure or the diagram is not on THIS page (e.g. it sits on the other page of a split entity). Report every scattered piece that belongs to a part as its own entry with the same kind.",
    },
    optionFigures: {
      ...stage2OptionFiguresJsonSchema,
      description:
        'ONE box per option whose printed content carries or requires its own diagram (keys "A".."D"); null for every option with no diagram. A diagram-only option has text null in stage 1 and its box belongs here.',
    },
    needsFigure: {
      type: ["boolean", "null"],
      description:
        "YOUR analysis verdict — does this block's content REQUIRE a figure to be understood/answered, or assume one exists? Decided from the block's own printed text, never from where diagrams sit. True evidence: explicit figure references (\"from the figure\", \"as shown\"); named drawn objects (\"triangle ABC\", \"the shaded region\"); missing data only a drawing supplies (the correct option cannot be determined from the printed text alone). False evidence: fully self-contained text; options derivable by algebra over printed data; a nearby diagram whose labels do not appear in this text (adjacency is ZERO evidence — that figure belongs to a neighboring question). FALSE means the block needs no figure: the figures array empty, noMatchingFigure false.",
    },
    noMatchingFigure: {
      type: ["boolean", "null"],
      description:
        "When needsFigure is true — set true after reading the supplied text and examining the whole page and finding NO diagram that genuinely corresponds. A diagram whose labels, shape/topology or printed values contradict what the text specifies does NOT correspond, and nor does a merely similar one: never extract it. Never guess boxes. False whenever a genuine match exists (and when needsFigure is false).",
    },
    figureDescription: {
      type: ["string", "null"],
      description:
        "ONLY after a figure is FOUND: set this ONLY when needsFigure is true AND you actually reported at least one box for the entity — then describe what you SEE inside the localized diagram (its drawn objects, the labels printed inside it such as triangle ABC, R1/R2, axis names, resistor values, and the data it supplies). NEVER write it from the question/solution text alone — before a figure is found there is nothing to describe, and a text-invented description would describe an imaginary diagram. Null when needsFigure is false, noMatchingFigure is true, or no boxes were reported.",
    },
  },
  required: [
    "path",
    "figures",
    "optionFigures",
    "needsFigure",
    "noMatchingFigure",
    "figureDescription",
  ],
  additionalProperties: false,
} as const;

const stage2BoundingBoxRootRawJsonSchema = {
  type: "object",
  properties: {
    items: {
      type: ["array", "null"],
      items: stage2ItemJsonSchema,
    },
  },
  required: ["items"],
  additionalProperties: false,
} as const;

// ---------------------------------------------------------------------------
// LLM structured-output OPTIONS (v2 semantics: the service receives the
// full { name, schema, strict } envelope, not the bare schema)
// ---------------------------------------------------------------------------

export const partialOCRJsonSchema: StructuredJsonOptions = {
  name: "partial_ocr",
  schema: partialOCRRawJsonSchema,
  strict: true,
};

export const stage2BoundingBoxRootJsonSchema: StructuredJsonOptions = {
  name: "stage2_bounding_boxes",
  schema: stage2BoundingBoxRootRawJsonSchema,
  strict: true,
};
