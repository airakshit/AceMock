import {
  pgTable,
  pgEnum,
  uuid,
  timestamp,
  text,
  bigint,
  integer,
  index,
} from "drizzle-orm/pg-core";
import { documents } from "./documents";
import { uploadSessions } from "./upload-sessions";

export const fileUploadStatusEnum = pgEnum("file_upload_status_enum", [
  "pending",
  "uploading",
  "uploaded",
  "failed",
  "cancelled",
  "expired",
]);

export const fileProcessingStatusEnum = pgEnum("file_processing_status_enum", [
  "pending",
  "running",
  "completed",
  "failed",
]);

export const documentFiles = pgTable(
  "document_files",
  {
    id: uuid("id").primaryKey().notNull(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),

    /**
     * The upload session that created/owns this in-flight upload.
     * Exposes the file to the session's liveness, resume authorization and
     * cancellation rules (see upload_sessions + UploadFlow.md).
     */
    sessionId: uuid("session_id").references(() => uploadSessions.id, {
      onDelete: "set null",
    }),

    /** 1-based transfer attempt counter for this logical file. */
    attemptNo: integer("attempt_no").notNull().default(1),

    filename: text("filename").notNull(),
    fileSize: bigint("file_size", { mode: "number" }).notNull(),

    mimeType: text("mime_type").notNull(),
    storagePath: text("storage_path").notNull(),

    /**
     * Canonical storage key. Nullable during the backfill window; becomes
     * NOT NULL UNIQUE once every row has been migrated.
     */
    storageKey: text("storage_key"),

    /**
     * Legacy partial content probe. Kept alongside `content_sha256` while
     * older rows/read paths are backfilled; new uploads write the full
     * SHA-256 to both columns.
     */
    contentProbe: text("content_probe"),

    /** Whole-file SHA-256 of the original bytes (identity for re-select). */
    contentSha256: text("content_sha256"),

    uploadStatus: fileUploadStatusEnum("upload_status")
      .notNull()
      .default("pending"),

    /** Machine-readable reason for the last transfer failure, if any. */
    failureCode: text("failure_code"),

    processingStatus: fileProcessingStatusEnum("processing_status")
      .notNull()
      .default("pending"),

    uploadRef: text("upload_ref"),

    uploadRefCreatedAt: timestamp("upload_ref_created_at", {
      withTimezone: true,
    }),

    uploadCompleteAt: timestamp("upload_complete_at", { withTimezone: true }),

    // For soft delete feature.
    deletedAt: timestamp("deleted_at", { withTimezone: true }),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    // Session-scoped file reads (recovery plans, completion, cleanup).
    index("idx_document_files_session_id").on(table.sessionId),
  ],
);
