/**
 * ANSWER-KEY ADJUDICATOR â€” the model call behind the last gap of the
 * answer-key path normalizer.
 *
 * The deterministic rules in `ocr-page/page-kind.ts` decide every case that
 * leaves structural evidence (an MCQ parent, an all-annotated file, a
 * solutions page, a numbering stream). What remains is genuinely uncertain
 * from structure alone, e.g. one entry printed "19.c <working>" inside an
 * otherwise ordinary-looking question page, with no neighbour to compare, no
 * options on question 19 and no "Solutions" header. Guessing there is how a
 * real sub-question 19(c) gets destroyed.
 *
 * So those few cases â€” never the whole document â€” go to ONE small structured
 * call with tight context (the entry, its page neighbours, whether the parent
 * prints options/question content, the page kind). The model answers only
 * "answer-key" or "sub-question".
 *
 * Hard boundaries:
 *  - the model can only answer about keys we sent; unknown keys are discarded;
 *  - it can only choose between the two verdicts, never a letter (the letter is
 *    the one actually printed) and never a path;
 *  - any failure (network, schema, timeout) leaves the deterministic default
 *    in place (ambiguous -> keep the printed path). The pass must never fail a
 *    document or corrupt one.
 */
import { z } from "zod";
import { GeminiLLMService } from "@/services/llm/gemini.service";
import type { StructuredJsonOptions } from "@/services/llm/base";
import {
  extractJsonPayload,
  nullsToUndefined,
  tryParseJson,
} from "../ocr-page/utils";
import type {
  AmbiguousAnswerKey,
  AnswerKeyVerdict,
} from "../ocr-page/page-kind";

/** One call covers at most this many cases; the tail stays deterministic. */
export const MAX_ADJUDICATION_CASES = 25;

const decisionSchema = z.object({
  key: z.string(),
  verdict: z.enum(["answer-key", "sub-question"]),
  // `nullsToUndefined` drops null fields before validation, so both are
  // optional on top of nullable.
  reason: z.string().nullable().optional(),
});

export const answerKeyAdjudicationSchema = z.object({
  decisions: z.array(decisionSchema).nullable().optional(),
});

export type AnswerKeyDecision = z.infer<typeof decisionSchema>;

const rawJsonSchema = {
  type: "object",
  properties: {
    decisions: {
      type: ["array", "null"],
      items: {
        type: "object",
        properties: {
          key: { type: "string" },
          verdict: { enum: ["answer-key", "sub-question"] },
          reason: { type: ["string", "null"] },
        },
        required: ["key", "verdict", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["decisions"],
  additionalProperties: false,
} as const;

export const answerKeyAdjudicationJsonSchema: StructuredJsonOptions = {
  name: "answer_key_label_adjudication",
  schema: rawJsonSchema,
  strict: true,
};

/** JSON-safe shape persisted in `extraction_steps`. */
export interface AnswerKeyAdjudicationCache {
  decisions: Array<{
    key: string;
    verdict: AnswerKeyVerdict;
    reason?: string;
  }>;
  /** Keys the model did not answer (kept on the deterministic default). */
  unresolved: string[];
  /** True when the call failed and produced no verdicts at all. */
  failed: boolean;
}

function describeCase(testCase: AmbiguousAnswerKey, index: number): string {
  const neighbours = testCase.neighbours
    .map((neighbour) => `      neighbour path ${neighbour.path}: "${neighbour.preview}"`)
    .join("\n");
  return [
    `${index + 1}. key: ${JSON.stringify(testCase.key)}`,
    `   printed path: ${JSON.stringify(testCase.path)} (trailing segment ${JSON.stringify(testCase.letter)})`,
    `   page kind: ${JSON.stringify(testCase.pageKind)} (file ${testCase.fileId}, page ${testCase.pageNo})`,
    `   entry text: "${testCase.contentPreview}"`,
    neighbours || "      (no neighbouring entry on this page)",
    `   parent path prints A-D options elsewhere: ${testCase.parentPrintsOptions}`,
    `   parent path prints question content elsewhere: ${testCase.parentPrintsQuestion}`,
    `   why the structural rules stood down: ${testCase.reasons.join(", ")}`,
  ].join("\n");
}

export function buildAnswerKeyAdjudicationPrompt(
  cases: readonly AmbiguousAnswerKey[],
): string {
  const described = cases
    .map((testCase, index) => describeCase(testCase, index))
    .join("\n\n");

  return `You are auditing OCR labels from a scanned exam/answer-key document. Each case below is ONE printed entry whose transcription has a trailing single letter of the path, e.g. path ["19","c"] for the printed line "19.c <working>".

Read each case and decide what that trailing letter IS. There are exactly two readings:

1. "answer-key" â€” the letter is the CORRECT OPTION printed after the question number. Solutions/hints papers print "<serial><letter> <working>", e.g. "19.c Using v=u+at ..." means question 19, correct option C, followed by the working. Signals: the parent question is multiple choice; the entry is worked solution/hint prose rather than a fresh question; neighbouring entries carry a letter the same way; the same serial is not subdivided anywhere in the document.

2. "sub-question" â€” the letter is a real sub-part label of the parent question, e.g. question 19 has parts (a) and (b), each with its own stem. Signals: the entry opens with its own distinct question text, the parent is not multiple choice, or the document prints several ordered letters under the same parent.

Rules for deciding:
- Judge ONLY from the case content and its neighbours. Do not invent text, options, answers or paths.
- A trailing letter under a MULTIPLE-CHOICE parent is always the answer key.
- If the entry reads as a question a student must answer (its own prompt, its own options), it is a sub-question.
- If the entry reads as a worked answer, hint, or explanation, it is the answer key.
- If you truly cannot tell, answer "sub-question": keeping a printed label is the safe outcome.

## Cases
${described}

## Output
One JSON object: { "decisions": [ { "key": <echo the key exactly>, "verdict": "answer-key"|"sub-question", "reason": string|null } ] }
- Exactly one decision per case, echoing its key verbatim.
- Never return a key that is not listed. Never return a letter or a path.`;
}

/** Parses and validates a raw model answer against the cases we sent. */
export function parseAnswerKeyDecisions(
  raw: string | null,
  cases: readonly AmbiguousAnswerKey[],
): Map<string, AnswerKeyVerdict> | null {
  if (!raw?.trim()) return null;
  let parsed = tryParseJson(raw.trim());
  if (!parsed.ok) {
    const payload = extractJsonPayload(
      raw.replace(/<think[\s\S]*?<\/think>/gi, ""),
    );
    parsed = tryParseJson(payload);
  }
  if (!parsed.ok) return null;

  const cleaned = nullsToUndefined(parsed.json);
  const result = answerKeyAdjudicationSchema.safeParse(cleaned);
  if (!result.success) return null;

  const allowed = new Set(cases.map((testCase) => testCase.key));
  const verdicts = new Map<string, AnswerKeyVerdict>();
  for (const decision of result.data.decisions ?? []) {
    if (!allowed.has(decision.key)) continue;
    // First answer per key wins: a duplicated key cannot flip a verdict.
    if (!verdicts.has(decision.key)) verdicts.set(decision.key, decision.verdict);
  }
  return verdicts;
}

export interface AnswerKeyAdjudicationOutcome {
  verdicts: Map<string, AnswerKeyVerdict>;
  cache: AnswerKeyAdjudicationCache;
}

/**
 * Adjudicates the ambiguous cases with one model call. Never throws: on any
 * failure the returned verdict map is empty and the caller keeps the
 * deterministic default.
 */
export async function adjudicateAnswerKeyLabels(
  llmService: GeminiLLMService,
  cases: readonly AmbiguousAnswerKey[],
): Promise<AnswerKeyAdjudicationOutcome> {
  const batch = cases.slice(0, MAX_ADJUDICATION_CASES);
  if (batch.length === 0) {
    return {
      verdicts: new Map(),
      cache: { decisions: [], unresolved: [], failed: false },
    };
  }

  try {
    const raw = await llmService.call(
      buildAnswerKeyAdjudicationPrompt(batch),
      undefined,
      [],
      answerKeyAdjudicationJsonSchema,
    );
    const verdicts = parseAnswerKeyDecisions(raw, batch);
    if (!verdicts) {
      return {
        verdicts: new Map(),
        cache: {
          decisions: [],
          unresolved: batch.map((testCase) => testCase.key),
          failed: true,
        },
      };
    }
    const decisions: AnswerKeyAdjudicationCache["decisions"] = [];
    const unresolved: string[] = [];
    for (const testCase of batch) {
      const verdict = verdicts.get(testCase.key);
      if (!verdict) {
        unresolved.push(testCase.key);
        continue;
      }
      decisions.push({ key: testCase.key, verdict });
    }
    return { verdicts, cache: { decisions, unresolved, failed: false } };
  } catch {
    return {
      verdicts: new Map(),
      cache: {
        decisions: [],
        unresolved: batch.map((testCase) => testCase.key),
        failed: true,
      },
    };
  }
}



