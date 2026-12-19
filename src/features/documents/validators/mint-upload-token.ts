import { z } from "zod";
import type { MintUploadTokenRoutePayload } from "../dto/route-payloads";
import { parseOrThrow } from "./parse";

export const mintUploadTokenPayloadSchema = z
  .object({
    sessionId: z.uuid("Invalid upload session id."),
    leaseEpoch: z.number().int().min(0, "Invalid lease epoch."),
    clientId: z.uuid("Invalid client id."),
  })
  .strict();

export function validateMintUploadTokenPayload(
  input: unknown,
): MintUploadTokenRoutePayload {
  return parseOrThrow(mintUploadTokenPayloadSchema, input);
}
