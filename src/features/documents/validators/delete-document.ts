import { z } from "zod";
import { parseOrThrow } from "./parse";

export const deleteDocumentPayloadSchema = z
  .object({ documentId: z.uuid("Invalid document id.") })
  .strict();

export function validateDeleteDocumentPayload(input: unknown): {
  documentId: string;
} {
  return parseOrThrow(deleteDocumentPayloadSchema, input);
}
