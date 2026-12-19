import { z } from "zod";
import type { ReleaseSessionRoutePayload } from "../dto/route-payloads";
import { parseOrThrow } from "./parse";

export const releaseSessionPayloadSchema = z
  .object({
    leaseEpoch: z.number().int().min(0, "Invalid lease epoch."),
    clientId: z.uuid("Invalid client id."),
  })
  .strict();

export function validateReleaseSessionPayload(
  input: unknown,
): ReleaseSessionRoutePayload {
  return parseOrThrow(releaseSessionPayloadSchema, input);
}
