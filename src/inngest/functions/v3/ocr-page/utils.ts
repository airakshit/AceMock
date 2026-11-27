/**
 * V3 OCR parsing utilities — PATH-BASED two-stage flow.
 *
 * Stage 1 (partial-schemas pageSchema): text/LaTeX only — no figure judgement.
 * Stage 2 (partial-schemas stage2RootSchema): figure analysis + bounding
 * boxes keyed by path.
 * mergeStage1AndStage2 produces the ./super-schema shape (0-1 fraction
 * boxes), which is exactly what downstream stitching consumes.
 */
import {
  PartialEntity,
  PartialPageParseResult,
  Stage2BoundingBoxResult,
  Stage2Item,
  pageSchema,
  stage2RootSchema,
} from "./partial-schemas";
import { OcrMergeError } from "./errors";
import {
  BoundingBox,
  OptionContent,
  StructuredPageParseResult,
  SuperEntity,
  SuperStartState,
  superPageSchema,
} from "./super-schema";
import {
  START_FRAGMENT_SLOT,
  pathKey,
} from "./path-utils";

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
 * ["entities", "45", "question", "text"] â†’ 45. Returns undefined when no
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

/**
 * V3 stage-1 normalization. Deliberately LIGHT — numeric/boolean/path
 * coercions live in the Zod schema (ported from v2's preprocess pipeline);
 * this pass only sanitizes LaTeX-ish `text` values.
 */
function normalizePartialPage(raw: unknown): unknown {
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

  // Page-boundary states:
  //   startState: continuation fragment { refPath: null, obj } OR fresh
  //               start reference { refPath, obj: null }.
  //   endState:   pure path reference { refPath } â€” no fragment content lives
  //               here; the bottom entity's content is in `entities`.
  // A null/non-object state (model noise) becomes a clean boundary instead of
  // failing the page.
  for (const stateField of ["startState", "endState"] as const) {
    const state = root[stateField];
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      root[stateField] =
        stateField === "startState"
          ? { refPath: null, obj: null }
          : { refPath: null };
      continue;
    }
    const clean = { ...(state as Record<string, unknown>) };
    if (stateField === "startState") {
      const fragment = clean.obj;
      if (fragment && typeof fragment === "object" && !Array.isArray(fragment)) {
        const record = fragment as Record<string, unknown>;
        const hasUsableContent = CONTENT_FIELDS.some(
          (field) => record[field] !== undefined && record[field] !== null,
        );
        clean.obj = hasUsableContent
          ? normalizePartialEntity(fragment)
          : null;
        // Continuation text at the top carries no printed path of its own.
        clean.refPath = null;
      } else {
        clean.obj = null;
      }
    } else {
      // endState: no fragment content lives here â€” drop anything the model
      // emitted under obj, keep only the path reference.
      delete clean.obj;
    }
    root[stateField] = clean;
  }

  if (Array.isArray(root.entities)) {
    const before = (root.entities as unknown[]).length;
    const kept: unknown[] = [];
    const droppedLabels: string[] = [];
    for (const entity of root.entities as unknown[]) {
      // Null / non-object entities are model noise, not extraction
      // failures. So are content-less entities — question/solution/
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
        `[v3-ocr] Page ${
          root.pageNo == null ? "<unknown>" : String(root.pageNo)
        }: dropped ${droppedLabels.length}/${before} entity/entities with all-null or missing content (question/solution/options/answerKey/passage); ignoring, not an error${droppedLabels.length ? ` — paths: ${droppedLabels.join(", ")}` : ""}.`,
      );
    }
    root.entities = kept.map(normalizePartialEntity);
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

  if (entity.options && typeof entity.options === "object") {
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
 * Parses stage-1 raw LLM response against the v3 partial page schema
 * (path text/LaTeX extraction only, no figure flags, no bounding boxes).
 */
export function parsePartialStructuredOCR(
  rawText: string | null,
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
  const normalized = normalizePartialPage(cleaned);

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
  // array — collapse once, here.
  const parsedData: PartialPageParseResult = {
    ...result.data,
    entities: result.data.entities ?? [],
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
 * above 1), the response is confidently on the native scale — rescale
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
    `[v3-ocr] Native 0-1000 grounding detected (${boxes.length} box(es)); rescaled to 0-1 fractions.`,
  );
}

/** Collects every raw stage-2 box of one item as mutable records. */
function collectStage2Boxes(item: Stage2Item): Record<string, unknown>[] {
  const boxes: Record<string, unknown>[] = [];
  for (const figure of item.questionFigures ?? []) {
    if (figure && typeof figure === "object") {
      boxes.push(figure as unknown as Record<string, unknown>);
    }
  }
  for (const figure of item.solutionFigures ?? []) {
    if (figure && typeof figure === "object") {
      boxes.push(figure as unknown as Record<string, unknown>);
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
    `[v3-ocr] Stage-2 boxes look like a 0-${divideBy === 1000 ? "1000" : "100"} scale; rescaled by 1/${divideBy}. Box sample: ${JSON.stringify(boxes[0])}`,
  );
}

/**
 * One entity stage 2 must analyse. Stage 1 makes NO figure judgement, so
 * every entity carrying transcribable content is sent: stage 2 decides
 * whether each one requires a figure, resolves ambiguity, and assigns the
 * page's diagrams to the correct entity/part.
 *
 * `path: null` is the unlabeled continuation entity. At most one such entity
 * can be addressed (a null stage-2 item binds to exactly one entity), so
 * extra pathless content entities are dropped with a warning — stage 2
 * slip-ups must never fail the page.
 */
export interface Stage2Entity {
  /** Verbatim printed path, or null for the unlabeled continuation entity. */
  path: string[] | null;
  /** Stage-1 question stem text, when printed — stage 2 analyses figure need from it. */
  questionText?: string;
  /** Stage-1 solution body text, when printed — judged independently of the question. */
  solutionText?: string;
  /** Stage-1 printed text of each option, keyed by option letter. */
  optionTexts?: Partial<Record<"A" | "B" | "C" | "D", string>>;
}

type ContentHolder = {
  question?: { text?: string | null } | null;
  solution?: { text?: string | null } | null;
  options?: Record<string, { text?: string | null } | null> | null;
};

/**
 * Builds a stage-2 entity from one content holder, or null when the holder
 * carries nothing worth analysing.
 *
 * A present question/options block is ALWAYS kept — even with empty text —
 * because a block that prints no words is very likely a figure-only block
 * and stage 2 must be told it exists so it can find its diagram. A solution
 * block is kept only when it prints text; a bare answer-row solution
 * (answerValue only) never needs a figure.
 */
function stage2EntityFrom(
  path: string[] | null,
  holder: ContentHolder,
): Stage2Entity | null {
  const hasQuestionBlock = holder.question != null;
  const hasOptionsBlock = holder.options != null;
  const solutionText = holder.solution?.text?.trim() || undefined;
  if (!hasQuestionBlock && !hasOptionsBlock && !solutionText) return null;

  const questionText = holder.question?.text?.trim() || undefined;
  const optionTexts: Partial<Record<"A" | "B" | "C" | "D", string>> = {};
  for (const key of ["A", "B", "C", "D"] as const) {
    const text = holder.options?.[key]?.text?.trim();
    if (text) optionTexts[key] = text;
  }

  return {
    path,
    questionText,
    solutionText,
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
 * Collects EVERY entity stage 2 must analyse, derived from a stage-1 result.
 * The page-top continuation fragment comes first (addressed by its refPath,
 * or the synthetic "@start" slot), followed by the page's entities in
 * printed order. Entities sharing a printed path are merged into one entry.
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
          "[v3-ocr] Multiple unlabeled (continuation) entities carry content; stage 2 can address only the first, dropping the rest.",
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

  // Page-boundary fragment: keyed by refPath when printed, otherwise by the
  // synthetic "@start" slot. There is no endState fragment — the bottom
  // entity's figures live under its own path in `entities`.
  const startFragment = stage1.startState?.obj;
  if (startFragment) {
    const refPath = stage1.startState.refPath;
    push(refPath?.length ? refPath : [START_FRAGMENT_SLOT], startFragment);
  }

  for (const entity of stage1.entities) {
    push(entity.path ?? null, entity);
  }

  return order.map((key) => byKey.get(key)!);
}

/** True when the page has at least one entity stage 2 must analyse. */
export function pageHasAnalyzableEntities(
  stage1: PartialPageParseResult,
): boolean {
  return collectStage2Entities(stage1).length > 0;
}

// ---------------------------------------------------------------------------
// Stage-1 / Stage-2 MERGE
// ---------------------------------------------------------------------------

/**
 * The stage-2 parser has already normalized every box to a 0-1 fraction
 * (native page-wide rescale or per-item repair). This is a pure copy.
 */
function asBoundingBox(
  box: Stage2Item["questionFigures"][number],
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
  return boxes
    .map((box) => asBoundingBox(box))
    .filter((box): box is BoundingBox => box !== null);
}

/**
 * Merges stage-1 text extraction with stage-2 figure analysis into the
 * super-schema shape.
 *
 * Stage 1 is figure-blind; stage 2 owns every figure decision. MERGE RULES
 * (stage-2 slip-ups are tolerated with warnings; they must never fail the
 * page, only degrade figure resolution):
 *  1. Duplicate path in stage-2 items → OcrMergeError (one item per entity is
 *     the binding contract; duplicates are ambiguous, not lossy)
 *  2. Stage-2 item whose path is not in the analysed inventory (see
 *     collectStage2Entities) → WARN + ignore the whole item; its boxes are
 *     hallucinations
 *  3. Stage-2 needsFigure=false → the entity needs no figure: any boxes it
 *     still reported are contradictory and dropped, no failure is recorded
 *  4. Stage-2 noMatchingFigure=true → a figure was required but none on this
 *     page matches: boxes (if any) are dropped and `figureNotFound` is set
 *  5. Stage-2 needsFigure=true with no boxes → `figureNotFound` (the
 *     `figure_unresolved` failure reason downstream)
 *  6. Multiple pathless content entities: only the first can be addressed by
 *     the single null stage-2 item (collectStage2Entities keeps the first)
 *
 * `figureDescription` is carried only when a figure was actually found and
 * kept (≥1 box, no needsFigure=false/noMatchingFigure): stage 2 is the only
 * stage that SEES the figure, so its description is the figure's durable
 * record downstream (figures are never re-sent; the standalone rewrite pass
 * reads this text instead).
 *
 * Boxes arrive as 0-1 fractions (native rescale already applied in the
 * stage-2 parser) — nothing is rescaled here.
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

  const stage2Map = new Map<string, Stage2Item>();
  for (const item of stage2.items ?? []) {
    const key = pathKey(item.path);
    if (stage2Map.has(key)) {
      throw new OcrMergeError(
        `Duplicate stage-2 entry for path ${key === "[]" ? "<unlabeled>" : JSON.stringify(item.path ?? [])}.`,
      );
    }
    if (!analyzedKeys.has(key)) {
      console.warn(
        `[v3-ocr] Stage-2 reported bounding boxes for ${
          key === "[]" ? "the unlabeled continuation entity" : `path ${JSON.stringify(item.path ?? [])}`
        } which was not in the analysed inventory; ignoring that item.` +
          ` Stage-2 item: ${JSON.stringify(item)}`,
      );
      continue;
    }
    stage2Map.set(key, item);
  }

  // Per-path figure resolution + description. Stage 2 is the only stage that
  // SEES the figure, so its description is the durable record of what the
  // localized diagram depicts — but only when a figure was actually FOUND
  // and kept (≥1 box, no needsFigure=false, no noMatchingFigure).
  const figureDescriptionByKey = new Map<string, string>();
  const figureNotFoundByKey = new Map<string, boolean>();
  for (const [key, item] of stage2Map) {
    const describe =
      key === "[]" ? "the unlabeled continuation entity" : `path ${key}`;
    const keptBoxes =
      (item.questionFigures?.length ?? 0) > 0 ||
      (item.solutionFigures?.length ?? 0) > 0 ||
      Object.values(item.optionFigures ?? {}).some(Boolean);

    // needsFigure=false → the entity needs no figure; any boxes are
    // contradictory output and are dropped (no failure recorded).
    // noMatchingFigure=true → a figure was required but none matched; any
    // boxes are untrustworthy and dropped, and the failure is recorded.
    if (item.needsFigure === false || item.noMatchingFigure === true) {
      if (keptBoxes) {
        console.warn(
          `[v3-ocr] Stage-2 reported ${
            item.needsFigure === false ? "needsFigure=false" : "noMatchingFigure=true"
          } for ${describe} but still emitted boxes; ignoring them.`,
        );
      }
      item.questionFigures = [];
      item.solutionFigures = [];
      item.optionFigures = {
        A: undefined,
        B: undefined,
        C: undefined,
        D: undefined,
      };
      item.figureDescription = undefined;
      figureNotFoundByKey.set(key, item.needsFigure === false ? false : true);
      continue;
    }

    if (keptBoxes) {
      figureNotFoundByKey.set(key, false);
      const description = item.figureDescription?.trim();
      if (description) figureDescriptionByKey.set(key, description);
      continue;
    }

    // needsFigure=true with no boxes: the required figure was not resolved.
    // needsFigure absent with no boxes: stage 2 gave no verdict at all — leave
    // the entity's figure state unknown rather than inventing a failure.
    if (item.needsFigure === true) {
      figureNotFoundByKey.set(key, true);
      console.warn(
        `[v3-ocr] Stage-2 judged needsFigure=true for ${describe} but resolved no diagram; marking figureNotFound=true there.`,
      );
    }
  }

  let unlabeledStage1Consumed = false;

  const takeStage2 = (entity: PartialEntity): Stage2Item | undefined => {
    const key = pathKey(entity.path);
    if (key === "[]") {
      // Only the FIRST pathless entity was sent to stage 2 (see
      // collectStage2Entities); later ones must not inherit its boxes.
      if (unlabeledStage1Consumed) return undefined;
      unlabeledStage1Consumed = true;
    }
    return stage2Map.get(key);
  };

  const mergeContent = (
    // questionSchema is assignable to PartialSolution (answerValue is the only
    // extra optional key), so one param type serves both fields.
    content: PartialEntity["solution"],
    stage2Item: Stage2Item | undefined,
    field: "question" | "solution",
    entityPath: string[] | undefined,
    describe?: string,
  ): SuperEntity["question"] | undefined => {
    if (!content) {
      // Stage 1 has no question/solution block at all. Stage 2 may still
      // report figures for it (model hallucination) — ignore them rather
      // than failing the whole page. Only warn so it's visible in logs.
      if (stage2Item) {
        const stage2Figures =
          field === "question"
            ? stage2Item.questionFigures
            : stage2Item.solutionFigures;
        if (stage2Figures?.length) {
          console.warn(
            `[v3-ocr] Stage-2 reported ${field} figures for ${describe ?? describeEntityPath(
              entityPath,
            )} but stage 1 has no ${field} block; ignoring those figures.` +
              ` Stage-2 figures: ${JSON.stringify(stage2Figures)}`,
          );
        }
      }
      return undefined;
    }

    // Stage 2 already cleared contradictory output (needsFigure=false /
    // noMatchingFigure=true), so any remaining boxes are the accepted ones.
    const stage2Figures =
      field === "question"
        ? stage2Item?.questionFigures
        : stage2Item?.solutionFigures;

    return {
      text: content.text,
      figures: toBoundingBoxes(stage2Figures),
      marks: content.marks,
      subject: content.subject,
      isStandalone: content.isStandalone,
      answerValue: content.answerValue,
    };
  };

  const mergeOptions = (
    options: PartialEntity["options"],
    stage2Item: Stage2Item | undefined,
    entityPath: string[] | undefined,
    describe?: string,
  ): StructuredPageParseResult["entities"][number]["options"] => {
    if (!options) {
      // Stage 1 has no options block. Stage 2 may still report option
      // figures (model hallucination) — ignore them rather than failing.
      if (stage2Item?.optionFigures) {
        const orphanKeys = Object.entries(stage2Item.optionFigures).filter(
          ([, fig]) => Boolean(fig),
        );
        if (orphanKeys.length > 0) {
          console.warn(
            `[v3-ocr] Stage-2 reported option figures for keys ${orphanKeys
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

    const mergedOptions: Record<string, OptionContent> = {};
    for (const key of ["A", "B", "C", "D"] as const) {
      const option = options[key];
      if (!option) {
        // Option exists nowhere in stage 1 — stage 2 may still report one
        // (model hallucination); ignore it.
        if (stage2Item?.optionFigures?.[key]) {
          console.warn(
            `[v3-ocr] Stage-2 reported option ${key} figure but stage 1 has no such option; ignoring.` +
              ` Stage-2 optionFigures: ${JSON.stringify(stage2Item.optionFigures)}`,
          );
        }
        continue;
      }
      const stage2Figure = stage2Item?.optionFigures?.[key];
      const figure = stage2Figure ? asBoundingBox(stage2Figure) : null;
      mergedOptions[key] = figure
        ? { text: option.text, figure }
        : { text: option.text };
    }
    return Object.keys(mergedOptions).length > 0 ? mergedOptions : undefined;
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

    return {
      path: entity.path,
      passage: entity.passage,
      question,
      solution,
      options,
      answerKey: entity.answerKey,
      figureDescription:
        figureDescriptionByKey.get(pathKey(entity.path)) ?? undefined,
      figureNotFound: figureNotFoundByKey.get(pathKey(entity.path)) ?? undefined,
    };
  });

  /**
   * Merges the page-TOP state: the continuation fragment's content is filled
   * with stage-2 boxes exactly like an entity's, keyed by the fragment's own
   * key (refPath, or the synthetic "@start" slot).
   */
  const mergeStartState = (): SuperStartState => {
    const state = stage1.startState;
    const refPath = state.refPath?.length ? state.refPath : null;
    const fragment = state.obj;
    if (!fragment) {
      return { refPath, obj: null };
    }
    const key = refPath ? pathKey(refPath) : pathKey([START_FRAGMENT_SLOT]);
    const stage2Item = stage2Map.get(key);
    const describe = refPath
      ? `page-boundary fragment of ${describeEntityPath(refPath)}`
      : "the page-top continuation fragment";

    const question = mergeContent(
      fragment.question,
      stage2Item,
      "question",
      refPath ?? undefined,
      describe,
    );
    const solution = mergeContent(
      fragment.solution,
      stage2Item,
      "solution",
      refPath ?? undefined,
      describe,
    );
    const options = mergeOptions(fragment.options, stage2Item, refPath ?? undefined, describe);

    return {
      refPath,
      obj: {
        passage: fragment.passage,
        question,
        solution,
        options,
        answerKey: fragment.answerKey,
        figureDescription: figureDescriptionByKey.get(key) ?? undefined,
        figureNotFound: figureNotFoundByKey.get(key) ?? undefined,
      },
    };
  };

  return {
    pageNo: stage1.pageNo,
    isRelevant: stage1.isRelevant,
    startState: mergeStartState(),
    endState: {
      refPath: stage1.endState.refPath?.length ? stage1.endState.refPath : null,
    },
    sections: stage1.sections,
    entities: mergedEntities,
  };
}

function describeEntityPath(path: string[] | undefined): string {
  return path && path.length > 0
    ? `path ${JSON.stringify(path)}`
    : "the unlabeled continuation entity";
}
