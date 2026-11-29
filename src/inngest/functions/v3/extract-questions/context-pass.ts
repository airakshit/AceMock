/**
 * V3 CONTEXT PASS — the post-stitch review of question CONTENT.
 *
 * Once every page has been OCR'd, stitched across page boundaries and had
 * its figures reconciled, two kinds of uncertainty can remain:
 *
 *  1. `missing_figure` — stage 1 and/or stage 2 said the content needs a
 *     figure, but no diagram was localized for it. A sub-question often
 *     depends on the figure printed with its PARENT stem (the parent owns
 *     the diagram; the child only refers back to it).
 *  2. `incomplete_text` — the extracted text reads as cut off or lacking a
 *     premise (a mangled cross-page join, a stem that starts mid-sentence).
 *
 * This pass sends an LLM only TEXT: the question, its issues, the nearest
 * parent stem, stage-2 figure DESCRIPTIONS (never an image) and the
 * neighbouring questions. It asks two things per entry:
 *
 *  - does the child require the parent's figure?
 *  - for `incomplete_text`, can the text now be completed? The model MUST
 *    state resolved or unresolved — a silent "keep as is" is not accepted.
 *
 * Nothing here invents content: a wrong "resolved" or a wrong parent-figure
 * claim is worse than leaving the issue standing.
 */
import { z } from "zod";
import type { GeminiLLMService } from "@/services/llm/gemini.service";
import type { StructuredJsonOptions } from "@/services/llm/base";
import { extractJsonPayload, tryParseJson } from "../ocr-page/utils";
import type { EntityIssue } from "../ocr-page/super-schema";
import {
  buildFailureReasons,
  deriveFigureFailureReason,
  deriveReadiness,
  deriveTextFailureReason,
} from "./readiness";
import type { ResolvedQuestion } from "./types";

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export interface ContextPassNeighbor {
  role: "previous" | "next";
  label: string;
  question: string;
  figureDescriptions: string[];
}

export interface ContextPassEntry {
  id: string;
  label: string;
  question: string;
  options: string[];
  issues: EntityIssue[];
  parent?: {
    label: string;
    question: string;
    figureDescriptions: string[];
  };
  neighbors: ContextPassNeighbor[];
}

// ---------------------------------------------------------------------------
// Output schema (tolerant parsing — this pass must never fail the document)
// ---------------------------------------------------------------------------

export const contextVerdictSchema = z.object({
  id: z.string(),
  requiresParentFigure: z.boolean().default(false),
  figureNotes: z.string().nullish(),
  textStatus: z
    .enum(["resolved", "unresolved", "not_applicable"])
    .default("not_applicable"),
  resolvedText: z.string().nullish(),
  notes: z.string().nullish(),
});

export const contextPassRootSchema = z.object({
  results: z.array(contextVerdictSchema).nullish(),
});

export type ContextPassVerdict = z.infer<typeof contextVerdictSchema>;

const contextPassRawJsonSchema = {
  type: "object",
  properties: {
    results: {
      type: ["array", "null"],
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          requiresParentFigure: { type: "boolean" },
          figureNotes: { type: ["string", "null"] },
          textStatus: {
            type: "string",
            enum: ["resolved", "unresolved", "not_applicable"],
          },
          resolvedText: { type: ["string", "null"] },
          notes: { type: ["string", "null"] },
        },
        required: [
          "id",
          "requiresParentFigure",
          "figureNotes",
          "textStatus",
          "resolvedText",
          "notes",
        ],
        additionalProperties: false,
      },
    },
  },
  required: ["results"],
  additionalProperties: false,
} as const;

export const contextPassJsonSchema: StructuredJsonOptions = {
  name: "question_context_review",
  schema: contextPassRawJsonSchema,
  strict: true,
};

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

function truncate(text: string | null | undefined, max = 1200): string {
  if (!text) return "";
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

export function buildContextPassPrompt(entries: ContextPassEntry[]): string {
  const blocks = entries
    .map((entry, index) => {
      const lines: string[] = [
        `${index + 1}. id: "${entry.id}" — ${entry.label}`,
        `   issues: ${JSON.stringify(entry.issues)}`,
        `   question: "${truncate(entry.question)}"`,
      ];
      if (entry.options.length > 0) {
        lines.push(`   options: ${JSON.stringify(entry.options)}`);
      }
      if (entry.parent) {
        lines.push(
          `   parent stem (${entry.parent.label}): "${
            truncate(entry.parent.question, 500) || "(no printed text)"
          }"`,
        );
        lines.push(
          entry.parent.figureDescriptions.length > 0
            ? `   parent figure description: ${JSON.stringify(
                entry.parent.figureDescriptions.map((d) => truncate(d, 400)),
              )}`
            : "   parent figure description: (none resolved for the parent)",
        );
      } else {
        lines.push("   parent stem: (none — this is a top-level question)");
      }
      for (const neighbor of entry.neighbors) {
        lines.push(
          `   ${neighbor.role} question (${neighbor.label}): "${truncate(
            neighbor.question,
            300,
          )}"`,
        );
        if (neighbor.figureDescriptions.length > 0) {
          lines.push(
            `   ${neighbor.role} figure description: ${JSON.stringify(
              neighbor.figureDescriptions.map((d) => truncate(d, 300)),
            )}`,
          );
        }
      }
      return lines.join("\n");
    })
    .join("\n\n");

  return `You are the CONTEXT REVIEW stage of an exam-question extraction pipeline. The pages have already been OCR'd, stitched across page boundaries and figure-analysed. You receive NO images — only extracted text and stage-2 figure DESCRIPTIONS.

For EVERY entry below answer two things:

## 1. requiresParentFigure
true ONLY when the entry's own content cannot be understood or answered without the FIGURE described for its parent stem — for example a sub-part of a parent question that says "In the given circuit…" where the circuit was printed with the parent. Set false when:
- the entry is self-contained, or
- the entry already has its own figure, or
- no parent figure is described, or
- the only link is that the entry sits next to the parent.
A figure merely printed near the parent is NOT evidence. Never claim a dependency you cannot support from the text.

## 2. Text status (only when the issues contain "incomplete_text")
Redo the question text using the entry's fragments plus the supplied context, and state one of:
- "resolved" + "resolvedText": the text is now a COMPLETE, faithful question. Fix split joins, restore a premise the context supplies explicitly, and keep every number, option and formula exactly as extracted. Never invent content.
- "unresolved": the context is still not enough to reconstruct the text. Leave the text unchanged and set resolvedText null.
- "not_applicable": the entry has no "incomplete_text" issue.
A false "resolved" is worse than leaving the issue standing.

## 3. notes
One short sentence describing your decision (null when there is nothing to say).

## Entries
${blocks}

## Output
One JSON object: { "results": [ { "id": <echo the id>, "requiresParentFigure": true|false, "figureNotes": string|null, "textStatus": "resolved"|"unresolved"|"not_applicable", "resolvedText": string|null, "notes": string|null } ] }
Output exactly ONE result per entry, echoing its id. Keep math in KaTeX ($...$ / $$...$$, \\ce{} for chemistry) and double every backslash inside JSON strings.`;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface ContextPassOutcome {
  verdicts: ContextPassVerdict[];
  /** Ids whose verdict could not be parsed at all. */
  failed: string[];
}

export function parseContextPassResponse(
  raw: string | null,
): ContextPassVerdict[] | null {
  if (!raw?.trim()) return null;
  let parsed = tryParseJson(raw.trim());
  if (!parsed.ok) {
    const payload = extractJsonPayload(
      raw.replace(/<think[\s\S]*?<\/think>/gi, ""),
    );
    parsed = tryParseJson(payload);
  }
  if (!parsed.ok) return null;
  const result = contextPassRootSchema.safeParse(parsed.json);
  return result.success ? (result.data.results ?? []) : null;
}

export async function reviewQuestionContext(
  llmService: GeminiLLMService,
  entries: ContextPassEntry[],
): Promise<ContextPassOutcome> {
  if (entries.length === 0) return { verdicts: [], failed: [] };

  const raw = await llmService.call(
    buildContextPassPrompt(entries),
    undefined,
    [],
    contextPassJsonSchema,
  );

  const parsed = parseContextPassResponse(raw);
  if (!parsed) {
    return { verdicts: [], failed: entries.map((entry) => entry.id) };
  }

  const known = new Set(entries.map((entry) => entry.id));
  const seen = new Set<string>();
  const verdicts: ContextPassVerdict[] = [];
  for (const verdict of parsed) {
    if (!known.has(verdict.id) || seen.has(verdict.id)) continue;
    seen.add(verdict.id);
    verdicts.push(verdict);
  }

  return {
    verdicts,
    failed: entries
      .map((entry) => entry.id)
      .filter((id) => !seen.has(id)),
  };
}

// ---------------------------------------------------------------------------
// Application — updates resolved questions in place
// ---------------------------------------------------------------------------

export interface ContextPassApplication {
  entriesReviewed: number;
  parentFiguresInherited: number;
  textsResolved: number;
  textsUnresolved: number;
}

function dedupeBoxes(
  existing: ResolvedQuestion["questionFigures"],
  incoming: NonNullable<ResolvedQuestion["questionFigures"]>,
): NonNullable<ResolvedQuestion["questionFigures"]> {
  const boxes = existing ? [...existing] : [];
  for (const box of incoming) {
    if (
      !boxes.some(
        (current) =>
          current.xMin === box.xMin &&
          current.yMin === box.yMin &&
          current.xMax === box.xMax &&
          current.yMax === box.yMax,
      )
    ) {
      boxes.push(box);
    }
  }
  return boxes;
}

/** Recomputes readiness + failure reasons after this pass changed content. */
function refreshReadiness(question: ResolvedQuestion): void {
  question.figureNotFound =
    question.issues?.includes("missing_figure") || undefined;

  const readiness = deriveReadiness({
    question: question.question,
    questionFigureCount: question.questionFigures?.length ?? 0,
    hasOptions: question.options.length > 0 || question.correctOption != null,
    optionCount: question.options.length,
    solution: question.solution ?? null,
    answerKey: question.correctOption,
    answerValue: question.answerValue ?? null,
  });

  // An unresolved `incomplete_text` is persisted on the row (not just
  // logged): it lands in `not_ready_reason` and keeps the question unready.
  const incompleteText = question.issues?.includes("incomplete_text") === true;

  question.isReady = readiness.isReady && !incompleteText;
  question.failureReasons = buildFailureReasons(
    readiness.reasons,
    deriveFigureFailureReason({ figureNotFound: question.figureNotFound }),
    deriveTextFailureReason(incompleteText),
  );
}

export function applyContextPass(
  questions: ResolvedQuestion[],
  verdicts: ContextPassVerdict[],
): ContextPassApplication {
  const byId = new Map(verdicts.map((verdict) => [verdict.id, verdict]));
  const applied: ContextPassApplication = {
    entriesReviewed: verdicts.length,
    parentFiguresInherited: 0,
    textsResolved: 0,
    textsUnresolved: 0,
  };

  for (const question of questions) {
    const id = question.recordKey ?? question.pathKey;
    const verdict = byId.get(id);
    if (!verdict) continue;

    // 1. Parent-figure dependency. The figure exists on the parent, so the
    //    child's missing_figure issue is satisfied and the parent's crops can
    //    be reused for the child's diagram.
    if (
      verdict.requiresParentFigure &&
      question.parentContext &&
      (question.parentContext.questionFigures?.length ?? 0) > 0
    ) {
      const hadOwnFigure = (question.questionFigures?.length ?? 0) > 0;
      question.questionFigures = dedupeBoxes(
        question.questionFigures,
        question.parentContext.questionFigures!,
      );
      question.parentContext.figureDescriptions.forEach((description) => {
        if (description) {
          question.figureDescriptions = Array.from(
            new Set([...(question.figureDescriptions ?? []), description]),
          );
        }
      });
      // Own crops win; only a question that drew its diagram from nowhere
      // needs the parent's crops reused.
      if (!hadOwnFigure) {
        question.inheritedFigurePathKey = question.parentContext.pathKey;
      }
      question.issues = (question.issues ?? []).filter(
        (issue) => issue !== "missing_figure",
      );
      applied.parentFiguresInherited += 1;
    }

    // 2. Incomplete text: only an explicit "resolved" verdict with actual
    //    text rewrites the stem; "unresolved" is recorded for review.
    if (question.issues?.includes("incomplete_text")) {
      const resolvedText = verdict.resolvedText?.trim();
      if (verdict.textStatus === "resolved" && resolvedText) {
        question.question = resolvedText;
        question.issues = question.issues.filter(
          (issue) => issue !== "incomplete_text",
        );
        applied.textsResolved += 1;
      } else if (verdict.textStatus === "unresolved") {
        question.issues = [...question.issues];
        question.needsReview = true;
        question.reviewReasons = Array.from(
          new Set([
            ...(question.reviewReasons ?? []),
            `incomplete_text_unresolved${verdict.notes ? `:${verdict.notes}` : ""}`,
          ]),
        );
        applied.textsUnresolved += 1;
      }
    }

    if ((question.issues?.length ?? 0) === 0) question.issues = undefined;

    refreshReadiness(question);
  }

  return applied;
}
