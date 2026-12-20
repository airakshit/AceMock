import { z } from "zod";
import type { StructuredJsonOptions } from "@/services/llm/base";


/**
 * PAGE KIND â€” the page-level classification the model emits before it extracts
 * entities. It is now an ARRAY because a single page can mix printed layouts
 * (e.g. a page that prints both question stems and worked solutions).
 * Allowed values: "questions" | "solutions" | "answer_key" | "other".
 * "mixed" and "front_matter" are removed â€” a questions+solutions page is
 * ["questions","solutions"] and a cover/instructions page is ["other"].
 *
 * It exists because solutions papers print `<serial><answerKey><working>`:
 * "1(a) 2(b) 4(a)" are answer keys, while "1(a) 1(b) 1(c)" are sub-question
 * labels. Deciding that per page â€” and normalizing the paths deterministically
 * afterwards (./page-kind) â€” is what keeps a solution's path identical to the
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
 * Per-entity TEXT issues stage 1 may report â€” the problems it can actually see
 * in the transcription, one code per content part:
 *
 *  - `missing_question_text`: the entity prints options / an answer key / a
 *    solution under a labelled question, but the stem itself is absent.
 *  - `incomplete_question_text`: the stem reads as cut off, starts or ends
 *    mid-sentence, or plainly lacks a premise (a mangled cross-page join).
 *  - `missing_solution_text` / `incomplete_solution_text`: the same two
 *    readings for the solution body.
 *  - `missing_option_text` / `incomplete_option_text`: the same two readings
 *    for an option (a printed marker with no readable text, or a sentence
 *    that stops mid-way).
 *
 * Figure problems are NOT stage-1 issues: stage 1 screens figures with
 * `canNeedFigure` and stage 2 decides them, writing `missing_figure` itself
 * (see mergeStage1AndStage2). The text codes survive to the post-stitch
 * context pass, which re-tries the ones it can repair.
 */
export const STAGE1_ISSUES = [
  "missing_question_text",
  "incomplete_question_text",
  "missing_solution_text",
  "incomplete_solution_text",
  "missing_option_text",
  "incomplete_option_text",
] as const;

export type Stage1Issue = (typeof STAGE1_ISSUES)[number];

/**
 * The internal issue union the merge and stitch stages use: the six stage-1
 * text codes plus `missing_figure`, which stage 2 writes when a required
 * figure was found nowhere on the page. There is no other code.
 */
export const ENTITY_ISSUES = [
  ...STAGE1_ISSUES,
  "missing_figure",
] as const;

export type EntityIssue = (typeof ENTITY_ISSUES)[number];

/** Question-text codes: the ones the context pass can rewrite. */
export const QUESTION_TEXT_ISSUES = [
  "missing_question_text",
  "incomplete_question_text",
] as const;

/** Common non-canonical spellings a model produces for an issue code. */
const ISSUE_ALIASES: Record<string, EntityIssue> = {
  missing_text: "missing_question_text",
  incomplete_question: "incomplete_question_text",
  missing_question: "missing_question_text",
  question_text_missing: "missing_question_text",
  question_text_incomplete: "incomplete_question_text",
  missing_solution: "missing_solution_text",
  solution_text_missing: "missing_solution_text",
  solution_text_incomplete: "incomplete_solution_text",
  missing_option: "missing_option_text",
  option_text_missing: "missing_option_text",
  option_text_incomplete: "incomplete_option_text",
};

/** Case/space tolerant, alias-aware, never fatal: unknown codes are dropped. */
export const entityIssueSchema = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const key = value.trim().toLowerCase().replace(/[\s_-]+/g, "_");
  if ((ENTITY_ISSUES as readonly string[]).includes(key)) return key;
  return ISSUE_ALIASES[key];
}, z.enum(ENTITY_ISSUES));

/**
 * The strict JSON schema expresses "absent" with the STRING "null" for
 * enum/number fields (and nullable types with JSON null). Map both â€” plus
 * empty strings â€” to undefined BEFORE the inner schema, so a schema-permitted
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

/**
 * Printed MCQ answer key -> canonical slot. Case- and decoration-insensitive
 * ("(b).", "option C", "Ans: d", "2"), and a garbled value degrades to
 * absent instead of failing the page.
 */
const answerKeySchema = z.preprocess(
  (value) => normalizeAnswerKey(nullableToUndefined(value)),
  answerKeyEnum.optional(),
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

/** Printed label chain â€” the verbatim path. Coercions (v2 semantics):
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
 * A text block â€” content transcribed verbatim. Stage 1 makes NO RESOLVED figure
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
 * Cheap POSSIBILITY screen â€” NOT a verdict. `true` when the block has ANY
 * chance of needing a figure (it references/describes/assumes a drawing, its
 * options differ only by data a drawing would supply, or it prints no words at
 * all because it is figure-only); `false` only when the block is certainly
 * self-contained. Stage 2 receives just the flagged blocks
 * (utils.collectStage2Entities) and makes the real decision.
 *
 * Absent â†’ `true`: a non-compliant response must not silently hide a block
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

/** Marker glyphs (bullets, boxes, dashes): a marker, but never a slot. */
const OPTION_BULLET_RE =
  /^[\u2022\u2023\u2043\u2219\u25aa\u25ab\u25cf\u25cb\u25a0\u25a1\u25e6\u25c6\u25c7\u25b6\u25ba\u2605\u2606*\-\u2013\u2014\u00b7\u2713\u2714\u2610\u2611\u2612]+$/u;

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
    .replace(/^option\s+/, "")
    .replace(/^[\(\[{\u25cb]+|[\])}.+:]+$/g, "")
    .trim();
  if (normalized.length === 0) return null;
  // A bullet / box / tick is a MARKER but not an identity: the option takes
  // the next positional slot, exactly like an unlabelled one.
  if (OPTION_BULLET_RE.test(label.trim())) return null;
  if (/^[a-d]$/.test(normalized)) return normalized.charCodeAt(0) - 97;
  if (/^[1-4]$/.test(normalized)) return Number(normalized) - 1;
  if (normalized in ROMAN_OPTION_LABELS) return ROMAN_OPTION_LABELS[normalized];
  return null;
}

/**
 * WHERE each printed option belongs in the canonical A-D order â€” the one
 * mapping the whole pipeline shares (page merge, stage-2 figure binding and
 * the stitcher).
 *
 * The rule is positional, never a hardcoded letter:
 *   1. an option whose PRINTED marker identifies a slot keeps THAT slot, so a
 *      lone "(d)" continuation is the fourth option and not the first;
 *   2. every other option (unlabelled, bulleted, boxed, or marked in a way this
 *      build does not recognise) fills the lowest free slot in printed order;
 *   3. an option beyond the fourth gets an index >= OPTION_SLOTS.length: it
 *      has no persisted slot and is carried for review, never dropped.
 *
 * Returns one slot index per input entry, in the same order.
 */
export function optionSlotIndexes(
  entries: ReadonlyArray<{ label?: string | null }> | null | undefined,
): number[] {
  const list = entries ?? [];
  const assigned = new Array<number>(list.length).fill(-1);
  const taken = new Set<number>();

  list.forEach((entry, index) => {
    const claimed = optionLabelIndex(entry.label);
    if (
      claimed !== null &&
      claimed < OPTION_SLOTS.length &&
      !taken.has(claimed)
    ) {
      taken.add(claimed);
      assigned[index] = claimed;
    }
  });

  let overflow = OPTION_SLOTS.length;
  list.forEach((_, index) => {
    if (assigned[index] !== -1) return;
    const free = OPTION_SLOTS.findIndex((__, slot) => !taken.has(slot));
    if (free === -1) {
      assigned[index] = overflow;
      overflow += 1;
      return;
    }
    taken.add(free);
    assigned[index] = free;
  });

  return assigned;
}

/** Canonical option slot type (see OPTION_SLOTS). */
export type OptionSlot = (typeof OPTION_SLOTS)[number];

/** Decoration around a printed option marker: brackets, dots, bullets, ticks. */
const LABEL_EDGE_RE =
  /^[\s()[\]{}<>"'.,:;!?\u2022\u2023\u2043\u2219\u25aa\u25ab\u25cf\u25cb\u25a0\u25a1\u25e6\u25c6\u25c7\u25b6\u25ba\u2605\u2606*\-\u2013\u2014\u00b7\u2713\u2714\u2610\u2611\u2612]+|[\s()[\]{}<>"'.,:;!?\u2022\u2023\u2043\u2219\u25aa\u25ab\u25cf\u25cb\u25a0\u25a1\u25e6\u25c6\u25c7\u25b6\u25ba\u2605\u2606*\-\u2013\u2014\u00b7]+$/gu;

/**
 * Cleans a printed option marker into a bare label.
 *
 * The label is identity evidence, not decoration: "(b)" / "b." / "B)" all mean
 * slot B, and a bullet, a check-box or a tick carries no identity at all. So
 * every wrapping symbol is stripped, the marker is trimmed and a single latin
 * letter is uppercased. A marker made only of symbols (a bullet, a box, a
 * dashed line) becomes null â€” the option is then placed by its printed order.
 */
export function cleanOptionLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let label = value.replace(/\s+/g, " ").trim();
  if (label === "") return null;
  // "Option (b)" / "Opt. b": the word is not part of the marker.
  label = label.replace(/^(?:option|opt)\b\.?\s*/i, "").trim();
  let previous: string;
  do {
    previous = label;
    label = label.replace(LABEL_EDGE_RE, "").trim();
  } while (label !== previous);
  // A marker made only of symbols carries no label.
  if (!/[\p{L}\p{N}]/u.test(label)) return null;
  // A letter marker is case-insensitive: store it uppercase.
  if (/^[a-d]$/i.test(label)) return label.toUpperCase();
  return label;
}

/**
 * Reads a printed MCQ answer key as its canonical slot.
 *
 * Case- and decoration-insensitive: "b", "(B).", "option C", "Ans: d" and the
 * numeric "2" all normalize here. Anything that names no slot returns
 * undefined, so a garbled key is dropped instead of failing the page.
 */
export function normalizeAnswerKey(value: unknown): OptionSlot | undefined {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 1 && value <= OPTION_SLOTS.length
      ? OPTION_SLOTS[value - 1]
      : undefined;
  }
  if (typeof value !== "string") return undefined;
  const raw = value.trim().toUpperCase();
  if (raw === "" || raw === "NULL") return undefined;
  // "N/A", "NA", "NIL", "NONE" and a lone dash print "no answer", not a slot.
  if (/^(?:N\/?A|NA|NIL|NONE|-+|\?+)$/.test(raw)) return undefined;
  const letter = raw.match(/(?:^|[^A-Z])([A-D])(?![A-Z])/);
  if (letter) return letter[1] as OptionSlot;
  // A printed numeric key ("2") maps by position, like a numeric marker.
  const digit = raw.match(/(?:^|[^0-9])([1-4])(?![0-9])/);
  if (digit) return OPTION_SLOTS[Number(digit[1]) - 1];
  return undefined;
}

/**
 * WHY an option was read as the correct answer â€” a small, fixed set of codes.
 *
 * The model states the reason on the option it marks isCorrect. The codes are
 * stable, so review and flags can filter on them, and a reason worded
 * differently still maps here (see normalizeOptionCorrectReason).
 */
export const OPTION_CORRECT_REASONS = [
  /** A printed answer key names this option (a key table, "Ans: b", "19.c"). */
  "printed-answer-key",
  /** A tick or check mark is printed against this option. */
  "printed-tick",
  /** The option's circle or box is filled or shaded. */
  "printed-filled-circle",
  /** Another direct printed mark: "Ans", an underline, a highlight, a cross. */
  "printed-answer-mark",
  /** The printed answer value equals this option's text. */
  "answer-value-match",
  /** The worked solution states this option's answer. */
  "solution-statement",
  /** No printed evidence was visible; the model judged it from the text. */
  "inferred",
] as const;

export type OptionCorrectReason = (typeof OPTION_CORRECT_REASONS)[number];

/**
 * Loose spellings the model may send, mapped to one enum code. A wording
 * difference must never lose the reason.
 */
const OPTION_CORRECT_REASON_ALIASES: Record<string, OptionCorrectReason> = {
  "answer-key": "printed-answer-key",
  answerkey: "printed-answer-key",
  key: "printed-answer-key",
  keyed: "printed-answer-key",
  "printed-key": "printed-answer-key",
  "key-mark": "printed-answer-key",
  tick: "printed-tick",
  "tick-mark": "printed-tick",
  ticked: "printed-tick",
  check: "printed-tick",
  "check-mark": "printed-tick",
  checkmark: "printed-tick",
  "check-marked": "printed-tick",
  filled: "printed-filled-circle",
  "filled-circle": "printed-filled-circle",
  "filled-bubble": "printed-filled-circle",
  "shaded-circle": "printed-filled-circle",
  shaded: "printed-filled-circle",
  shading: "printed-filled-circle",
  darkened: "printed-filled-circle",
  ans: "printed-answer-mark",
  "ans-mark": "printed-answer-mark",
  "answer-mark": "printed-answer-mark",
  marked: "printed-answer-mark",
  underline: "printed-answer-mark",
  underlined: "printed-answer-mark",
  highlight: "printed-answer-mark",
  highlighted: "printed-answer-mark",
  cross: "printed-answer-mark",
  crossed: "printed-answer-mark",
  circled: "printed-answer-mark",
  "answer-value": "answer-value-match",
  "value-match": "answer-value-match",
  "answer-value-matches": "answer-value-match",
  "text-match": "answer-value-match",
  "matches-answer": "answer-value-match",
  "matches-answer-value": "answer-value-match",
  solution: "solution-statement",
  "worked-solution": "solution-statement",
  "solution-text": "solution-statement",
  "solution-answer": "solution-statement",
  "stated-in-solution": "solution-statement",
  inferred: "inferred",
  "inferred-from-text": "inferred",
  guessed: "inferred",
  guess: "inferred",
  probable: "inferred",
};

/**
 * Reads the model's stated reason as an enum code. Case, spaces, underscores
 * and punctuation are ignored ("Filled Circle" -> "printed-filled-circle"),
 * and an unknown wording becomes undefined instead of failing the page.
 */
export function normalizeOptionCorrectReason(
  value: unknown,
): OptionCorrectReason | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim().toLowerCase();
  if (raw === "" || raw === "null" || raw === "none") return undefined;
  const code = raw
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if ((OPTION_CORRECT_REASONS as readonly string[]).includes(code)) {
    return code as OptionCorrectReason;
  }
  return OPTION_CORRECT_REASON_ALIASES[code];
}

/**
 * Puts persisted options on the A-D letters the database stores.
 *
 * Print order decides the letters, never the printed marker: a list that
 * survived as (A, C) after a lost option is saved as (A, B), and the correct
 * option is remapped with it so it still names the same option. The keyMap
 * result is the old-key -> new-key mapping for callers that hold data.
 *
 * It refuses to renumber when the printed key names no surviving option (key
 * D with options A and C): renumbering would put D's letter on a different
 * option. Then the letters stay as they are, the key keeps its printed
 * letter, and `unplacedKey` is returned so the caller can flag it.
 */
export function canonicalizeOptions<
  T extends { key: string; text: string | null; diagram: string | null },
>(
  options: ReadonlyArray<T>,
  correctOption: unknown,
): {
  options: T[];
  correctOption: string | null;
  keyMap: Record<string, OptionSlot>;
  /** Printed key that names no surviving option (renumbering was refused). */
  unplacedKey?: OptionSlot;
} {
  const printed = normalizeAnswerKey(correctOption);
  const kept = options.slice(0, OPTION_SLOTS.length);
  const keyMap: Record<string, OptionSlot> = {};
  kept.forEach((option, index) => {
    keyMap[option.key] = OPTION_SLOTS[index];
  });

  // SAFETY: the printed key names an option that did not survive here.
  // Renumbering would move that letter onto a DIFFERENT option, so the list
  // keeps its own letters and the key keeps its printed letter.
  if (printed && !(printed in keyMap)) {
    return {
      options: kept.map((option) => ({ ...option })),
      correctOption: printed,
      keyMap: {},
      unplacedKey: printed,
    };
  }

  const canonical: T[] = kept.map((option, index) => ({
    ...option,
    key: OPTION_SLOTS[index],
  }));
  return {
    options: canonical,
    correctOption: printed ? keyMap[printed] : null,
    keyMap,
  };
}

/**
 * Reads one raw option entry â€” a bare string or an object naming its marker
 * "label"/"marker"/"optionLabel"/"letter" and its text
 * "text"/"value"/"content"/"option" â€” into the canonical shape. Never throws.
 */
function readOptionEntry(entry: unknown): {
  label: string | null;
  text?: string;
  isCorrect?: boolean;
  correctReason?: OptionCorrectReason;
} {
  if (typeof entry === "string") {
    return { label: null, text: entry };
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { label: null };
  }
  const record = entry as Record<string, unknown>;
  const rawLabel = record.label ?? record.marker ?? record.optionLabel ?? record.letter;
  const rawText = record.text ?? record.value ?? record.content ?? record.option;
  const label = cleanOptionLabel(rawLabel);
  const text = typeof rawText === "string" ? rawText : undefined;
  const isCorrect =
    record.isCorrect === true ||
    record.isCorrect === "true" ||
    record.isCorrect === 1 ||
    record.isCorrect === "1"
      ? true
      : undefined;
  const correctReason = normalizeOptionCorrectReason(
    record.correctReason ?? record.correctOptionReason ?? record.reason,
  );
  return {
    label,
    ...(text !== undefined ? { text } : {}),
    ...(isCorrect !== undefined ? { isCorrect } : {}),
    ...(correctReason !== undefined ? { correctReason } : {}),
  };
}

/**
 * OPTIONS â€” the ORDERED array of options the page prints with one entity.
 *
 * The model emits an array and never pads it: three options on this page with
 * the fourth on the next page is normal, and one unlabelled option continuing
 * a block is normal. This preprocess only makes the list valid:
 *  - a bare string becomes an option with no printed marker;
 *  - an entry with no marker, no text and no correct mark is noise: dropped;
 *  - a marker is trimmed and an empty marker becomes null, never "";
 *  - `isCorrect` is kept only when it is a real `true`.
 *
 * Anything that is not an array is model noise and is dropped: there is one
 * option shape in this pipeline.
 */
function normalizeOptionsInput(value: unknown): unknown {
  if (!Array.isArray(value)) return undefined;

  return value
    .map(readOptionEntry)
    .filter(
      (entry) =>
        entry.label !== null ||
        entry.isCorrect === true ||
        (entry.text !== undefined && entry.text.trim() !== ""),
    );
}

/**
 * One option: the printed marker kept VERBATIM ("a.", "(B)", "1.", "(iii)",
 * a bullet) because review and the continuation path need to know what the
 * page actually printed, the text with the marker stripped, and `isCorrect`
 * when the page itself marks the option as the answer.
 */
export const optionContentSchema = z.object({
  label: z
    .preprocess((value) => cleanOptionLabel(value), z.string().nullable())
    .optional(),
  /**
   * Printed option text with the marker stripped. Absent for an option that
   * prints only a marker (a diagram-only option) â€” never an invented "".
   */
  text: z
    .preprocess((value) => (value == null ? undefined : value), z.string().optional()),
  /**
   * True ONLY when the page itself marks this option as the correct answer (a
   * tick, a filled circle, shading). Never inferred; absent otherwise.
   */
  isCorrect: z
    .preprocess(
      (value) =>
        value === true || value === "true" || value === 1 || value === "1"
          ? true
          : undefined,
      z.boolean().optional(),
    ),
  /**
   * WHY this option is the answer (see OPTION_CORRECT_REASONS). Stated on the
   * option the model marks isCorrect; absent elsewhere and when no reason was
   * visible. An unknown wording is dropped, never a page failure.
   */
  correctReason: z.preprocess(
    (value) => normalizeOptionCorrectReason(value),
    z.enum(OPTION_CORRECT_REASONS).optional(),
  ),
});

/** The options one entity prints, in printed order. */
const optionsSchema = z.preprocess(
  normalizeOptionsInput,
  z.array(optionContentSchema).optional(),
);
/**
 * Issue list: null/absent collapses to [], duplicates are removed and an
 * unknown code is DROPPED rather than failing the page â€” a model slip in one
 * issue code must never lose the whole page's transcription.
 */
const issuesSchema = z.preprocess((value) => {
  if (!Array.isArray(value)) return [];
  const codes: string[] = [];
  for (const entry of value) {
    const parsed = entityIssueSchema.safeParse(entry);
    if (parsed.success && !codes.includes(parsed.data)) codes.push(parsed.data);
  }
  return codes;
}, z.array(entityIssueSchema));

/**
 * WHAT the page-top fragment PHYSICALLY continues.
 *
 * This is NOT a content kind â€” the content fields already say what was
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

/** Reads ONE kind; undefined when it is not a known kind. */
function readContinuationKind(value: unknown): ContinuationKind | undefined {
  const parsed = continuationKindSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * WHAT the page-top fragment continues, IN PRINTED ORDER â€” an ARRAY because a
 * band often carries more than one element: the tail of a stem's option list
 * that goes on to that item's working is ["more-options", "solution-text"].
 *
 * It is always an ARRAY: a bare string is not accepted. Unknown kinds are
 * dropped and duplicates collapse; an empty/absent value means "no kind
 * declared", and the stitcher falls back to content-derived placement.
 */
export const continuationKindsSchema = z.preprocess((value) => {
  if (value == null || value === "null") return undefined;
  // Returned unchanged so the array schema REJECTS it: the model always emits
  // an array, and a bare string must not pass silently.
  if (!Array.isArray(value)) return value;
  const kinds: ContinuationKind[] = [];
  for (const entry of value) {
    const kind = readContinuationKind(entry);
    if (kind && !kinds.includes(kind)) kinds.push(kind);
  }
  return kinds.length > 0 ? kinds : undefined;
}, z.array(z.enum(CONTINUATION_KINDS)).optional());

/**
 * One page-boundary FRAGMENT: exactly the entity shape minus `path`.
 *
 * The fragment's CONTENT TYPE is declared by which content field(s) are
 * populated (question / solution / options / answerKey / passage) â€” there is no
 * separate content-kind flag, so a kind/fields mismatch is impossible.
 * `continues` is not a content kind: it declares what the page break cut, which
 * is what lets the stitcher bind the fragment instead of guessing.
 *
 * Content printed at a page edge (a cut entity) lives here, never in
 * `entities`. Stage 1 records content and any content issues it can see
 * (`issues`); it makes NO figure verdict â€” stage 2 decides figures from the
 * page image.
 */
export const fragmentSchema = z.object({
  passage: passageSchema.optional(),
  question: questionSchema.optional(),
  solution: solutionSchema.optional(),
  options: optionsSchema.optional(),
  answerKey: answerKeySchema,
  /**
   * What the page break cut, in printed order (see
   * `continuationKindsSchema`). Only the page-top continuation carries it.
   */
  continues: continuationKindsSchema,
  /** Content issues observed while transcribing this entity. */
  issues: issuesSchema,
});

/**
 * One stage-1 entity. NOTE: content-less entities (question/solution/
 * options/answerKey/passage all null â€” e.g. a bare path marker) are NOT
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
 * The printed path of a page-boundary reference, EXACTLY as printed â€”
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
export const pageTopSchema = z
  .object({
    firstLabelPath: refPathSchema,
    continuation: fragmentSchema
      .nullish()
      .transform((value) => (fragmentHasContent(value) ? value : null)),
  })
  .strict()
  .transform((top) => ({
    ...top,
    // DERIVED, never answered by the model: the page opens mid-content exactly
    // when unlabelled continuation content sits above its first printed label.
    // Keeping it derived means the two can never disagree.
    cutoff: top.continuation != null,
  }));

/**
 * PAGE-BOTTOM boundary. `lastLabelPath` = printed path of the last entity;
 * `lastPieceCutOff` = the page stops mid-entity and the next page continues it.
 */
export const pageBottomSchema = z.object({
  lastLabelPath: refPathSchema,
  lastPieceCutOff: booleanSchema.nullish().transform((value) => value ?? false),
});

// ---------------------------------------------------------------------------
// PAGE META â€” layout + reading order, decided BEFORE any extraction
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
 * PAGE META â€” the model's layout decision, emitted FIRST.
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
    isRelevant: booleanSchema,
    pageKind: pageKindSchema,
    /** True if any diagram, figure, graph, or visual illustration is present on the page (never null). */
    hasAnyFigure: booleanSchema,
    /** Page TOP edge: does it continue content, what label is printed, and
     *  the pathless content itself when the label was not repeated. */
    top: z.preprocess(
      (value) =>
        value && typeof value === "object" && !Array.isArray(value) ? value : {},
      pageTopSchema,
    ),
    /** Page BOTTOM edge: last printed path, and whether it is cut. */
    bottom: pageBottomSchema.nullish().transform(
      (value) => value ?? { lastLabelPath: null, lastPieceCutOff: false },
    ),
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
            // passage all null â€” e.g. a bare path marker) are model noise:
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
// STAGE 2 â€” bounding boxes keyed by path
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

/**
 * Stage-2 option boxes, keyed by whatever names the option: a printed marker
 * ("(b)", "3", "(iii)", a bullet) or the A-D slot. Keys are kept as the model
 * wrote them and resolved against the PRINTED labels in the merge
 * (utils.mergeOptions): with a gap ("1", "3", "4") or a roman list a marker
 * cannot be mapped to a slot by its value alone.
 */
export const stage2OptionFiguresSchema = z.record(
  z.string(),
  stage2BoundingBoxSchema
    .nullish()
    .transform((value) => value ?? undefined),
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
   * Stage 1 makes NO figure judgement â€” this is the single decision point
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
   * box for this entity, a concise description of the diagram it sees â€”
   * its drawn objects, the labels printed inside it, and the data it
   * supplies. Stage 2 is the only stage that actually SEES the figure, so
   * this description is the durable record of it: figures are never re-sent
   * downstream, and the standalone rewrite pass reasons about them from
   * this text instead. It must NEVER be reconstructed from the entity's
   * text alone â€” no figure found, no description (null).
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

const questionJsonSchema = {
  type: ["object", "null"],
  properties: {
    text: {
      ...nullableString,
      description:
        'Verbatim content including math/LaTeX, but WITHOUT the entity\'s own printed label â€” the label chain lives in "path" and is never repeated inside the text (strip "4.", "Q.7", "(ii)", "Sol. 12:", "H&W 4.b" decorations). Empty string "" ONLY when the block is purely a figure. Never write "[see figure]" unless those words are literally printed. Transcribe the printed content faithfully with clean, render-ready LaTeX â€” do NOT decide whether a figure is needed; that analysis happens in a later stage.',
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
    canNeedFigure: {
      type: "boolean",
      description:
        'POSSIBILITY screen, not a verdict: true when this block has ANY chance of needing a figure, false only when it is certainly self-contained. True for a text reference to a figure/diagram/graph/circuit; named drawn objects (triangle ABC, circle O, the shaded region); a quantity asked for whose value is printed nowhere; options differing only by data a drawing supplies; and for a block that prints no words at all (figure-only). False for self-contained text, grammar/comprehension content, and solutions that are pure algebra over printed data. When in doubt use true â€” false permanently hides the block from figure analysis, true only costs a closer look. Never true merely because a diagram sits beside the block (adjacency is zero evidence).',
    },
  },
  required: ["text", "marks", "subject", "canNeedFigure"],
  additionalProperties: false,
} as const;

/**
 * SOLUTION block: the same fields as a question plus the final printed value.
 * `answerValue` exists ONLY here â€” a question stem has no answer of its own,
 * and the merge drops any value that is not on the solution block, so the two
 * blocks cannot disagree about where the answer lives.
 */
const solutionJsonSchema = {
  ...questionJsonSchema,
  properties: {
    ...questionJsonSchema.properties,
    answerValue: {
      type: ["string", "number", "null"],
      description:
        "The FINAL VALUE of the worked solution (subjective / numeric). Only when 100% confirmed correct from the printed derivation; never guessed; not for explanation-type answers. Used downstream to cross-check which option is correct.",
    },
  },
  required: ["text", "marks", "subject", "canNeedFigure", "answerValue"],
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
        'The printed marker without decoration â€” "b" (not "(b)."), "1", "iii" â€” or null when the option prints no readable marker at all (unlabelled lines, bare bullets, check-boxes). A marker can be a letter, a number or a roman numeral. Never invent a label for an unlabelled option and never renumber the printed ones.',
    },
    text: {
      type: ["string", "null"],
      description:
        'Printed option text including math/LaTeX, WITHOUT the label. Null when the option prints no text at all (a diagram-only option) â€” stage 2 finds and assigns any diagram.',
    },
    isCorrect: {
      type: "boolean",
      description:
        'True ONLY when the page itself marks this option as the correct answer (a tick, a filled circle, shading, an "Ans" mark). False otherwise â€” never guess.',
    },
    correctReason: {
      type: ["string", "null"],
      enum: [...OPTION_CORRECT_REASONS, "null"],
      description:
        'WHY this option is the answer, as ONE fixed code, given only on the option with isCorrect true; null on every other option. "printed-answer-key": a printed answer key names this option; "printed-tick": a tick or check mark is printed on it; "printed-filled-circle": its circle or box is filled or shaded; "printed-answer-mark": another direct printed mark ("Ans", underline, highlight, cross); "answer-value-match": the printed answer value equals this option\'s text; "solution-statement": the worked solution states this option as the answer; "inferred": no printed evidence was visible. Never use "inferred" when you saw a printed key or mark.',
    },
  },
  required: ["label", "text", "isCorrect", "correctReason"],
  additionalProperties: false,
} as const;

const optionsJsonSchema = {
  type: ["array", "null"],
  items: optionItemJsonSchema,
  description:
    "The options printed WITH this entity, in visual order â€” an ARRAY, one entry per option however it is marked: lettered (A)/(b)/c., numbered 1.-4., roman (i)-(iv), bulleted, check-boxed or unlabelled. Three options with the fourth on the next page is normal, and so is a single option continuing a block from the previous page: never pad the list to four, never invent a missing option and never merge two printed options into one entry. An option that prints only a marker or only a diagram has text null. An option whose sentence is cut at the page bottom keeps its visible part; the next page continues it (see the PAGE BOUNDARIES contract). Set isCorrect true on the ONE option the page marks as the answer, and only then.",
} as const;
const fragmentJsonSchema = {
  type: ["object", "null"],
  properties: {
    passage: passageJsonSchema,
    question: questionJsonSchema,
    solution: solutionJsonSchema,
    options: optionsJsonSchema,
    answerKey: {
      type: ["string", "null"],
      enum: ["A", "B", "C", "D", "null"],
      description:
        "Printed MCQ answer key. Answer-ROW entities (key tables / standalone printed answers) carry only path + answerKey and/or solution.answerValue â€” never question/options content. Never set for a question entity unless the key is printed on it.",
    },
    issues: {
      type: "array",
      items: { type: "string", enum: [...STAGE1_ISSUES] },
      description:
        'TEXT problems you can SEE for this entity, one code per content part. Empty array when nothing is wrong; never omit. These are text findings only â€” a figure problem is not reported here. A problem the page-boundary contract already explains (content continues on the next page) is NOT an issue.',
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
        'Printed label chain of the entity, VERBATIM (e.g. ["4","ii"]). NEVER inferred. Null ONLY for a passage entity (passages carry no printed label of their own) â€” every question/solution/option/answer-row entity here carries its printed path. Unlabelled page-top continuation content is NOT an entity: it belongs in "top.continuation". The path depth must MATCH the neighbouring entries of the same numbering stream: a solutions entry written "19.c <working>" between entries 18 and 20 has path ["19"] and answerKey "C" â€” the trailing single letter is the correct option, never a path segment.',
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
            'The page\'s printed layout, decided from the PAGE IMAGE BEFORE reading a single word: "single-column" (one continuous column), "two-column" (two columns split by a gutter), "multi-column" (three or more columns), "table" (the body is tabular â€” an answer-key grid, a marks table), "mixed" (columns plus a full-width band or an embedded table).',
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
            'The regions/bands of this page IN THE EXACT ORDER you will read them, e.g. ["top header", "left column", "right column", "answer-key table"] (1-8 short entries). Decide this from the layout, then read and emit entities in exactly this order â€” a column is read top-to-bottom to its end BEFORE the next column starts, and a table row by row.',
        },
      },
      required: ["layout", "columnCount", "readingOrder"],
      additionalProperties: false,
      description:
        "ALWAYS the FIRST field you fill. Before transcribing anything, look at the page as a layout and commit to how it is read: its column structure and the order of its regions. Every entity you emit afterwards must follow this order, so multi-column and tabular pages can never be interleaved. Emit this object on EVERY page, including blank/other pages (single-column, 1, [] when the page has no content).",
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
        firstLabelPath: {
          type: ["array", "null"],
          items: { type: "string" },
          description:
            'Printed label chain visible at the page TOP, VERBATIM (e.g. ["4"]). When the page opens mid-content and the printer repeated the entity label, echo it here and put it on that first entity\'s "path" too. Null when no label is printed at the top (unlabelled continuation) or the page has no labelled content.',
        },
        continuation: {
          type: ["object", "null"],
          properties: {
            continues: {
              type: ["array", "null"],
              items: { type: "string", enum: [...CONTINUATION_KINDS] },
              description:
                'WHAT the page break cut, in PRINTED ORDER â€” one entry per element the band actually carries, because a band often carries more than one. "question-text": the remainder of a question stem sentence. "solution-text": the remainder of a solution body. "option-text": the remainder of ONE option\'s text whose marker was printed on the previous page (a single, often unlabelled option that starts mid-sentence). "more-options": further WHOLE options of the same question (each entry is a complete option, printed markers or not). "answer-row": an answer-key row/table split by the break. "passage": the remainder of a reading passage. Examples: only a working is ["solution-text"]; two further options then the working is ["more-options","solution-text"]; the tail of one option then another whole option is ["option-text","more-options"]. A fragment that starts mid-sentence continues that element; a fragment that starts a new element continues the series. Never repeat a kind, and never list a kind for content you did not transcribe.',
            },
            ...fragmentJsonSchema.properties,
          },
          required: ["continues", ...fragmentJsonSchema.required],
          additionalProperties: false,
          description:
            'Content at the page TOP that continues an entity from the previous page AND re-prints NO label: the same shape as one entity without "path", plus "continues". Transcribe everything visible there â€” question stem, solution body, the tail of an option list (labels included when printed), answer row, or passage â€” exactly as printed. It is NOT an entity: never repeat it in "entities", and never put it here when the printer DID repeat the label (then it is an ordinary entity under that path).',
        },
      },
      required: ["firstLabelPath", "continuation"],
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
    pageKind: {
      type: ["array", "null"],
      items: {
        type: "string",
        enum: [...PAGE_KINDS, "null"],
      },
      description:
        'The PAGE classification, decided BEFORE extracting anything, as an ARRAY because one page can print several layouts. "questions": question stems/options (no worked solutions). "solutions": worked answers â€” may re-print the stem but owns no options. "answer_key": serials plus correct letter/value only. "other": formula sheet, passage-only, cover, instructions, anything else. Never describes one entity. At least one value required when present.',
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
    "isRelevant",
    "hasAnyFigure",
    "pageKind",
    "top",
    "bottom",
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
        "Native grounding grid scaled to the FULL page (origin top-left). Two-column pages measure x across the whole width (left column â‰ˆ 0..500).",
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
        'The supplied block\'s printed label chain, echoed VERBATIM (same labels, form and order): e.g. ["4","ii"]. Copy it from the supplied block list â€” never re-derive it from the page image. Null for the unlabeled continuation block at the page top. Exactly one item per supplied block.',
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
        "YOUR analysis verdict â€” does this block's content REQUIRE a figure to be understood/answered, or assume one exists? Decided from the block's own printed text, never from where diagrams sit. True evidence: explicit figure references (\"from the figure\", \"as shown\"); named drawn objects (\"triangle ABC\", \"the shaded region\"); missing data only a drawing supplies (the correct option cannot be determined from the printed text alone). False evidence: fully self-contained text; options derivable by algebra over printed data; a nearby diagram whose labels do not appear in this text (adjacency is ZERO evidence â€” that figure belongs to a neighboring question). FALSE means the block needs no figure: the figures array empty, noMatchingFigure false.",
    },
    noMatchingFigure: {
      type: ["boolean", "null"],
      description:
        "When needsFigure is true â€” set true after reading the supplied text and examining the whole page and finding NO diagram that genuinely corresponds. A diagram whose labels, shape/topology or printed values contradict what the text specifies does NOT correspond, and nor does a merely similar one: never extract it. Never guess boxes. False whenever a genuine match exists (and when needsFigure is false).",
    },
    figureDescription: {
      type: ["string", "null"],
      description:
        "ONLY after a figure is FOUND: set this ONLY when needsFigure is true AND you actually reported at least one box for the entity â€” then describe what you SEE inside the localized diagram (its drawn objects, the labels printed inside it such as triangle ABC, R1/R2, axis names, resistor values, and the data it supplies). NEVER write it from the question/solution text alone â€” before a figure is found there is nothing to describe, and a text-invented description would describe an imaginary diagram. Null when needsFigure is false, noMatchingFigure is true, or no boxes were reported.",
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



