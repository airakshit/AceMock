import { z } from "zod";
import { parseOrThrow } from "./parse";

export const getUserDocumentPayloadSchema = z
  .object({ documentId: z.uuid("Invalid document id.") })
  .strict();

export function validateGetUserDocumentPayload(input: unknown): {
  documentId: string;
} {
  return parseOrThrow(getUserDocumentPayloadSchema, input);
}
