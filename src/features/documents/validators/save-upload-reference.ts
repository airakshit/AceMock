import { z } from "zod";
import type { SaveUploadReferenceRoutePayload } from "../dto/route-payloads";
import { parseOrThrow } from "./parse";

export const saveUploadReferencePayloadSchema = z
  .object({
    sessionId: z.uuid("Invalid upload session id."),
    uploadRef: z.string(),
    leaseEpoch: z.number().int().min(0, "Invalid lease epoch."),
    clientId: z.uuid("Invalid client id."),
  })
  .strict();

export function validateSaveUploadReferencePayload(
  input: unknown,
): SaveUploadReferenceRoutePayload {
  return parseOrThrow(saveUploadReferencePayloadSchema, input);
}
