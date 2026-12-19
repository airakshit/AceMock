import { z } from "zod";
import type { ResumeDocumentUploadActionPayload } from "../dto/payloads";
import { parseOrThrow } from "./parse";

export const resumeDocumentUploadPayloadSchema = z
  .object({
    documentId: z.uuid("Invalid document id."),
    clientId: z.uuid("Invalid client id."),
  })
  .strict();

export function validateResumeDocumentUploadPayload(
  input: unknown,
): ResumeDocumentUploadActionPayload {
  return parseOrThrow(resumeDocumentUploadPayloadSchema, input);
}
