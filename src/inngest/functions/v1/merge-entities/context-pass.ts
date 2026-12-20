/**
 * V1 CONTEXT PASS â€” the post-stitch review of question CONTENT.
 *
 * Once every page has been OCR'd, stitched across page boundaries and had
 * its figures reconciled, two kinds of uncertainty can remain:
 *
 *  1. `missing_figure` â€” stage 1 and/or stage 2 said the content needs a
 *     figure, but no diagram was localized for it. A sub-question often
 *     depends on the figure printed with its PARENT stem (the parent owns
 *     the diagram; the child only refers back to it).
 *  2. a question-text issue â€” the extracted text reads as cut off or lacking
 *     a premise (a mangled cross-page join, a stem that starts mid-sentence).
 *
 * This pass sends an LLM only TEXT: the question, its issues, the nearest
 * parent stem, stage-2 figure DESCRIPTIONS (never an image) and the
 * neighbouring questions. It asks two things per entry:
 *
 *  - does the child require the parent's figure?
 *  - for a question-text issue, can the text now be completed? The model MUST
 *    state resolved or unresolved â€” a silent "keep as is" is not accepted.
 *
 * Nothing here invents content: a wrong "resolved" or a wrong parent-figure
 * claim is worse than leaving the issue standing.
 */
import { z } from "zod";
import type { GeminiLLMService } from "@/services/llm/gemini.service";
import type { StructuredJsonOptions } from "@/services/llm/base";
import { extractJsonPayload, tryParseJson } from "../ocr-page/utils";
import { pathKey } from "../ocr-page/path-utils";
import type { BoundingBox, EntityIssue } from "../ocr-page/super-schema";
import {
  buildReadiness,
  deriveFigureFailureReason,
  hasQuestionTextIssue,
  hasSolutionTextIssue,
  QUESTION_TEXT_ISSUES,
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

/**
 * One item that may own the figure a sub-question depends on. The parent stem
 * is often printed with the first sub-part and never emitted as its own row,
 * so a sibling can be the real figure provider.
 */
export interface ContextPassFigureCandidate {
  /** Figure-map key of the candidate item. */
  pathKey: string;
  label: string;
  role: "parent" | "previous" | "next";
  figureDescriptions: string[];
  /** Stage-2 boxes, when the candidate was emitted as a question. */
  questionFigures?: BoundingBox[];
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
  /**
   * Figures printed with an ancestor or a sibling sub-part. The model picks
   * one only when more than one candidate exists; one candidate is resolved
   * deterministically without asking the model.
   */
  figureCandidates?: ContextPassFigureCandidate[];
  neighbors: ContextPassNeighbor[];
}

// ---------------------------------------------------------------------------
// Output schema (tolerant parsing â€” this pass must never fail the document)
// ---------------------------------------------------------------------------

export const contextVerdictSchema = z.object({
  id: z.string(),
  requiresParentFigure: z.boolean().default(false),
  figurePathKey: z.string().nullish(),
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
          figurePathKey: { type: ["string", "null"] },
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
          "figurePathKey",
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
  return trimmed.length > max ? `${trimmed.slice(0, max)}â€¦` : trimmed;
}

export function buildContextPassPrompt(entries: ContextPassEntry[]): string {
  const blocks = entries
    .map((entry, index) => {
      const lines: string[] = [
        `${index + 1}. id: "${entry.id}" â€” ${entry.label}`,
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
        lines.push("   parent stem: (none â€” this is a top-level question)");
      }
      if (entry.figureCandidates?.length) {
        lines.push("   figure candidates:");
        for (const candidate of entry.figureCandidates) {
          const description =
            candidate.figureDescriptions.length > 0
              ? JSON.stringify(
                  candidate.figureDescriptions.map((d) => truncate(d, 300)),
                )
              : "(no description)";
          lines.push(
            `     - pathKey: ${JSON.stringify(candidate.pathKey)} â€” ${candidate.label} (${candidate.role}): ${description}`,
          );
        }
      } else {
        lines.push("   figure candidates: (none)");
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

  return `You are the CONTEXT REVIEW stage of an exam-question extraction pipeline. The pages have already been OCR'd, stitched across page boundaries and figure-analysed. You receive NO images â€” only extracted text and stage-2 figure DESCRIPTIONS.

For EVERY entry below answer these questions:

## 1. requiresParentFigure
true ONLY when the entry's own content cannot be understood or answered without a figure printed with its parent stem or shared with a sibling sub-part â€” for example a sub-part that says "In the given circuitâ€¦" where the circuit was printed once for the group. Set false when:
- the entry is self-contained, or
- the entry already has its own figure, or
- no candidate figure is described, or
- the only link is that the entry sits next to the figure.
A figure merely printed near the entry is NOT evidence. Never claim a dependency you cannot support from the text.

## 2. figurePathKey (only when requiresParentFigure is true)
Echo the exact pathKey of the ONE candidate figure the entry needs:
- If exactly one candidate is listed, echo it.
- If several candidates are listed, choose the one whose description matches the figure the entry refers to (same labels, nodes, or values). Do not pick one merely because it is listed first or is adjacent.
- If none of the candidates can be the figure, set null.
Never output a pathKey that is not in the entry's candidate list.

## 3. Text status (only when the issues contain "missing_question_text" or "incomplete_question_text")
Redo the question text using the entry's fragments plus the supplied context, and state one of:
- "resolved" + "resolvedText": the text is now a COMPLETE, faithful question. Fix split joins, restore a premise the context supplies explicitly, and keep every number, option and formula exactly as extracted. Never invent content.
- "unresolved": the context is still not enough to reconstruct the text. Leave the text unchanged and set resolvedText null.
- "not_applicable": the entry has no question-text issue.
A false "resolved" is worse than leaving the issue standing.

## 4. notes
One short sentence describing your decision (null when there is nothing to say).

## Entries
${blocks}

## Output
One JSON object: { "results": [ { "id": <echo the id>, "requiresParentFigure": true|false, "figurePathKey": string|null, "figureNotes": string|null, "textStatus": "resolved"|"unresolved"|"not_applicable", "resolvedText": string|null, "notes": string|null } ] }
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
// Application â€” updates resolved questions in place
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

/**
 * Finds the figures a sub-question may depend on.
 *
 * Priority is deterministic:
 *  1. the nearest ancestor item (its stem owns the figure), then any higher
 *     ancestor that actually resolved a figure;
 *  2. only when no ancestor has a figure, the sibling that most likely owns
 *     the shared stem figure â€” the first sub-part, plus the immediately
 *     previous/next sibling.
 *
 * A parent stem is frequently printed with the first sub-part and never
 * emitted as its own row (e.g. "28(VI)(i)" owns the circuit shared with
 * "28(VI)(ii)"), which is why siblings are the fallback rather than the
 * primary source.
 */
export function collectParentFigureCandidates(
  question: ResolvedQuestion,
  questions: ResolvedQuestion[],
): ContextPassFigureCandidate[] {
  const candidates = new Map<string, ContextPassFigureCandidate>();

  const add = (candidate: ContextPassFigureCandidate): void => {
    if (!candidate.pathKey || candidate.pathKey === question.pathKey) return;
    const hasFigure =
      (candidate.questionFigures?.length ?? 0) > 0 ||
      candidate.figureDescriptions.length > 0;
    if (!hasFigure) return;

    const existing = candidates.get(candidate.pathKey);
    if (!existing) {
      candidates.set(candidate.pathKey, {
        ...candidate,
        figureDescriptions: [...candidate.figureDescriptions],
        questionFigures: candidate.questionFigures
          ? [...candidate.questionFigures]
          : undefined,
      });
      return;
    }

    // A candidate reachable as a parent outranks a sibling occurrence.
    if (candidate.role === "parent") existing.role = "parent";
    for (const description of candidate.figureDescriptions) {
      if (!existing.figureDescriptions.includes(description)) {
        existing.figureDescriptions.push(description);
      }
    }
    if (candidate.questionFigures?.length) {
      existing.questionFigures = dedupeBoxes(
        existing.questionFigures,
        candidate.questionFigures,
      );
    }
  };

  // 1a. The nearest ancestor item, including a stem-only item that was never
  //     emitted as a question row (only its context travels here).
  if (question.parentContext) {
    add({
      pathKey: question.parentContext.pathKey,
      label: question.parentContext.label,
      role: "parent",
      figureDescriptions: question.parentContext.figureDescriptions,
      questionFigures: question.parentContext.questionFigures,
    });
  }

  // 1b. Any higher ancestor that resolved a figure.
  for (let depth = question.path.length - 1; depth >= 1; depth -= 1) {
    const ancestorKey = pathKey(question.path.slice(0, depth));
    const ancestor = questions.find(
      (candidate) =>
        candidate !== question &&
        candidate.fileId === question.fileId &&
        candidate.pathKey === ancestorKey,
    );
    if (!ancestor) continue;
    add({
      pathKey: ancestor.pathKey,
      label: ancestor.label,
      role: "parent",
      figureDescriptions: ancestor.figureDescriptions ?? [],
      questionFigures: ancestor.questionFigures,
    });
  }

  const hasParentCandidate = Array.from(candidates.values()).some(
    (candidate) => candidate.role === "parent",
  );
  if (hasParentCandidate || question.path.length <= 1) {
    return Array.from(candidates.values());
  }

  // 2. No ancestor figure: the shared stem figure usually sits on the first
  //    sub-part. Also consider the adjacent siblings so a figure printed with
  //    a later sub-part is not missed.
  const parentPrefix = pathKey(question.path.slice(0, -1));
  const isSibling = (candidate: ResolvedQuestion): boolean =>
    candidate !== question &&
    candidate.fileId === question.fileId &&
    candidate.pathKey !== question.pathKey &&
    pathKey(candidate.path.slice(0, -1)) === parentPrefix;

  const index = questions.indexOf(question);
  const siblings = questions.filter(isSibling);
  const siblingCandidates: ResolvedQuestion[] = [];
  if (siblings.length > 0) siblingCandidates.push(siblings[0]);
  for (let i = index - 1; i >= 0; i -= 1) {
    if (isSibling(questions[i])) {
      siblingCandidates.push(questions[i]);
      break;
    }
  }
  for (let i = index + 1; i < questions.length; i += 1) {
    if (isSibling(questions[i])) {
      siblingCandidates.push(questions[i]);
      break;
    }
  }

  for (const sibling of siblingCandidates) {
    add({
      pathKey: sibling.pathKey,
      label: sibling.label,
      role: questions.indexOf(sibling) < index ? "previous" : "next",
      figureDescriptions: sibling.figureDescriptions ?? [],
      questionFigures: sibling.questionFigures,
    });
  }

  return Array.from(candidates.values());
}

/** Picks the candidate the context verdict points at, never inventing one. */
function selectFigureCandidate(
  candidates: ContextPassFigureCandidate[],
  verdict: ContextPassVerdict,
): ContextPassFigureCandidate | undefined {
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0 || !verdict.figurePathKey) return undefined;
  return candidates.find(
    (candidate) => candidate.pathKey === verdict.figurePathKey,
  );
}

/** Recomputes readiness + failure reasons after this pass changed content. */
function refreshReadiness(question: ResolvedQuestion): void {
  question.figureNotFound =
    question.issues?.includes("missing_figure") || undefined;

  // An option is complete when it carries readable text or its own cropped
  // diagram. At this stage a diagram lives in `optionFigures`, not on the
  // option entry, so checking `option.diagram` would flag a complete
  // diagram-only option as missing.
  const readiness = buildReadiness(
    {
      question: question.question,
      questionFigureCount: question.questionFigures?.length ?? 0,
      questionTextIncomplete: hasQuestionTextIssue(question.issues),
      hasOptions: question.options.length > 0 || question.correctOption != null,
      optionCount: question.options.length,
      completeOptionCount: question.options.filter(
        (option) =>
          Boolean(option.text?.trim()) ||
          Boolean(question.optionFigures?.[option.key]),
      ).length,
      solution: question.solution ?? null,
      solutionTextIncomplete: hasSolutionTextIssue(question.issues),
      answerKey: question.correctOption,
      answerValue: question.answerValue ?? null,
    },
    deriveFigureFailureReason({ figureNotFound: question.figureNotFound }),
  );

  // An unresolved text issue keeps `incomplete_question` in the persisted
  // `not_ready_reason` array. `is_ready` is false exactly when a code is
  // present, so an unready row always says why.
  question.failureReasons = readiness.failureReasons;
  question.isReady = readiness.isReady;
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

    // 1. Parent-figure dependency. Resolve the provider deterministically when
    //    there is exactly one candidate; when several are possible, the
    //    context pass already asked the model to pick one by pathKey. A
    //    pathKey that is not a candidate is never trusted.
    if (verdict.requiresParentFigure) {
      const candidates = collectParentFigureCandidates(question, questions);
      const selected = selectFigureCandidate(candidates, verdict);
      if (selected) {
        const hadOwnFigure = (question.questionFigures?.length ?? 0) > 0;
        if (selected.questionFigures?.length) {
          question.questionFigures = dedupeBoxes(
            question.questionFigures,
            selected.questionFigures,
          );
        }
        selected.figureDescriptions.forEach((description) => {
          if (description) {
            question.figureDescriptions = Array.from(
              new Set([...(question.figureDescriptions ?? []), description]),
            );
          }
        });
        // Own crops win; only a question that drew its diagram from nowhere
        // needs the provider's crops reused.
        if (!hadOwnFigure) {
          question.inheritedFigurePathKey = selected.pathKey;
        }
        question.issues = (question.issues ?? []).filter(
          (issue) => issue !== "missing_figure",
        );
        applied.parentFiguresInherited += 1;
      }
    }

    // 2. Incomplete text: only an explicit "resolved" verdict with actual
    //    text rewrites the stem; "unresolved" is recorded for review.
    if (question.issues && hasQuestionTextIssue(question.issues)) {
      const resolvedText = verdict.resolvedText?.trim();
      if (verdict.textStatus === "resolved" && resolvedText) {
        question.question = resolvedText;
        question.issues = question.issues.filter(
          (issue) => !QUESTION_TEXT_ISSUES.includes(issue),
        );
        applied.textsResolved += 1;
      } else if (verdict.textStatus === "unresolved") {
        question.issues = [...question.issues];
        question.needsReview = true;
        question.reviewReasons = Array.from(
          new Set([
            ...(question.reviewReasons ?? []),
            `incomplete_question_text_unresolved${verdict.notes ? `:${verdict.notes}` : ""}`,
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



