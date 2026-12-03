/**
 * V3 PAGE HINTS — an independent, image-only reading of a page's edge shape.
 *
 * The OCR pass already reports `top.cutoff` / `bottom.lastPieceCutOff` as part
 * of transcription. This function asks the page image one narrow question —
 * "does the top continue something, does the bottom stop mid-content?" — with
 * no entity list and no transcription, so its answer cannot be biased by a
 * previous parse. The profiler uses it only as CORROBORATION: a disagreement
 * is flagged for review, never used to overwrite the OCR boundary.
 *
 * Failure policy: hints are optional. Any error (disabled, empty response,
 * unparseable JSON, storage failure) returns `{ hints: null }` — the document
 * pipeline must never fail because a hint call did.
 */
import { z } from "zod";
import { inngest } from "../../../client";
import { supabaseStorageClient } from "@/features/shared/storage-service";
import { GeminiLLMService, GeminiModels } from "@/services/llm/gemini.service";
import type { StructuredJsonOptions } from "@/services/llm/base";
import { env } from "@/config/env/server";
import type { PageHints } from "./types";
import { extractJsonPayload, tryParseJson } from "./utils";

export const PAGE_HINTS_EVENT = "v3/page/hints" as const;

/**
 * Hints are on by default; `PAGE_HINTS_ENABLED=false` turns every call into an
 * immediate `{hints: null}` without touching the network (local dev / cost).
 */
export const HINTS_ENABLED = process.env.PAGE_HINTS_ENABLED !== "false";

export interface PageHintsEventData {
  userId: string;
  documentId: string;
  fileId: string;
  pageId: string;
  pageNo: number;
  storagePath: string;
}

export const pageHintsSchema = z.object({
  topContinuesPrevious: z.boolean(),
  bottomIsCut: z.boolean(),
  confidence: z.enum(["low", "medium", "high"]).catch("low"),
});

const hintsRawJsonSchema = {
  type: "object",
  properties: {
    topContinuesPrevious: {
      type: "boolean",
      description:
        "True when the content at the very top of the page is the continuation of something that started on the previous page: a sentence/paragraph that opens mid-thought, a table or list that continues, a solution body without its question. False when the page starts with a fresh labelled item, a section header, or a page header.",
    },
    bottomIsCut: {
      type: "boolean",
      description:
        "True when the page's content stops mid-item at the bottom edge — the last sentence, equation, table or diagram is clearly unfinished and continues on the next page. False when the last item on the page looks complete.",
    },
    confidence: {
      type: "string",
      enum: ["low", "medium", "high"],
      description:
        "Your confidence in BOTH answers. Use low when the edge content is ambiguous (e.g. a page that ends with a complete-looking sentence but no closing punctuation is not proof).",
    },
  },
  required: ["topContinuesPrevious", "bottomIsCut", "confidence"],
  additionalProperties: false,
} as const;

export const pageHintsJsonSchema: StructuredJsonOptions = {
  name: "page_boundary_hints",
  schema: hintsRawJsonSchema,
  strict: true,
};

export const PAGE_HINTS_PROMPT = `You are a page-boundary detector for scanned exam documents.

You receive ONE page image. You do NOT transcribe anything and you do NOT list questions. Answer exactly two questions about the page EDGES.

## topContinuesPrevious
true when the content at the very top of the page continues something from the previous page: an opening sentence that starts mid-thought, a list/table/diagram that is clearly the tail of one begun earlier, or a solution body whose question is not on this page.
false when the page opens with a fresh labelled item (a number like "12." / "(ii)"), a section header, a page header, or otherwise starts cleanly.

## bottomIsCut
true when the page's content stops mid-item at the bottom edge: a sentence breaks off, an equation or option list is unfinished, or the last question's text visibly continues.
false when the last item on the page looks complete (even if the page is full).

## Rules
- Judge the edges ONLY. Ignore the middle of the page.
- Absence of a closing punctuation mark is weak evidence — use confidence "low" when unsure.
- Never guess from page numbers or headers alone.
- confidence is your confidence in BOTH answers together.

## Output
One JSON object: { "topContinuesPrevious": true|false, "bottomIsCut": true|false, "confidence": "low"|"medium"|"high" }`;

export const pageHints = inngest.createFunction(
  {
    id: "ocr-page-hints-v3",
    triggers: { event: PAGE_HINTS_EVENT },
    retries: 1,
    concurrency: { limit: 3 },
  },
  async ({ event, step, logger }) => {
    const { pageId, pageNo, storagePath, documentId } =
      event.data as PageHintsEventData;

    if (!HINTS_ENABLED) {
      return { pageId, hints: null as PageHints | null };
    }

    try {
      const signedUrl = await step.run("get-page-access-url", async () => {
        return await supabaseStorageClient.getPageAccessUrl(storagePath);
      });

      const llm = new GeminiLLMService(
        env.GEMINI_API_KEY,
        GeminiModels.GEMINI_3_5_FLASH_LITE,
      );

      const raw = await step.run("read-page-boundary-hints", async () => {
        return await llm.call(
          PAGE_HINTS_PROMPT,
          undefined,
          [signedUrl],
          pageHintsJsonSchema,
        );
      });

      const hints = parseHints(raw);
      if (!hints) {
        logger.warn(
          { documentId, pageId, pageNo },
          "Page hints response could not be parsed; continuing without hints.",
        );
        return { pageId, hints: null as PageHints | null };
      }

      return { pageId, hints };
    } catch (error) {
      logger.warn(
        {
          documentId,
          pageId,
          pageNo,
          error: error instanceof Error ? error.message : String(error),
        },
        "Page hints failed; continuing without hints.",
      );
      return { pageId, hints: null as PageHints | null };
    }
  },
);

/** Tolerant parse — a hint is optional, so a miss is not an error. */
export function parseHints(raw: string | null): PageHints | null {
  if (!raw?.trim()) return null;
  let parsed = tryParseJson(raw.trim());
  if (!parsed.ok) {
    parsed = tryParseJson(
      extractJsonPayload(raw.replace(/<think[\s\S]*?<\/think>/gi, "")),
    );
  }
  if (!parsed.ok) return null;
  const result = pageHintsSchema.safeParse(parsed.json);
  return result.success ? result.data : null;
}
