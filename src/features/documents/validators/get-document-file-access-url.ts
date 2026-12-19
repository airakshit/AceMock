import { z } from "zod";
import type { GetDocumentFileAccessUrlActionPayload } from "../dto/payloads";
import { parseOrThrow } from "./parse";

export const getDocumentFileAccessUrlPayloadSchema = z
  .object({
    documentId: z.uuid("Invalid document id."),
    fileId: z.uuid("Invalid file id."),
  })
  .strict();

export function validateGetDocumentFileAccessUrlPayload(
  input: unknown,
): GetDocumentFileAccessUrlActionPayload {
  return parseOrThrow(getDocumentFileAccessUrlPayloadSchema, input);
}
