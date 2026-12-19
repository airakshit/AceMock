import { z } from "zod";
import type { CommitFileRoutePayload } from "../dto/route-payloads";
import { parseOrThrow } from "./parse";

export const commitFilePayloadSchema = z
  .object({
    sessionId: z.uuid("Invalid upload session id."),
  })
  .strict();

export function validateCommitFilePayload(
  input: unknown,
): CommitFileRoutePayload {
  return parseOrThrow(commitFilePayloadSchema, input);
}
