import { z } from "zod";
import type { DeleteDocumentFileActionPayload } from "../dto/payloads";
import { parseOrThrow } from "./parse";

export const deleteDocumentFilePayloadSchema = z
  .object({
    documentId: z.uuid("Invalid document id."),
    fileId: z.uuid("Invalid file id."),
  })
  .strict();

export function validateDeleteDocumentFilePayload(
  input: unknown,
): DeleteDocumentFileActionPayload {
  return parseOrThrow(deleteDocumentFilePayloadSchema, input);
}
