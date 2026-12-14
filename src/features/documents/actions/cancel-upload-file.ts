"use server";

import { requireSession } from "@/features/shared/actions/require-session";
import { handleActionError, ServerActionError } from "@/features/shared/actions/error";
import { ERROR_CODES } from "@/features/shared/actions/error-codes";
import { ServerActionResult } from "@/features/shared/actions/types";
import { CancelUploadFileActionPayload } from "../dto/payloads";
import { CancelUploadFileActionResponse } from "../dto/results";

/**
 * Remove one file from an in-flight upload session.
 *
 * The lease epoch is required. The file becomes `cancelled`; the rest of the
 * session keeps going — a file's failure never blocks its siblings.
 *
 * TODO(upload-v2): delegate to the cancel-file service method once implemented.
 */
export async function cancelUploadFileAction(
  payload: CancelUploadFileActionPayload,
): Promise<ServerActionResult<CancelUploadFileActionResponse>> {
  try {
    await requireSession();

    throw new ServerActionError(
      ERROR_CODES.TRANSIENT,
      `cancelUploadFile is not implemented yet (file ${payload.documentFileId}).`,
    );
  } catch (error) {
    return handleActionError(error);
  }
}
