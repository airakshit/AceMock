import { fileUploadStatusEnum } from "@/db/schemas";
import { z } from "zod";
import type { HeartbeatSessionRoutePayload } from "../dto/route-payloads";
import { parseOrThrow } from "./parse";

const heartbeatFileProgressSchema = z
  .object({
    documentFileId: z.uuid("Invalid document file id."),
    status: z.enum(fileUploadStatusEnum.enumValues),
    offsetBytes: z.number().int().min(0).optional(),
  })
  .strict();

export const heartbeatSessionPayloadSchema = z
  .object({
    leaseEpoch: z.number().int().min(0, "Invalid lease epoch."),
    clientId: z.uuid("Invalid client id."),
    files: z.array(heartbeatFileProgressSchema).optional(),
  })
  .strict();

export function validateHeartbeatSessionPayload(
  input: unknown,
): HeartbeatSessionRoutePayload {
  return parseOrThrow(heartbeatSessionPayloadSchema, input);
}
