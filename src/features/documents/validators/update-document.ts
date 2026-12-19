import { z } from "zod";
import { parseOrThrow } from "./parse";

export const updateDocumentPayloadSchema = z
  .object({
    documentId: z.uuid("Invalid document id."),
    title: z
      .string()
      .trim()
      .min(1, "Title must be between 1 and 200 characters.")
      .max(200, "Title must be between 1 and 200 characters.")
      .optional(),
    description: z
      .string()
      .max(2000, "Description must be 2000 characters or less.")
      .optional(),
  })
  .strict();

export type ValidatedUpdateDocumentPayload = z.output<
  typeof updateDocumentPayloadSchema
>;

export function validateUpdateDocumentPayload(
  input: unknown,
): ValidatedUpdateDocumentPayload {
  return parseOrThrow(updateDocumentPayloadSchema, input);
}
