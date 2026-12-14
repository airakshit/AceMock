import { env } from "@/config/env/client";
import { UPLOAD_MAX_CONCURRENCY } from "./upload-session-constants";

export const UPPY_UPLOAD_CONFIG = {
  MAX_FILE_SIZE_MB: 50,
  /** Files transferred concurrently within ONE session (TUS `limit`). */
  MAX_UPLOADS_PER_SESSION: UPLOAD_MAX_CONCURRENCY,
  TUS_ENDPOINT: env.NEXT_PUBLIC_SUPABASE_TUS_ENDPOINT,
  RETRY_DELAYS: [0, 3000, 5000, 10000, 20000],
  CHUNK_SIZE_MB: 6,
  /**
   * Wire metadata fields only. Internal identity (`serverFileId`,
   * `attemptNo`, `clientFileId`) stays in Uppy meta and is never sent to the
   * storage provider; the storage key (`objectName`) identifies the object.
   */
  ALLOWED_METADATA_FIELDS: [
    "bucketName",
    "objectName",
    "contentType",
    "cacheControl",
  ],
};
