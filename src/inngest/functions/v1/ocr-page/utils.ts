/**
 * V1 OCR parsing utilities â€” PATH-BASED two-stage flow.
 *
 * Stage 1 (partial-schemas pageSchema): text/LaTeX only â€” no figure judgement.
 * Stage 2 (partial-schemas stage2RootSchema): figure analysis + bounding
 * boxes keyed by path.
 * mergeStage1AndStage2 produces the ./super-schema shape (0-1 fraction
 * boxes), which is exactly what downstream stitching consumes.
 */
import {
  EntityIssue,
  PartialEntity,
  PartialPageParseResult,
  Stage2BoundingBoxResult,
  Stage2Item,
  pageSchema,
  stage2RootSchema,
  OPTION_SLOTS,
  cleanOptionLabel,
  optionSlotIndexes,
} from "./partial-schemas";
import {
  BoundingBox,
  EMPTY_PAGE_BOUNDARY,
  OptionContent,
  PageBoundary,
  StructuredPageParseResult,
  SuperEntity,
  SuperFragment,
  SuperOptions,
  superPageSchema,
} from "./super-schema";
import { pathKey, splitLeadingPrintedLabel } from "./path-utils";
import { inferPageKind } from "./page-kind";
import { boxesOverlap } from "./crop-region";

type PartialOCRParseResult = {
  cleanedText: string | null;
  survivedValidation: boolean;
  parsedStructuredData?: PartialPageParseResult;
  validationErrors?: string[];
  /** Index of the failing entity within `entities[]`, when a Zod error points at it. */
  entityIndex?: number;
};

type Stage2ParseResult = {
  survivedValidation: boolean;
  parsedStructuredData?: Stage2BoundingBoxResult;
  validationErrors?: string[];
  entityIndex?: number;
};

const THINK_TAG = /<think[\s\S]*?<\/think>/gi;
const CODE_FENCE = /```(?:json)?\s*([\s\S]*?)\s*```/i;
const TRAILING_COMMA = /,\s*([\]}])/g;

/**
 * Extracts the entity array index from a Zod issue path like
 * ["entities", "45", "question", "text"] Ã¢â€ â€™ 45. Returns undefined when no
 * entity-level issue is found.
 */
function extractEntityIndex(
  issues: Array<{ path: unknown[] }>,
): number | undefined {
  for (const issue of issues) {
    const [first, second] = issue.path as unknown[];
    if (first === "entities" && typeof second === "number") {
      return second;
    }
  }
  return undefined;
}

/**
 * Fallback: Pulls the JSON payload out of markdown fences, or the outermost {}.
 * Only needed when structured output is not used or the model wraps its response.
 */
export function extractJsonPayload(text: string): string {
  const fenced = text.match(CODE_FENCE)?.[1];
  if (fenced) return fenced.trim();

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start !== -1 && end > start ? text.slice(start, end + 1).trim() : text;
}

/** Parses JSON, retrying once with trailing commas stripped. */
export function tryParseJson(
  text: string,
): { ok: true; json: unknown; source: string } | { ok: false; error: string } {
  try {
    return { ok: true, json: JSON.parse(text), source: text };
  } catch {
    const sanitized = text.replace(TRAILING_COMMA, "$1");
    try {
      return { ok: true, json: JSON.parse(sanitized), source: sanitized };
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error ? err.message : "Failed to parse JSON string.",
      };
    }
  }
}

/**
 * Recursively converts `null` values to `undefined` so downstream code
 * using optional chaining (`?.`) works seamlessly with structured output
 * responses (whose schema expresses optionality with nullable types).
 */
export function nullsToUndefined<T>(obj: T): T {
  if (obj === null) return undefined as unknown as T;
  if (Array.isArray(obj)) return obj.map(nullsToUndefined) as unknown as T;
  if (typeof obj === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      if (value !== null) {
        result[key] = nullsToUndefined(value);
      }
      // null values are simply omitted -> become undefined on access
    }
    return result as T;
  }
  return obj;
}

/**
 * Recursively repairs LaTeX strings where single backslashes in JSON output
 * were parsed as JSON escape sequences (e.g. tab, form feed, backspace).
 */
export function sanitizeLatexString(val: unknown): unknown {
  if (typeof val !== "string") return val;
  return val
    .replace(/\t([a-zA-Z])/g, "\\t$1")
    .replace(/\x0c([a-zA-Z])/g, "\\f$1")
    .replace(/\x08([a-zA-Z])/g, "\\b$1")
    .replace(/\r([a-zA-Z])/g, "\\r$1")
    .replace(
      /\n(eq|e|abla|atural|eg|i|otin|ot|u|exists|rightarrow|leftarrow|Rightarrow|Leftarrow|mid|parallel|subset|subseteq|supset|supseteq|cong|sim)\b/g,
      "\\n$1",
    )
    .replace(/(^|[^\\])\bext\{/g, "$1\\text{");
}

/**
 * Content fields that make an entity worth keeping. If ALL of these are
 * null/absent the entity is noise (logged + dropped, never an error).
 */
const CONTENT_FIELDS = [
  "passage",
  "question",
  "solution",
  "options",
  "answerKey",
] as const;

/** Reads raw option entries as a list. Options are always an array. */
function toOptionEntryList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Folds one pathless page-top fragment into the continuation already collected.
 * Nothing is dropped: prose is joined in print order, option lists keep their
 * printed order, the first printed answer key wins and issues are unioned.
 * `continues` is the first cut mode seen, because it describes the page break.
 */
function appendFragment(
  container: Record<string, unknown>,
  fragment: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...container };

  for (const field of ["question", "solution"] as const) {
    const incoming = fragment[field] as { text?: unknown } | null | undefined;
    if (!incoming || typeof incoming !== "object") continue;
    const existing = container[field] as { text?: unknown } | null | undefined;
    const existingText = typeof existing?.text === "string" ? existing.text : "";
    const incomingText = typeof incoming.text === "string" ? incoming.text : "";
    merged[field] = {
      ...incoming,
      ...(existing ?? {}),
      text: [existingText, incomingText].filter((value) => value !== "").join("\n"),
    } as Record<string, unknown>;
  }

  // Printed order: a later fragment continues the option list.
  const existingOptions = toOptionEntryList(container.options);
  const incomingOptions = toOptionEntryList(fragment.options);
  if (incomingOptions.length > 0) {
    merged.options = [...existingOptions, ...incomingOptions];
  } else if (existingOptions.length > 0) {
    merged.options = existingOptions;
  }

  if (container.answerKey == null && fragment.answerKey != null) {
    merged.answerKey = fragment.answerKey;
  }

  const issues = new Set<string>([
    ...asStringList(container.issues),
    ...asStringList(fragment.issues),
  ]);
  if (issues.size > 0) merged.issues = [...issues];

  // The band's cut kinds are ordered evidence: keep the printed order and
  // never repeat a kind.
  const cutKinds: string[] = [];
  for (const value of [container.continues, fragment.continues]) {
    const list = typeof value === "string" ? [value] : asStringList(value);
    for (const kind of list) {
      if (!cutKinds.includes(kind)) cutKinds.push(kind);
    }
  }
  if (cutKinds.length > 0) merged.continues = cutKinds;

  return merged;
}

/**
 * A page-top fragment that prints its OWN label is not continuation content:
 * even a lone "(ii)" is identity. Promote it to an entity at that path and
 * take the marker out of the text, because the path carries it.
 */
function promoteLabelledFragment(
  fragment: Record<string, unknown>,
): Record<string, unknown> | null {
  if (fragment.path != null) return null;
  for (const field of ["question", "solution"] as const) {
    const block = fragment[field];
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const text = (block as Record<string, unknown>).text;
    if (typeof text !== "string") continue;
    const split = splitLeadingPrintedLabel(text);
    if (!split) continue;
    return {
      ...fragment,
      path: [split.label],
      [field]: { ...(block as Record<string, unknown>), text: split.rest },
    };
  }
  return null;
}

/** True when an entity carries no printed label at all. */
function isPathless(record: Record<string, unknown>): boolean {
  const path = record.path;
  return path == null || (Array.isArray(path) && path.length === 0);
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

/**
 * A worked answer printed after an option is NOT part of that option. Stage 1
 * sometimes glues the item's trailing `**Hints:** ...` onto the last option's
 * text; option text is rendered verbatim and, for a page-top tail, copied into
 * the previous option, so the hint would be published inside an option.
 */
const HINT_MARKER_RE =
  /(?:\n\s*)?(\*\*(?:Hints?|Solutions?)\s*:\*\*|(?:^|\n)\s*(?:Hints?|Solutions?)\s*:)/i;

/** Splits "...option text \n **Hints:** working" into its two parts. */
function splitHintFromOptionText(text: string): {
  option: string;
  hint: string | null;
} {
  const match = HINT_MARKER_RE.exec(text);
  if (!match) return { option: text, hint: null };
  const hint = text.slice(match.index).trim();
  if (!hint) return { option: text, hint: null };
  return { option: text.slice(0, match.index).trim(), hint };
}

/** How many options a (pre-Zod) fragment/entity actually printed. */
function countOptions(options: unknown): number {
  return toOptionEntryList(options).filter(
    (entry) => entry && typeof entry === "object",
  ).length;
}

/**
 * Moves any hint glued onto an option's text into the holder's `solution`.
 * Returns the hint lines it moved (empty when the text was clean).
 */
function hoistHintFromOptions(holder: Record<string, unknown>): string[] {
  const hints: string[] = [];
  const clean = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) clean(item);
      return;
    }
    const entry = value as Record<string, unknown>;
    if (typeof entry.text !== "string") return;
    const { option, hint } = splitHintFromOptionText(entry.text);
    if (!hint) return;
    entry.text = option;
    hints.push(hint);
  };

  for (const entry of toOptionEntryList(holder.options)) clean(entry);
  if (hints.length === 0) return hints;

  const solution =
    holder.solution &&
    typeof holder.solution === "object" &&
    !Array.isArray(holder.solution)
      ? { ...(holder.solution as Record<string, unknown>) }
      : {};
  const existing =
    typeof solution.text === "string" ? solution.text.trim() : "";
  solution.text = [existing, ...hints].filter(Boolean).join("\n");
  holder.solution = solution;
  return hints;
}

/**
 * Page-top fragment sanitation, before the option slots are normalized.
 *
 * `option-text` means "the break fell INSIDE one option's sentence", so a
 * fragment that prints two or more whole options â€” or completes the option and
 * goes on to that item's working â€” was NOT cut inside an option. Reading it as
 * a tail would paste whole options into the previous one; `more-options` puts
 * each of them in the next free slot, which is what the page actually printed.
 */
function sanitizeFragmentOptions(
  fragment: Record<string, unknown>,
  pageNo: unknown,
): void {
  const hints = hoistHintFromOptions(fragment);
  const optionCount = countOptions(fragment.options);
  const carriesMore = Boolean(fragment.solution) || Boolean(fragment.question);
  const rawKinds =
    typeof fragment.continues === "string"
      ? [fragment.continues]
      : asStringList(fragment.continues);
  if (
    rawKinds.includes("option-text") &&
    (optionCount > 1 || (optionCount > 0 && carriesMore))
  ) {
    fragment.continues = rawKinds
      .map((kind) => (kind === "option-text" ? "more-options" : kind))
      .filter((kind, index, all) => all.indexOf(kind) === index);
    console.warn(
      `[V1-ocr] Page ${pageNo == null ? "<unknown>" : String(pageNo)}: continuation claimed "option-text" but printed ${optionCount} whole option(s)${carriesMore ? " plus further content" : ""}; read as "more-options".`,
    );
  }
  if (hints.length > 0) {
    console.warn(
      `[V1-ocr] Page ${pageNo == null ? "<unknown>" : String(pageNo)}: moved ${hints.length} hint line(s) out of option text into the solution.`,
    );
  }
}

/**
 * V1 stage-1 normalization. Deliberately LIGHT â€” numeric/boolean/path
 * coercions live in the Zod schema (ported from v2's preprocess pipeline);
 * this pass only sanitizes LaTeX-ish `text` values.
 */
function normalizePartialPage(raw: unknown, pageNo?: number): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const root = { ...(raw as Record<string, unknown>) };

  if (Array.isArray(root.sections)) {
    root.sections = root.sections.map((section) => {
      if (!section || typeof section !== "object" || Array.isArray(section)) {
        return section;
      }
      const clean = { ...(section as Record<string, unknown>) };
      if (typeof clean.label !== "string") {
        clean.label = String(clean.label ?? "");
      }
      return clean;
    });
  }

  // Page boundary: `top` / `bottom` are the only boundary contract. Fill in
  // the defaults here so a partially-emitted boundary never fails the page.
  const rawTop = root.top;
  const top: Record<string, unknown> =
    rawTop && typeof rawTop === "object" && !Array.isArray(rawTop)
      ? { ...(rawTop as Record<string, unknown>) }
      : {};
  if (top.firstLabelPath === undefined) top.firstLabelPath = null;
  if (top.continuation === undefined) top.continuation = null;
  root.top = top;

  const rawBottom = root.bottom;
  const bottom: Record<string, unknown> =
    rawBottom && typeof rawBottom === "object" && !Array.isArray(rawBottom)
      ? { ...(rawBottom as Record<string, unknown>) }
      : {};
  if (bottom.lastLabelPath === undefined) bottom.lastLabelPath = null;
  if (bottom.lastPieceCutOff === undefined) bottom.lastPieceCutOff = false;
  root.bottom = bottom;

  if (Array.isArray(root.entities)) {
    const before = (root.entities as unknown[]).length;
    const kept: unknown[] = [];
    const droppedLabels: string[] = [];
    for (const entity of root.entities as unknown[]) {
      // Null / non-object entities are model noise, not extraction
      // failures. So are content-less entities â€” question/solution/
      // options/answerKey/passage all null (e.g. a bare printed path the
      // model could not read). Drop them here instead of letting the
      // schema fail the whole page (which previously escalated to a
      // document failure); a page made entirely of these becomes an empty
      // page and is simply ignored downstream.
      if (typeof entity !== "object" || entity === null || Array.isArray(entity)) {
        droppedLabels.push("<non-object>");
        continue;
      }
      const record = entity as Record<string, unknown>;
      const hasUsableContent = CONTENT_FIELDS.some(
        (field) => record[field] !== undefined && record[field] !== null,
      );
      if (!hasUsableContent) {
        droppedLabels.push(
          record.path != null ? JSON.stringify(record.path) : "<no path>",
        );
        continue;
      }
      kept.push(entity);
    }
    if (droppedLabels.length > 0) {
      console.warn(
        `[V1-ocr] Page ${
          pageNo == null ? "<unknown>" : String(pageNo)
        }: dropped ${droppedLabels.length}/${before} entity/entities with all-null or missing content (question/solution/options/answerKey/passage); ignoring, not an error${droppedLabels.length ? ` â€” paths: ${droppedLabels.join(", ")}` : ""}.`,
      );
    }
    root.entities = kept.map(normalizePartialEntity);
  }

  // CONTRACT ENFORCEMENT: unlabelled page-top content is NOT an entity. Its
  // path lives on the previous page, so the only place it can be represented
  // is `top.continuation`. A pathless non-passage entity can therefore only be
  // that content, so EVERY one of them is moved across (in page order) and
  // appended to any continuation already found. Leaving even one behind gives
  // it the pathless key in stage 2, where it collides with the continuation
  // slot and its figure can bind to the wrong block.
  const entities = root.entities;
  const topRecord = root.top as Record<string, unknown>;
  if (Array.isArray(entities)) {
    const moved: Record<string, unknown>[] = [];
    const kept: unknown[] = [];
    for (const entity of entities) {
      const record =
        entity && typeof entity === "object" && !Array.isArray(entity)
          ? (entity as Record<string, unknown>)
          : null;
      if (record && isPathless(record) && !record.passage) {
        // A printed label makes it a separate entity, never continuation.
        const promoted = promoteLabelledFragment(record);
        if (promoted) {
          kept.push(promoted);
          continue;
        }
        moved.push(record);
        continue;
      }
      kept.push(entity);
    }

    if (moved.length > 0) {
      if (moved.length > 1) {
        console.warn(
          `[V1-ocr] Page ${
            pageNo == null ? "<unknown>" : String(pageNo)
          }: ${moved.length} pathless content entities found; all were moved into top.continuation.`,
        );
      }
      for (const entity of moved) {
        const { path: _path, ...fragment } = entity;
        topRecord.continuation =
          topRecord.continuation == null
            ? fragment
            : appendFragment(
                topRecord.continuation as Record<string, unknown>,
                fragment,
              );
      }
    }
    // Promoted labelled fragments replace the pathless record they came from,
    // so apply the rebuilt list even when nothing moved.
    root.entities = kept;
  }

  // A DECLARED top.continuation that prints its own label is not a
  // continuation: even a lone "(ii)" is a new labelled item. Promote it and
  // keep it in reading order as the page's first entity.
  const declaredContinuation = topRecord.continuation;
  if (
    declaredContinuation &&
    typeof declaredContinuation === "object" &&
    !Array.isArray(declaredContinuation)
  ) {
    const promoted = promoteLabelledFragment(
      declaredContinuation as Record<string, unknown>,
    );
    if (promoted) {
      topRecord.continuation = null;
      const current = Array.isArray(root.entities)
        ? (root.entities as unknown[])
        : [];
      root.entities = [promoted, ...current];
      console.warn(
        "[V1-ocr] Page " +
          (pageNo == null ? "<unknown>" : String(pageNo)) +
          ": top.continuation printed its own label; promoted it to an entity.",
      );
    }
  }

  // Option TEXT is rendered verbatim and a page-top option is copied into the
  // previous option, so a hint glued onto an option is split out here, before
  // the schema assigns slots. Entities get the same treatment; only the
  // page-top fragment can also have its cut mode corrected.
  const continuation = topRecord.continuation;
  if (
    continuation &&
    typeof continuation === "object" &&
    !Array.isArray(continuation)
  ) {
    sanitizeFragmentOptions(continuation as Record<string, unknown>, pageNo);
  }
  if (Array.isArray(root.entities)) {
    for (const entity of root.entities) {
      if (!entity || typeof entity !== "object" || Array.isArray(entity)) continue;
      hoistHintFromOptions(entity as Record<string, unknown>);
    }
  }

  return root;
}

function normalizePartialEntity(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const entity = { ...(raw as Record<string, unknown>) };

  if (entity.question || entity.solution) {
    for (const field of ["question", "solution"] as const) {
      if (!entity[field] || typeof entity[field] !== "object") continue;
      const content = {
        ...(entity[field] as Record<string, unknown>),
      };
      if (typeof content.text === "string") {
        content.text = sanitizeLatexString(content.text);
      }
      entity[field] = content;
    }
  }

  if (entity.passage && typeof entity.passage === "object") {
    const passage = { ...(entity.passage as Record<string, unknown>) };
    if (typeof passage.text === "string") {
      passage.text = sanitizeLatexString(passage.text);
    }
    entity.passage = passage;
  }

  if (Array.isArray(entity.options)) {
    // Ordered option list â€” keep the order and printed labels for the schema's
    // canonical slot assignment; only sanitize each entry's text (never turn
    // the array into a keyed record here, or the labels are lost).
    entity.options = (entity.options as unknown[]).map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return entry;
      }
      const option = { ...(entry as Record<string, unknown>) };
      if (typeof option.text === "string") {
        option.text = sanitizeLatexString(option.text);
      }
      return option;
    });
  } else if (entity.options && typeof entity.options === "object") {
    const options: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(
      entity.options as Record<string, unknown>,
    )) {
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        options[key] = val;
        continue;
      }
      const option = { ...(val as Record<string, unknown>) };
      if (typeof option.text === "string") {
        option.text = sanitizeLatexString(option.text);
      }
      options[key] = option;
    }
    entity.options = options;
  }

  return entity;
}

/**
 * Parses stage-1 raw LLM response against the V1 partial page schema
 * (path text/LaTeX extraction only, no figure flags, no bounding boxes).
 *
 * `pageNo` is the page's printed-event number (from file_pages), used only to
 * label the normalizer's warnings. The model does not extract a page number.
 */
export function parsePartialStructuredOCR(
  rawText: string | null,
  pageNo?: number,
): PartialOCRParseResult {
  if (!rawText?.trim()) {
    return {
      cleanedText: null,
      survivedValidation: false,
      validationErrors: ["Empty LLM response received for stage 1."],
    };
  }

  const trimmed = rawText.trim();
  let parsed = tryParseJson(trimmed);

  if (!parsed.ok) {
    const withoutThinking = trimmed.replace(THINK_TAG, "").trim();
    const jsonPayload = extractJsonPayload(withoutThinking);
    parsed = tryParseJson(jsonPayload);
  }

  if (!parsed.ok) {
    return {
      cleanedText: trimmed,
      survivedValidation: false,
      validationErrors: [parsed.error],
    };
  }

  const cleaned = nullsToUndefined(parsed.json);
  const normalized = normalizePartialPage(cleaned, pageNo);

  const result = pageSchema.safeParse(normalized);
  if (!result.success) {
    const validationErrors = result.error.issues.map(
      (issue) => `${issue.path.join(".") || "root"}: ${issue.message}`,
    );
    return {
      cleanedText: parsed.source,
      survivedValidation: false,
      validationErrors,
      entityIndex: extractEntityIndex(result.error.issues),
    };
  }

  // `entities` may be null (irrelevant page) downstream everywhere expects an
  // array â€” collapse once, here.
  const parsedData: PartialPageParseResult = {
    ...result.data,
    entities: result.data.entities ?? [],
    // Never leave the page unclassified: non-compliant output still needs a
    // page kind for path normalization.
    pageKind: result.data.pageKind ?? inferPageKind(result.data.entities ?? []),
  };

  return {
    cleanedText: parsed.source,
    survivedValidation: true,
    parsedStructuredData: parsedData,
  };
}

// ---------------------------------------------------------------------------
// Stage 2 parsing + scale repair
// ---------------------------------------------------------------------------

const BOX_COORD_KEYS = ["xMin", "xMax", "yMin", "yMax"] as const;

/** Parses a coordinate value (number or numeric string), or null when malformed. */
function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Returns the box's four coordinates as numbers, or null when not a well-formed box. */
function readBoxCoords(box: unknown): number[] | null {
  if (!box || typeof box !== "object") return null;
  const coords: number[] = [];
  for (const key of BOX_COORD_KEYS) {
    const parsed = toFiniteNumber((box as Record<string, unknown>)[key]);
    if (parsed === null) return null;
    coords.push(parsed);
  }
  return coords;
}

/**
 * Native Gemini grounding mode: the provider schema requests integer
 * bounding-box coordinates in the 0-1000 range. When EVERY box in the
 * stage-2 response holds integers within [0, 1000] (with at least one value
 * above 1), the response is confidently on the native scale â€” rescale
 * everything to 0-1 fractions deterministically. Resolving scale PAGE-WIDE
 * (not per box) is what disambiguates small boxes sitting in the top-left
 * corner. Fractional 0-1 fallbacks and percent output are handled by the
 * per-item repair below.
 */
function rescaleNativeGroundingBoxes(items: Stage2Item[]): void {
  const boxes: Record<string, unknown>[] = [];
  for (const item of items) {
    boxes.push(...collectStage2Boxes(item));
  }
  if (boxes.length === 0) return;

  let allNative = true;
  let anyAboveOne = false;
  outer: for (const box of boxes) {
    for (const key of BOX_COORD_KEYS) {
      const value = toFiniteNumber(box[key]);
      if (
        value === null ||
        value < 0 ||
        value > 1000 ||
        !Number.isInteger(value)
      ) {
        allNative = false;
        break outer;
      }
      if (value > 1) anyAboveOne = true;
    }
  }

  if (!allNative || !anyAboveOne) return;

  for (const box of boxes) {
    for (const key of BOX_COORD_KEYS) {
      const value = toFiniteNumber(box[key]);
      if (value !== null) {
        // Round to avoid float noise from the division.
        box[key] = Number((value / 1000).toFixed(6));
      }
    }
  }
  console.warn(
    `[V1-ocr] Native 0-1000 grounding detected (${boxes.length} box(es)); rescaled to 0-1 fractions.`,
  );
}

/** Collects every raw stage-2 box of one item as mutable records. */
function collectStage2Boxes(item: Stage2Item): Record<string, unknown>[] {
  const boxes: Record<string, unknown>[] = [];
  for (const figure of item.figures ?? []) {
    const box = figure?.boundingBox;
    if (box && typeof box === "object") {
      boxes.push(box as unknown as Record<string, unknown>);
    }
  }
  for (const option of Object.values(item.optionFigures ?? {})) {
    if (option && typeof option === "object") {
      boxes.push(option as unknown as Record<string, unknown>);
    }
  }
  return boxes;
}

/** True when the box is already on the 0-1 scale (all coords <= 1.5). */
function looksUnitScale(coords: number[]): boolean {
  return coords.every((value) => value <= 1.5);
}

/**
 * Parses stage-2 raw LLM response against the path-keyed bounding box
 * schema. 0-1000 native integers stay as-is; the merge rescales them.
 */
export function parseStage2BoundingBoxes(
  rawText: string | null,
): Stage2ParseResult {
  if (!rawText?.trim()) {
    return {
      survivedValidation: false,
      validationErrors: ["Empty LLM response received for stage 2."],
    };
  }

  const trimmed = rawText.trim();
  let parsed = tryParseJson(trimmed);

  if (!parsed.ok) {
    const withoutThinking = trimmed.replace(THINK_TAG, "").trim();
    const jsonPayload = extractJsonPayload(withoutThinking);
    parsed = tryParseJson(jsonPayload);
  }

  if (!parsed.ok) {
    return {
      survivedValidation: false,
      validationErrors: [parsed.error],
    };
  }

  const cleaned = nullsToUndefined(parsed.json);
  const result = stage2RootSchema.safeParse(cleaned);
  if (!result.success) {
    const validationErrors = result.error.issues.map(
      (issue) => `${issue.path.join(".") || "root"}: ${issue.message}`,
    );
    return {
      survivedValidation: false,
      validationErrors,
      entityIndex: extractEntityIndex(result.error.issues),
    };
  }

  const parsedData: Stage2BoundingBoxResult = {
    ...result.data,
    items: result.data.items ?? [],
  };

  // Deterministic native-scale rescale happens HERE (page-wide) so the
  // merge only ever sees 0-1 fractions; the per-item heuristic below only
  // runs when the native detection did not apply (stray percent outputs).
  rescaleNativeGroundingBoxes(parsedData.items);

  if (!nativeScaleApplied(parsedData.items)) {
    for (const item of parsedData.items) {
      repairStage2ItemScale(item);
    }
  }

  return {
    survivedValidation: true,
    parsedStructuredData: parsedData,
  };
}

/** Detects whether the whole stage-2 response was already on the 0-1 scale. */
function nativeScaleApplied(items: Stage2Item[]): boolean {
  const boxes = items.flatMap(collectStage2Boxes);
  if (boxes.length === 0) return false;
  return boxes.every((box) => {
    const coords = readBoxCoords(box);
    return coords !== null && looksUnitScale(coords);
  });
}

/**
 * Fallback repair for stage-2 responses that ignored the native scale:
 * any item whose max coordinate exceeds 100 is treated as 0-1000, any
 * max above 1.5 as 0-100 percent.
 */
function repairStage2ItemScale(item: Stage2Item): void {
  const boxes = collectStage2Boxes(item);
  if (boxes.length === 0) return;

  let maxCoord = 0;
  for (const box of boxes) {
    const coords = readBoxCoords(box);
    if (!coords) continue;
    for (const value of coords) maxCoord = Math.max(maxCoord, value);
  }

  let divideBy: number;
  if (maxCoord > 100) {
    divideBy = 1000;
  } else if (maxCoord > 1.5) {
    divideBy = 100;
  } else {
    return; // Already on the 0-1 scale.
  }

  for (const box of boxes) {
    for (const key of BOX_COORD_KEYS) {
      const value = toFiniteNumber(box[key]);
      if (value !== null) {
        box[key] = Number((value / divideBy).toFixed(6));
      }
    }
  }
  console.warn(
    `[V1-ocr] Stage-2 boxes look like a 0-${divideBy === 1000 ? "1000" : "100"} scale; rescaled by 1/${divideBy}. Box sample: ${JSON.stringify(boxes[0])}`,
  );
}

/**
 * A stage-1 content entity that stage-2 items may bind to, keyed by path.
 *
 * Stage 2 RECEIVES this inventory (prompts.buildStage2BoundingBoxPrompt) so it
 * judges figure need from the transcribed text instead of re-reading the
 * page, and the same list is the BINDING CONTRACT used by the merge: a
 * stage-2 item is accepted only for a path that exists here, because that is
 * the only way its boxes can be attached to transcribed content.
 *
 * `path: null` is the unlabeled continuation entity. At most one such entity
 * can be addressed (a null stage-2 item binds to exactly one entity), so
 * extra pathless content entities are dropped with a warning â€” stage 2
 * slip-ups must never fail the page.
 */
export interface Stage2Entity {
  /** Verbatim printed path, or null for the unlabeled continuation entity. */
  path: string[] | null;
  /**
   * Stage-1 question stem text, supplied only when stage 1 flagged the
   * question `canNeedFigure`. Empty string when the block exists but prints no
   * words (a figure-only block) â€” stage 2 analyses figure need from this text
   * and must still receive such a block. `undefined` means the question was
   * not supplied (no question block, or stage 1 ruled one out).
   */
  questionText?: string;
  /**
   * Stage-1 solution body text, supplied only when stage 1 flagged the
   * solution `canNeedFigure` â€” judged independently of the question.
   */
  solutionText?: string;
  /**
   * Stage-1 printed text of each option, keyed by option slot. Supplied with
   * a flagged question (or an options-only page-top fragment). An option that
   * prints no words (a diagram-only option) is supplied as an EMPTY STRING, so
   * stage 2 knows the option exists and can box its diagram; a slot that is
   * absent was not printed on this page.
   */
  optionTexts?: Partial<Record<"A" | "B" | "C" | "D", string>>;
}

type ContentHolder = {
  question?: { text?: string | null; canNeedFigure?: boolean } | null;
  solution?: { text?: string | null; canNeedFigure?: boolean } | null;
  /** Options in printed order; stage 2 only ever analyses the first four. */
  options?: SuperEntity["options"] | null;
};

/**
 * Builds a stage-2 entity from one content holder, or null when stage 1 saw no
 * chance of a figure there.
 *
 * The holder's `canNeedFigure` flags (stage 1's possibility screen) are the
 * filter: a block is handed over only when its own flag is not `false`, and
 * only the flagged parts are. The two flags are independent â€” a question that
 * may need a figure does not drag in a self-contained solution, and a
 * solution that may need one is analysed even when its question is ruled out.
 *
 * A flagged question is ALWAYS kept â€” even with empty text â€” because a block
 * that prints no words is very likely a figure-only block and stage 2 must be
 * told it exists so it can find its diagram. Its text is kept as the empty
 * string so the prompt can distinguish "question block with no words" from
 * "no question block". A flagged solution is kept only when it prints text; a
 * bare answer-row solution (answerValue only) never needs a figure. An
 * options-only holder (the page-top continuation of a question whose stem was
 * on the previous page) carries no flag of its own and is always kept, since a
 * diagram-only option has nothing to flag.
 */
function stage2EntityFrom(
  path: string[] | null,
  holder: ContentHolder,
): Stage2Entity | null {
  const solutionText = holder.solution?.text?.trim() || undefined;
  const questionSuspected =
    holder.question != null && holder.question.canNeedFigure !== false;
  const solutionSuspected =
    solutionText != null && holder.solution?.canNeedFigure !== false;
  const optionsOnlyHolder =
    holder.question == null && holder.solution == null && holder.options != null;
  if (!questionSuspected && !solutionSuspected && !optionsOnlyHolder) {
    return null;
  }

  const questionText = questionSuspected
    ? (holder.question?.text?.trim() ?? "")
    : undefined;
  const optionTexts: Partial<Record<"A" | "B" | "C" | "D", string>> = {};
  if (questionSuspected || optionsOnlyHolder) {
    const options = holder.options ?? [];
    const slots = optionSlotIndexes(options);
    options.forEach((option, index) => {
      const slot = slots[index];
      if (slot < 0 || slot >= OPTION_SLOTS.length) return;
      // A text-less option is a DIAGRAM-ONLY option. Supplying it with an
      // empty string is what tells stage 2 that the option exists, so its
      // diagram can be found and boxed under that slot; dropping the entry
      // hides the option and its figure is lost.
      optionTexts[OPTION_SLOTS[slot]] = option.text?.trim() ?? "";
    });
  }

  return {
    path,
    questionText,
    solutionText: solutionSuspected ? solutionText : undefined,
    optionTexts: Object.keys(optionTexts).length > 0 ? optionTexts : undefined,
  };
}

/** Merges two stage-2 entities that share one printed path. */
function mergeStage2Entity(
  existing: Stage2Entity,
  incoming: Stage2Entity,
): void {
  if (incoming.questionText) {
    existing.questionText = existing.questionText
      ? `${existing.questionText}\n${incoming.questionText}`
      : incoming.questionText;
  }
  if (incoming.solutionText) {
    existing.solutionText = existing.solutionText
      ? `${existing.solutionText}\n${incoming.solutionText}`
      : incoming.solutionText;
  }
  existing.optionTexts = { ...incoming.optionTexts, ...existing.optionTexts };
  if (Object.keys(existing.optionTexts).length === 0) {
    existing.optionTexts = undefined;
  }
}

/**
 * Collects every entity stage 2 must analyse, derived from a stage-1 result:
 * only the blocks stage 1 flagged `canNeedFigure` (its possibility screen),
 * with just the flagged parts' text. The page-top continuation fragment comes
 * first (addressed by its refPath, or the synthetic "@start" slot), followed
 * by the page's entities in printed order. Entities sharing a printed path are
 * merged into one entry.
 */
export function collectStage2Entities(
  stage1: PartialPageParseResult,
): Stage2Entity[] {
  const byKey = new Map<string, Stage2Entity>();
  const order: string[] = [];
  let unlabeledSeen = false;

  const push = (path: string[] | null, holder: ContentHolder): void => {
    const entity = stage2EntityFrom(path, holder);
    if (!entity) return;

    const key = pathKey(path);
    if (key === "[]") {
      if (unlabeledSeen) {
        console.warn(
          "[V1-ocr] Multiple unlabeled (continuation) entities carry content; stage 2 can address only the first, dropping the rest.",
        );
        return;
      }
      unlabeledSeen = true;
    }

    const existing = byKey.get(key);
    if (existing) {
      mergeStage2Entity(existing, entity);
    } else {
      byKey.set(key, entity);
      order.push(key);
    }
  };

  // Unlabelled page-top continuation content is addressed as the single
  // unlabeled block (null path); every entity below it carries its own printed
  // path. A labelled continuation is an ordinary entity and needs no special
  // slot.
  const continuation = stage1.top.continuation;
  if (continuation) push(null, continuation);
  for (const entity of stage1.entities) {
    push(entity.path ?? null, entity);
  }

  return order.map((key) => byKey.get(key)!);
}

// ---------------------------------------------------------------------------
// Stage-1 / Stage-2 MERGE
// ---------------------------------------------------------------------------

/**
 * The stage-2 parser has already normalized every box to a 0-1 fraction
 * (native page-wide rescale or per-item repair). This is a pure copy.
 */
function asBoundingBox(
  box: Stage2Item["figures"][number]["boundingBox"],
): BoundingBox | null {
  if (
    !box ||
    typeof box !== "object" ||
    typeof box.xMin !== "number" ||
    typeof box.yMin !== "number" ||
    typeof box.xMax !== "number" ||
    typeof box.yMax !== "number"
  ) {
    return null;
  }
  return {
    xMin: box.xMin,
    yMin: box.yMin,
    xMax: box.xMax,
    yMax: box.yMax,
  };
}

function toBoundingBoxes(
  boxes:
    | Array<{ xMin: number; yMin: number; xMax: number; yMax: number }>
    | undefined,
): BoundingBox[] {
  if (!boxes?.length) return [];
  const unique: BoundingBox[] = [];
  for (const raw of boxes) {
    const box = asBoundingBox(raw);
    if (!box) continue;
    if (!unique.some((existing) => boxesOverlap(existing, box))) {
      unique.push(box);
    }
  }
  return unique;
}

/**
 * Merges stage-1 text extraction with stage-2 figure analysis into the
 * super-schema shape.
 *
 * Stage 2 receives only the blocks stage 1 flagged as possibly needing a
 * figure and owns the figure verdict; the merge applies it per entity and
 * never fails the page over a stage-2 slip:
 *  1. Duplicate path in stage-2 items â†’ WARN + keep the first item
 *  2. Stage-2 item whose path stage 1 never transcribed â†’ WARN + ignore the
 *     whole item (there is no text to attach its boxes to)
 *  3. Stage-2 needsFigure=false â†’ the entity needs no figure: any boxes it
 *     still reported are contradictory and dropped, `missing_figure` cleared
 *  4. Stage-2 noMatchingFigure=true â†’ a figure was required but none on this
 *     page matches: boxes (if any) are dropped, `missing_figure` recorded
 *  5. Stage-2 needsFigure=true with no boxes â†’ `missing_figure` recorded
 *  6. Resolved boxes for the path â†’ `missing_figure` cleared (even when
 *     stage 1 reported it)
 *  7. The stage-1 TEXT issues always survive the page merge â€” they are
 *     re-tried after cross-page stitching by the context pass
 *  8. Multiple pathless content entities: only the first can be addressed by
 *     the single null stage-2 item (collectStage2Entities keeps the first)
 *  9. `figureNotFound` is DERIVED from the final issues list, so the failure
 *     reason downstream and the issue can never disagree
 *
 * `figureDescription` is carried only when a figure was actually found and
 * kept (â‰¥1 box, no needsFigure=false/noMatchingFigure): stage 2 is the only
 * stage that SEES the figure, so its description is the figure's durable
 * record downstream (figures are never re-sent; the standalone rewrite pass
 * reads this text instead).
 *
 * Boxes arrive as 0-1 fractions (native rescale already applied in the
 * stage-2 parser) â€” nothing is rescaled here.
 */
export function mergeStage1AndStage2(
  stage1: PartialPageParseResult,
  stage2: Stage2BoundingBoxResult,
): StructuredPageParseResult {
  // Every path stage 2 was asked to analyse. An item for any other path is a
  // hallucination and is dropped whole.
  const analyzedKeys = new Set(
    collectStage2Entities(stage1).map((entity) => pathKey(entity.path)),
  );

  // A path outside the inventory is unusable (no text to attach a figure to)
  // and a repeated path is model noise, so both are warned about and dropped
  // instead of failing the page.
  const stage2Map = new Map<string, Stage2Item>();
  for (const item of stage2.items ?? []) {
    const key = pathKey(item.path);
    if (stage2Map.has(key)) {
      console.warn(
        `[V1-ocr] Stage-2 reported ${
          key === "[]" ? "the unlabeled continuation entity" : `path ${key}`
        } more than once; keeping the first item and ignoring the duplicate.`,
      );
      continue;
    }
    if (!analyzedKeys.has(key)) {
      console.warn(
        `[V1-ocr] Stage-2 reported figures for ${
          key === "[]" ? "the unlabeled continuation entity" : `path ${key}`
        } which stage 1 never transcribed; ignoring that item.` +
          ` Stage-2 item: ${JSON.stringify(item)}`,
      );
      continue;
    }
    stage2Map.set(key, item);
  }

  /** Boxes stage 2 reported for the parts of one item (before overrides). */
  const countBoxes = (item: Stage2Item): number =>
    (item.figures?.length ?? 0) +
    Object.values(item.optionFigures ?? {}).filter(Boolean).length;

  // needsFigure=false and noMatchingFigure=true both invalidate whatever
  // boxes were reported. Clear them ONCE here, so every consumer below only
  // ever sees accepted boxes.
  for (const [key, item] of stage2Map) {
    const describe =
      key === "[]" ? "the unlabeled continuation entity" : `path ${key}`;
    if (item.needsFigure === false || item.noMatchingFigure === true) {
      if (countBoxes(item) > 0) {
        console.warn(
          `[V1-ocr] Stage-2 reported ${
            item.needsFigure === false ? "needsFigure=false" : "noMatchingFigure=true"
          } for ${describe} but still emitted boxes; ignoring them.`,
        );
      }
      item.figures = [];
      item.optionFigures = {
        A: undefined,
        B: undefined,
        C: undefined,
        D: undefined,
      };
      item.figureDescription = undefined;
    } else if (item.needsFigure === true && countBoxes(item) === 0) {
      console.warn(
        `[V1-ocr] Stage-2 judged needsFigure=true for ${describe} but resolved no diagram; recording missing_figure there.`,
      );
    }
  }

  /**
   * Final `issues` for one entity, from its stage-1 issues plus stage 2's
   * independent figure verdict:
   *  1. resolved boxes            â†’ missing_figure removed (figure exists)
   *  2. needsFigure=false         â†’ missing_figure removed (none needed)
   *  3. needsFigure=true, no box  â†’ missing_figure added (needed, not found)
   *  4. noMatchingFigure=true     â†’ missing_figure added (confident negative)
   * Stage-1 TEXT issues are something stage 2 has no evidence about, so they
   * always survive to the post-merge context pass.
   */
  const resolveIssues = (
    stage1Issues: readonly EntityIssue[],
    item: Stage2Item | undefined,
  ): EntityIssue[] => {
    const issues = new Set<EntityIssue>(stage1Issues);
    if (!item) return [...issues]; // no verdict â†’ keep stage 1's reading
    if (countBoxes(item) > 0 || item.needsFigure === false) {
      issues.delete("missing_figure");
    } else if (item.needsFigure === true || item.noMatchingFigure === true) {
      issues.add("missing_figure");
    }
    return [...issues];
  };

  /** A figure exists for this entity when stage 2 attached any box. */
  const figureNotFoundFor = (
    issues: EntityIssue[],
    item: Stage2Item | undefined,
  ): boolean | undefined => {
    if (issues.includes("missing_figure")) return true;
    return item ? false : undefined;
  };

  // The single null-path stage-2 item belongs to the page-top continuation,
  // which is merged separately below. A pathless entity is a passage: stage 2
  // never analyses one, so it must not inherit the continuation's item.
  const stage2Continuation = stage2Map.get("[]");

  const takeStage2 = (entity: PartialEntity): Stage2Item | undefined =>
    entity.path && entity.path.length > 0
      ? stage2Map.get(pathKey(entity.path))
      : undefined;

  const mergeContent = (
    // questionSchema is assignable to PartialSolution (answerValue is the only
    // extra optional key), so one param type serves both fields.
    content: PartialEntity["solution"],
    stage2Item: Stage2Item | undefined,
    field: "question" | "solution",
    entityPath: string[] | undefined,
    describe?: string,
  ): SuperEntity["question"] | undefined => {
    // Stage 2 already cleared contradictory output (needsFigure=false /
    // noMatchingFigure=true), so any remaining boxes are the accepted ones.
    // Every figure carries its own part, so a box can only ever bind to the
    // question or the solution its own `kind` names; `?? []` tolerates a row cached before `figures` existed.
    const stage2Figures = (stage2Item?.figures ?? []).filter(
      (figure) => figure.kind === field,
    );

    if (!content) {
      // Stage 1 has no question/solution block at all. Stage 2 may still
      // report figures for it (model hallucination) â€” ignore them rather
      // than failing the whole page. Only warn so it's visible in logs.
      if (stage2Figures?.length) {
        console.warn(
          `[V1-ocr] Stage-2 reported ${field} figures for ${describe ?? describeEntityPath(
            entityPath,
          )} but stage 1 has no ${field} block; ignoring those figures.` +
            ` Stage-2 figures: ${JSON.stringify(stage2Figures)}`,
        );
      }
      return undefined;
    }

    return {
      text: content.text,
      figures: toBoundingBoxes(stage2Figures?.map((figure) => figure.boundingBox)),
      marks: content.marks,
      subject: content.subject,
      // The final answer value belongs to the solution only: downstream reads
      // `solution.answerValue`, so a value on a question block would be dead
      // data that looks like an answer.
      ...(field === "solution" ? { answerValue: content.answerValue } : {}),
    };
  };

  /**
   * Merges stage-1 printed options with stage-2 option figures. The shared
   * positional rule (optionSlotIndexes) says which option a stage-2 A-D box
   * belongs to; the merged list keeps printed order and stays a list, so no
   * letter is invented for an unlabelled option.
   */
  const mergeOptions = (
    options: PartialEntity["options"],
    stage2Item: Stage2Item | undefined,
    entityPath: string[] | undefined,
    describe?: string,
  ): StructuredPageParseResult["entities"][number]["options"] => {
    if (!options || options.length === 0) {
      // Stage 1 has no options block. Stage 2 may still report option
      // figures (model hallucination) â€” ignore them rather than failing.
      if (stage2Item?.optionFigures) {
        const orphanKeys = Object.entries(stage2Item.optionFigures).filter(
          ([, fig]) => Boolean(fig),
        );
        if (orphanKeys.length > 0) {
          console.warn(
            `[V1-ocr] Stage-2 reported option figures for keys ${orphanKeys
              .map(([k]) => k)
              .join(
                ", ",
              )} but stage 1 has no options on this entity; ignoring those figures.` +
              ` Stage-2 optionFigures: ${JSON.stringify(stage2Item.optionFigures)}`,
          );
        }
      }
      return undefined;
    }

    const slots = optionSlotIndexes(options);
    // slot letter -> the printed option that holds it.
    const optionSlots = new Set<string>();
    // Cleaned printed marker -> slot letter. Stage 2 often names an option by
    // its printed marker, and with a gap ("1", "3", "4") or a roman list that
    // marker's value is NOT its slot, so the label decides the match.
    const slotByLabel = new Map<string, string>();
    options.forEach((option, index) => {
      const slot = slots[index];
      if (slot >= OPTION_SLOTS.length) return;
      const key = OPTION_SLOTS[slot];
      optionSlots.add(key);
      const label = cleanOptionLabel(option.label);
      if (label && !slotByLabel.has(label.toLowerCase())) {
        slotByLabel.set(label.toLowerCase(), key);
      }
    });

    // Resolve every stage-2 key to the option that printed that marker. The
    // printed label wins; the A-D letter is the fallback for a model that
    // echoed the slot it was given.
    const figureBySlot = new Map<string, BoundingBox>();
    for (const [rawKey, rawFigure] of Object.entries(
      stage2Item?.optionFigures ?? {},
    )) {
      const figure = rawFigure ? asBoundingBox(rawFigure) : undefined;
      if (!figure) continue;
      const label = cleanOptionLabel(rawKey);
      const direct = OPTION_SLOTS.find(
        (slot) => slot.toLowerCase() === rawKey.trim().toLowerCase(),
      );
      const target =
        (label ? slotByLabel.get(label.toLowerCase()) : undefined) ??
        (direct && optionSlots.has(direct) ? direct : undefined);
      if (!target) {
        console.warn(
          `[V1-ocr] Stage-2 reported a figure for option ${JSON.stringify(rawKey)}` +
            ` but stage 1 has no such option; ignoring.` +
            ` Stage-2 optionFigures: ${JSON.stringify(stage2Item?.optionFigures)}`,
        );
        continue;
      }
      if (figureBySlot.has(target)) {
        console.warn(
          `[V1-ocr] Stage-2 reported more than one figure for option ${target}; keeping the first.`,
        );
        continue;
      }
      figureBySlot.set(target, figure);
    }

    const merged = options.map((option, index) => {
      const slot = slots[index];
      const key = slot < OPTION_SLOTS.length ? OPTION_SLOTS[slot] : undefined;
      const figure = key ? figureBySlot.get(key) : undefined;
      return {
        label: option.label ?? null,
        ...(option.text !== undefined ? { text: option.text } : {}),
        ...(option.isCorrect === true ? { isCorrect: true } : {}),
        ...(option.correctReason ? { correctReason: option.correctReason } : {}),
        ...(figure ? { figure } : {}),
      };
    });

    return merged.length > 0 ? merged : undefined;
  };
  const mergedEntities: SuperEntity[] = stage1.entities.map((entity) => {
    const stage2Item = takeStage2(entity);

    const question = mergeContent(
      entity.question,
      stage2Item,
      "question",
      entity.path,
    );
    const solution = mergeContent(
      entity.solution,
      stage2Item,
      "solution",
      entity.path,
    );
    const options = mergeOptions(entity.options, stage2Item, entity.path);
    const issues = resolveIssues(entity.issues ?? [], stage2Item);

    return {
      path: entity.path,
      passage: entity.passage,
      question,
      solution,
      options,
      answerKey: entity.answerKey,
      issues,
      // Only a figure actually FOUND and kept carries a description: stage 2
      // is the only stage that SEES the diagram.
      figureDescription: stage2Item?.figureDescription?.trim() || undefined,
      figureNotFound: figureNotFoundFor(issues, stage2Item),
    };
  });

  // The page-top continuation carries the same content fields as an entity,
  // so it is merged with the same rules â€” just without a path, because its
  // identity lives on the previous page.
  const continuation = stage1.top.continuation;
  let mergedContinuation: SuperFragment | undefined;
  if (continuation) {
    const continuationIssues = resolveIssues(
      continuation.issues ?? [],
      stage2Continuation,
    );
    const merged = {
      // The cut mode travels with the content: the stitcher uses it to place a
      // single unlabelled option as the tail of the previous one instead of
      // inventing a new slot.
      continues: continuation.continues,
      passage: continuation.passage,
      question: mergeContent(
        continuation.question,
        stage2Continuation,
        "question",
        undefined,
        "the page-top continuation",
      ),
      solution: mergeContent(
        continuation.solution,
        stage2Continuation,
        "solution",
        undefined,
        "the page-top continuation",
      ),
      options: mergeOptions(
        continuation.options,
        stage2Continuation,
        undefined,
        "the page-top continuation",
      ),
      answerKey: continuation.answerKey,
      issues: continuationIssues,
      figureDescription:
        stage2Continuation?.figureDescription?.trim() || undefined,
      figureNotFound: figureNotFoundFor(continuationIssues, stage2Continuation),
    };
    if (
      merged.passage ||
      merged.question ||
      merged.solution ||
      merged.options ||
      merged.answerKey
    ) {
      mergedContinuation = merged;
    }
  }

  // A labelled continuation is an ordinary entity under its printed path; a
  // pathless one lives in `top.continuation` and is emitted there.
  return {
    // Stage 1's layout/reading-order decision travels with the page: the
    // merged entity list is already in that order, and this is the record of
    // which order was chosen.
    pageMeta: stage1.pageMeta,
    isRelevant: stage1.isRelevant,
    pageKind: stage1.pageKind ?? inferPageKind(stage1.entities),
    boundary: {
      top: {
        cutoff: stage1.top.cutoff,
        firstLabelPath: stage1.top.firstLabelPath ?? null,
        continuation: mergedContinuation,
      },
      bottom: {
        lastLabelPath: stage1.bottom.lastLabelPath ?? null,
        lastPieceCutOff: stage1.bottom.lastPieceCutOff,
      },
    },
    sections: stage1.sections,
    entities: mergedEntities,
  };
}

/**
 * Projects the stage-1 boundary onto the page-boundary contract. A failed or
 * best-effort parse yields the empty boundary (nothing is cut, nothing is
 * labelled) rather than inventing an edge.
 */
export function boundaryFromPartial(
  parsed: PartialPageParseResult | null | undefined,
): PageBoundary {
  if (!parsed) return EMPTY_PAGE_BOUNDARY;
  return {
    top: {
      cutoff: parsed.top.cutoff,
      firstLabelPath: parsed.top.firstLabelPath ?? null,
    },
    bottom: {
      lastLabelPath: parsed.bottom.lastLabelPath ?? null,
      lastPieceCutOff: parsed.bottom.lastPieceCutOff,
    },
  };
}

function describeEntityPath(path: string[] | undefined): string {
  return path && path.length > 0
    ? `path ${JSON.stringify(path)}`
    : "the unlabeled continuation entity";
}



