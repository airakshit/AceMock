"use server";

import { requireSession } from "@/features/shared/actions/require-session";
import { handleActionError, ServerActionError } from "@/features/shared/actions/error";
import { ERROR_CODES } from "@/features/shared/actions/error-codes";
import { ServerActionResult } from "@/features/shared/actions/types";
import { CancelUploadSessionActionPayload } from "../dto/payloads";
import { CancelUploadSessionActionResponse } from "../dto/results";

/**
 * "Cancel upload" — ends the whole session.
 *
 * The lease epoch is required: cancellation is a lease-protected mutation.
 * The server performs a conditional transition (active → cancelled); zero
 * rows updated means another client already ended it.
 *
 * TODO(upload-v2): delegate to the cancel service method once implemented.
 */
export async function cancelUploadSessionAction(
  payload: CancelUploadSessionActionPayload,
): Promise<ServerActionResult<CancelUploadSessionActionResponse>> {
  try {
    await requireSession();

    throw new ServerActionError(
      ERROR_CODES.TRANSIENT,
      `cancelUploadSession is not implemented yet (session ${payload.sessionId}).`,
    );
  } catch (error) {
    return handleActionError(error);
  }
}
