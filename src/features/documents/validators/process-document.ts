import { z } from "zod";
import { parseOrThrow } from "./parse";

const documentIdSchema = z.string().uuid("Invalid document id.");

export const processDocumentPayloadSchema = z
  .object({ documentId: documentIdSchema })
  .strict();

export function validateProcessDocumentPayload(input: unknown): {
  documentId: string;
} {
  return parseOrThrow(processDocumentPayloadSchema, input);
}
