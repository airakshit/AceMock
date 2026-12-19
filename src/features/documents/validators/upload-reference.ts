import { ServerActionError } from "@/features/shared/actions/error";
import { ERROR_CODES } from "@/features/shared/actions/error-codes";
import { isExpectedUploadRef } from "@/lib/supabase/upload-ref";

export interface UploadReferenceValidationInput {
  uploadRef: string;
  origin: string;
  bucket: string;
  storageKey: string;
}

/**
 * Ensures a TUS upload URL points at the file's expected object path.
 */
export function validateUploadReference({
  uploadRef,
  origin,
  bucket,
  storageKey,
}: UploadReferenceValidationInput): void {
  if (!isExpectedUploadRef(uploadRef, { origin, bucket, storageKey })) {
    throw new ServerActionError(
      ERROR_CODES.VALIDATION,
      "Upload URL does not match the expected storage location.",
    );
  }
}
