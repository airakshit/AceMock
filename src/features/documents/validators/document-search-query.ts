import { documentProcessingStatusEnum } from "@/db/schemas";
import { z } from "zod";
import type { DocumentSearchQueryPayload } from "../dto/payloads";
import { parseOrThrow } from "./parse";

const documentFilterProcessingStatusSchema = z.enum([
  ...documentProcessingStatusEnum.enumValues,
  "processing",
]);

export const documentSearchQueryPayloadSchema = z
  .object({
    searchKey: z.string().optional(),
    processingStatus: documentFilterProcessingStatusSchema.optional(),
    pagination: z
      .object({
        cursor: z.string().optional(),
        pageSize: z.number().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export function validateDocumentSearchQueryPayload(
  input: unknown,
): DocumentSearchQueryPayload {
  return parseOrThrow(documentSearchQueryPayloadSchema, input);
}
