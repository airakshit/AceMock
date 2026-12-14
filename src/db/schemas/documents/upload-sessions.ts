import { sql } from "drizzle-orm";
import {
  pgTable,
  pgEnum,
  uuid,
  timestamp,
  text,
  jsonb,
  integer,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { documents } from "./documents";
import { user } from "@/db/schemas/auth";

/**
 * Upload session states.
 *
 * `live` / `interrupted` / `expired` (from UploadFlow.md) are DERIVED states
 * computed from `status` + `lastHeartbeatAt` + `recoveryExpiresAt` — they are
 * deliberately not stored.
 */
export const uploadSessionStatusEnum = pgEnum("upload_session_status_enum", [
  "active",
  "completed",
  "abandoned",
  "cancelled",
]);

/**
 * A table recording a upload session per document. (not per file)
 */
export const uploadSessions = pgTable(
  "upload_sessions",
  {
    id: uuid("id").primaryKey().notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),

    status: uploadSessionStatusEnum("status").notNull().default("active"),

    /**
     * Single-writer lease: only the tab/device holding this owner + epoch may
     * advance the session. `lease_epoch` is monotonic; a newer acquisition
     * bumps it and invalidates any stale holder.
     */
    leaseOwner: uuid("lease_owner"),
    leaseEpoch: integer("lease_epoch").notNull().default(0),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),

    /**
     * Idempotency of session creation: a repeated create request with the
     * same (user, key) resolves to the same session instead of a duplicate.
     * `request_hash` fingerprints the request body so a key reused with a
     * different payload can be rejected.
     */
    idempotencyKey: uuid("idempotency_key"),
    requestHash: text("request_hash"),

    /** Last heartbeat accepted from the uploading client. */
    lastHeartbeatAt: timestamp("last_heartbeat_at", {
      withTimezone: true,
    })
      .notNull()
      .defaultNow(),

    /** Absolute deadline after which the attempt can no longer be resumed. */
    recoveryExpiresAt: timestamp("recovery_expires_at", {
      withTimezone: true,
    }).notNull(),

    /** Optional per-file progress cache (documentFileId → { status, ... }). */
    progress: jsonb("progress").$type<Record<string, unknown>>().default({}),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endReason: text("end_reason"),
  },

  (table) => [
    // Business rule: at most one active session per document.
    uniqueIndex("uq_active_upload_session_per_document")
      .on(table.documentId)
      .where(sql`${table.status} = 'active'`),

    // Idempotency: one session per (user, idempotency key).
    uniqueIndex("uq_upload_session_idempotency").on(
      table.userId,
      table.idempotencyKey,
    ),

    // Sweep queue: active sessions past their recovery deadline.
    index("idx_upload_sessions_recovery_expires_at_active")
      .on(table.recoveryExpiresAt)
      .where(sql`${table.status} = 'active'`),
  ],
);
