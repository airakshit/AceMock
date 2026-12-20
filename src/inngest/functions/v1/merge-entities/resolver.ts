/**
 * V1 LLM RESOLVER â€” the final safety net of the merger.
 *
 * Entities the pure stitcher could not resolve (orphan fragments, unlabeled
 * continuations, unmatched answer rows, questions with no usable content)
 * are sent to a dedicated Gemini call with neighboring context, and whatever
 * it salvages is converted into insertable ResolvedQuestions BEFORE the
 * database step. The resolver never edits successfully stitched questions â€”
 * it only works on the leftovers.
 */
import { z } from "zod";
import { GeminiLLMService } from "@/services/llm/gemini.service";
import type { StructuredJsonOptions } from "@/services/llm/base";
import {
  extractJsonPayload,
  nullsToUndefined,
  tryParseJson,
} from "../ocr-page/utils";
import type { UnresolvedEntity } from "./types";
import type { ResolvedQuestion } from "./types";
import type { QuestionOptionData } from "@/features/questions/types";
import { buildReadiness, deriveFigureFailureReason } from "./readiness";
import { formatPathDisplay } from "../ocr-page/path-utils";
import {
  OPTION_CORRECT_REASONS,
  OPTION_SLOTS,
} from "../ocr-page/partial-schemas";

// ---------------------------------------------------------------------------
// Resolver output schema (all-required + nullable unions for strict mode)
// ---------------------------------------------------------------------------

const resolvedOptionSchema = z.object({
  label: z.string().nullable(),
  text: z.string().nullable(),
  isCorrect: z.boolean().nullable(),
  correctReason: z.enum(OPTION_CORRECT_REASONS).nullable(),
});
export const resolverEntityResultSchema = z.object({
  id: z.string(),
  action: z.enum(["resolve", "discard"]),
  questionText: z.string().nullable(),
  options: resolvedOptionSchema.array().nullable(),
  correctOption: z
    .string()
    .nullable()
    .refine(
      (value) => value === null || ["A", "B", "C", "D"].includes(value),
      { message: "correctOption must be A, B, C, D or null" },
    ),
  solutionText: z.string().nullable(),
  answerValue: z.union([z.string(), z.number()]).nullable(),
  subject: z
    .string()
    .nullable()
    .refine(
      (value) =>
        value === null ||
        ["maths", "physics", "chemistry", "grammar", "comprehension"].includes(
          value,
        ),
      { message: "unknown subject" },
    ),
  marks: z.number().int().positive().nullable(),
  notes: z.string().nullable(),
});

export const resolverRootSchema = z.object({
  results: z.array(resolverEntityResultSchema).nullable(),
});

export type ResolverEntityResult = z.infer<typeof resolverEntityResultSchema>;
export type ResolverRoot = z.infer<typeof resolverRootSchema>;

const resolverRawJsonSchema = {
  type: "object",
  properties: {
    results: {
      type: ["array", "null"],
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          action: { enum: ["resolve", "discard"] },
          questionText: { type: ["string", "null"] },
          options: {
            type: ["array", "null"],
            items: {
              type: "object",
              properties: {
                label: { type: ["string", "null"] },
                text: { type: ["string", "null"] },
                isCorrect: { type: ["boolean", "null"] },
                correctReason: {
                  type: ["string", "null"],
                  enum: [...OPTION_CORRECT_REASONS, "null"],
                },
              },
              required: ["label", "text", "isCorrect", "correctReason"],
              additionalProperties: false,
            },
          },          correctOption: { type: ["string", "null"], enum: ["A", "B", "C", "D", "null"] },
          solutionText: { type: ["string", "null"] },
          answerValue: { type: ["string", "number", "null"] },
          subject: {
            type: ["string", "null"],
            enum: ["maths", "physics", "chemistry", "grammar", "comprehension", "null"],
          },
          marks: { type: ["integer", "null"], minimum: 1 },
          notes: { type: ["string", "null"] },
        },
        required: [
          "id",
          "action",
          "questionText",
          "options",
          "correctOption",
          "solutionText",
          "answerValue",
          "subject",
          "marks",
          "notes",
        ],
        additionalProperties: false,
      },
    },
  },
  required: ["results"],
  additionalProperties: false,
} as const;

export const resolverJsonSchema: StructuredJsonOptions = {
  name: "unresolved_entity_resolver",
  schema: resolverRawJsonSchema,
  strict: true,
};

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

/**
 * Key for one page's raw text. It MUST include the file: page numbers restart
 * per file, so a pageNo-only map hands the resolver page 3 of the WRONG paper
 * (and the resolver is asked to "transcribe the question in full" â€” which is
 * exactly how one file's wording ends up on another file's question).
 */
export function rawTextKey(fileId: string, pageNo: number): string {
  return `${fileId}#${pageNo}`;
}

export interface ResolutionContext {
  unresolved: UnresolvedEntity[];
  /** Raw OCR text of the page each unresolved entity was printed on, keyed by `rawTextKey`. */
  pageRawTexts: Map<string, string | null>;
  /** Preview of resolved questions adjacent to the fragment (read order). */
  neighbors: Map<string, { previousLabel?: string; previousText?: string; nextLabel?: string; nextText?: string }>;
}

function truncate(text: string | null | undefined, max = 1200): string {
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max)}â€¦` : text;
}

function describeEntity(entity: UnresolvedEntity["entity"]): unknown {
  return {
    path: entity.path ?? null,
    passage: entity.passage ? { text: entity.passage.text } : null,
    question: entity.question
      ? { text: entity.question.text ?? null }
      : null,
    solution: entity.solution
      ? {
          text: entity.solution.text ?? null,
          answerValue: entity.solution.answerValue ?? null,
        }
      : null,
    options: entity.options
      ? entity.options.map((option) => ({
          label: option.label ?? null,
          text: option.text ?? null,
          isCorrect: option.isCorrect === true,
          correctReason: option.correctReason ?? null,
        }))
      : null,
    answerKey: entity.answerKey ?? null,
  };
}

export function buildResolutionPrompt(context: ResolutionContext): string {
  const items = context.unresolved
    .map((entry, index) => {
      const neighbor = context.neighbors.get(entry.id);
      return [
        `${index + 1}. id: "${entry.id}" (page ${entry.pageNo})`,
        `   problem: ${entry.reasons.join("; ") || "unresolved"}`,
        `   entity: ${JSON.stringify(describeEntity(entry.entity))}`,
        neighbor?.previousText
          ? `   previous resolved question (${neighbor.previousLabel ?? "?"}): "${truncate(neighbor.previousText, 300)}"`
          : null,
        neighbor?.nextText
          ? `   next resolved question (${neighbor.nextLabel ?? "?"}): "${truncate(neighbor.nextText, 300)}"`
          : null,
        `   raw OCR of page ${entry.pageNo} (file "${entry.fileId}"): "${truncate(
          context.pageRawTexts.get(rawTextKey(entry.fileId, entry.pageNo)) ?? null,
        )}"`,
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");

  return `You are completing a question-extraction pipeline. An OCR + stitching pass over a scanned exam produced the entities below that could not be automatically resolved (fragments continuing across pages, unlabeled content, unmatched answer keys, empty text).

Your job: decide for EACH entity whether it contains a real question worth keeping, and if so output the COMPLETE question content (merging split fragments across the supplied context). Precision over coverage:
- If the material is a headline, instruction, continuation tail without any actual question, duplicated junk, or unreadable, choose "discard".
- If it is a real question (even partially incomplete), choose "resolve" and transcribe the question IN FULL, inferring any numbering continuation from the neighboring questions listed for context. Fix obvious split-sentence continuations by joining the fragment to its parent question text where context makes the join unambiguous.
- Use ONLY the entity's own page text and its neighbouring questions. Each item names the file it was printed in; a document can hold several papers that re-print the same question numbers, so wording from another file is never this entity's text.
- Do NOT invent options, answers, solutions, marks or subject that are not visible or inferable from context â€” leave those keys null.
- Keep math in KaTeX ($...$ / $$...$$, \\\\ce{} for chemistry), every backslash doubled in JSON. Transcribe verbatim otherwise.
- Match the numbering style of neighboring questions for text like "(ii)".

## Entities
${items}

## Output
One JSON object: { "results": [ { "id": <echo one id per entity>, "action": "resolve"|"discard", "questionText": string|null, "options": [{ "label": string|null, "text": string|null, "isCorrect": boolean|null, "correctReason": "printed-answer-key"|"printed-tick"|"printed-filled-circle"|"printed-answer-mark"|"answer-value-match"|"solution-statement"|"inferred"|null }]|null, "correctOption": "A"|"B"|"C"|"D"|null, "solutionText": string|null, "answerValue": string|number|null, "subject": "maths"|"physics"|"chemistry"|"grammar"|"comprehension"|null, "marks": integer|null, "notes": string|null } ] }
- Output ONE result object per input entity, echoing its id exactly.
- "options" null when the question is not multiple-choice.`;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface ResolutionOutcome {
  /** Resolved questions salvageable from the leftovers. */
  resolved: ResolvedQuestion[];
  /** Entries the resolver chose to discard or failed to parse. */
  discarded: Array<{ id: string; notes?: string }>;
  /** Ids of unresolved entities that failed resolution entirely. */
  failed: string[];
}

export async function resolveUnresolvedEntities(
  llmService: GeminiLLMService,
  unresolved: UnresolvedEntity[],
  context: {
    pageRawTexts: Map<string, string | null>;
    neighbors: Map<
      string,
      {
        previousLabel?: string;
        previousText?: string;
        nextLabel?: string;
        nextText?: string;
      }
    >;
  },
): Promise<ResolutionOutcome> {
  if (unresolved.length === 0) {
    return { resolved: [], discarded: [], failed: [] };
  }

  const raw = await llmService.call(
    buildResolutionPrompt({ unresolved, ...context }),
    undefined,
    [],
    resolverJsonSchema,
  );

  const parsed = parseResolverResponse(raw);
  if (!parsed) {
    return {
      resolved: [],
      discarded: [],
      failed: unresolved.map((entry) => entry.id),
    };
  }

  const byId = new Map(unresolved.map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  const resolved: ResolvedQuestion[] = [];
  const discarded: ResolutionOutcome["discarded"] = [];
  const failed: string[] = [];

  for (const result of parsed.results ?? []) {
    const entry = byId.get(result.id);
    if (!entry) continue;
    seen.add(result.id);

    if (result.action !== "resolve") {
      discarded.push({ id: result.id, notes: result.notes ?? undefined });
      continue;
    }

    const questionText = (result.questionText ?? "").trim();
    const options = buildResolverOptions(result.options);
    if (!questionText && options.length === 0) {
      discarded.push({ id: result.id, notes: "resolver returned empty content" });
      continue;
    }

    // Cross-check: if the solution's final answer value matches an option
    // text, that option is the correct one (physics/math worked answers).
    const finalValue = result.answerValue !== null
      ? String(result.answerValue).trim()
      : null;
    // A page that marks the answer on the option itself (a tick) states the
    // same thing an answer key does; the slot is the marked option's position
    // among the options that carry text (buildResolverOptions skips the rest).
    const markedOption = (() => {
      let slot = 0;
      for (const option of result.options ?? []) {
        if (!option.text?.trim()) continue;
        const key = OPTION_SLOTS[slot];
        if (option.isCorrect === true) return key;
        slot += 1;
      }
      return undefined;
    })();

    const crossCheckOption = finalValue !== null
      ? options.find(
          (opt) => opt.text !== null && opt.text.trim() === finalValue,
        )?.key
      : undefined;

    // The answer evidence that is actually persisted, so readiness agrees
    // with the saved `correctOption`.
    const answerKey =
      result.correctOption ?? markedOption ?? crossCheckOption ?? null;

    const readiness = buildReadiness(
      {
        question: questionText,
        questionFigureCount: 0,
        hasOptions: options.length > 0,
        optionCount: options.length,
        solution: result.solutionText,
        answerKey,
        answerValue:
          result.answerValue !== null ? String(result.answerValue) : null,
      },
      deriveFigureFailureReason({
        figureNotFound: entry.entity.figureNotFound,
      }),
    );
    const failureReasons = readiness.failureReasons;

    resolved.push({
      fileId: entry.fileId,
      pageNos: [entry.pageNo],
      path: entry.entity.path ?? [],
      label: formatPathDisplay(entry.entity.path ?? null) || "(resolved)",
      pathKey: `resolved:${result.id}`,
      question: questionText,
      options,
      // Null when nothing evidences the answer â€” never defaulted to the
      // first option or "A".
      correctOption: answerKey,
      marks: result.marks ?? 1,
      subject: result.subject ?? undefined,
      hint: null,
      solution: result.solutionText,
      answerValue: result.answerValue !== null ? String(result.answerValue) : null,
      // Resolver-recovered questions carry no figure-resolution data; a
      // resolver can never confirm a figure, so mark it unresolved until a
      // human confirms otherwise.
      figureNotFound: entry.entity.figureNotFound === true,
      failureReasons,
      needsReview: true,
      reviewReasons: [
        ...(entry.reasons.length ? entry.reasons : ["resolver-recovered"]),
        result.notes ? `resolver-notes:${result.notes}` : "",
      ].filter(Boolean),
      isReady: readiness.isReady,
    });
  }

  for (const entry of unresolved) {
    if (!seen.has(entry.id)) failed.push(entry.id);
  }

  return { resolved, discarded, failed };
}

function parseResolverResponse(raw: string | null): ResolverRoot | null {
  if (!raw?.trim()) return null;
  let parsed = tryParseJson(raw.trim());
  if (!parsed.ok) {
    const payload = extractJsonPayload(raw.replace(/<think[\s\S]*?<\/think>/gi, ""));
    parsed = tryParseJson(payload);
  }
  if (!parsed.ok) return null;

  const cleaned = nullsToUndefined(parsed.json);
  const result = resolverRootSchema.safeParse(cleaned);
  return result.success ? result.data : null;
}

function buildResolverOptions(
  options: ResolverEntityResult["options"],
): QuestionOptionData[] {
  if (!options) return [];
  const out: QuestionOptionData[] = [];
  for (const option of options) {
    const text = option.text?.trim();
    // Resolver-recovered questions carry no cropped figures, so the option
    // diagram is always null here.
    if (text) out.push({ key: OPTION_SLOTS[out.length], text, diagram: null });
    if (out.length === OPTION_SLOTS.length) break;
  }
  return out;
}



