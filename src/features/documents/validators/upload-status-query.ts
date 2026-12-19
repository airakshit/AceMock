import { z } from "zod";
import type { UploadStatusRouteQuery } from "../dto/route-payloads";
import { parseOrThrow } from "./parse";

export const uploadStatusRouteQuerySchema = z
  .object({
    sessionId: z.uuid("Invalid upload session id.").optional(),
  })
  .strict();

export function validateUploadStatusRouteQuery(
  input: unknown,
): UploadStatusRouteQuery {
  return parseOrThrow(uploadStatusRouteQuerySchema, input);
}
