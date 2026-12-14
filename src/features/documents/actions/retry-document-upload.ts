"use server";

import { requireSession } from "@/features/shared/actions/require-session";
import { handleActionError, ServerActionError } from "@/features/shared/actions/error";
import { ERROR_CODES } from "@/features/shared/actions/error-codes";
import { ServerActionResult } from "@/features/shared/actions/types";
import { RetryDocumentUploadActionPayload } from "../dto/payloads";
import { RetryDocumentUploadActionResponse } from "../dto/results";

/**
 * "Retry" button.
 *
 * A retry after failure or cancel is a NEW attempt: it gets a new idempotency
 * key (and therefore a new lease), unlike a TUS restart which keeps the same
 * key. The server decides which files need re-upload.
 *
 * TODO(upload-v2): delegate to the retry service method once implemented.
 */
export async function retryDocumentUploadAction(
  payload: RetryDocumentUploadActionPayload,
): Promise<ServerActionResult<RetryDocumentUploadActionResponse>> {
  try {
    await requireSession();

    throw new ServerActionError(
      ERROR_CODES.TRANSIENT,
      `retryDocumentUpload is not implemented yet (document ${payload.documentId}).`,
    );
  } catch (error) {
    return handleActionError(error);
  }
}
