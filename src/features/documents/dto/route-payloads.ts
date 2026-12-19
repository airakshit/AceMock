// Request bodies / query models for the upload Route Handlers.
//
// These are transport-level shapes only — the service layer owns validation
// and business rules. Actions triggered by one-off user clicks live in
// `payloads.ts`; anything that runs while bytes are moving lives here.
//
// See UploadFlow.md §2 (Endpoint map).

import type { UploadHeartbeatFileProgress } from "./payloads";

/**
 * POST /api/uploads/sessions/[sessionId]/heartbeat
 *
 * The epoch is required: a heartbeat from a superseded lease holder must be
 * rejected with LEASE_LOST so it stops and pauses Uppy.
 */
export interface HeartbeatSessionRoutePayload {
  leaseEpoch: number;
  /** Lease owner id (per tab load). Server checks owner + epoch. */
  clientId: string;
  files?: UploadHeartbeatFileProgress[];
}

/**
 * POST /api/uploads/sessions/[sessionId]/release
 *
 * Sent on `pagehide`. The epoch is required so an old tab cannot release a
 * lease that was legitimately re-acquired elsewhere.
 */
export interface ReleaseSessionRoutePayload {
  leaseEpoch: number;
  /** Lease owner id (per tab load). */
  clientId: string;
}

/**
 * POST /api/uploads/sessions/[sessionId]/complete
 *
 * No epoch: completion is verified against storage, not against the client's
 * lease. `files` is only a hint — the server decides what landed.
 */
export interface CompleteSessionRoutePayload {
  files?: Array<{ documentFileId: string }>;
}

/**
 * POST /api/uploads/files/[fileId]/upload-ref
 *
 * Reports the TUS upload URL Uppy created for one file. The epoch is
 * required because this advances the lease holder's session state.
 * `fileId` is passed by the route handler from the URL path.
 */
export interface SaveUploadReferenceRoutePayload {
  sessionId: string;
  uploadRef: string;
  leaseEpoch: number;
  /** Lease owner id (per tab load). */
  clientId: string;
}

/**
 * POST /api/uploads/files/[fileId]/token
 *
 * Mints a fresh signed token when the current one nears expiry. The epoch is
 * required for the same reason as upload-ref.
 */
export interface MintUploadTokenRoutePayload {
  sessionId: string;
  leaseEpoch: number;
  /** Lease owner id (per tab load). */
  clientId: string;
}

/**
 * POST /api/uploads/files/[fileId]/commit
 *
 * No epoch: the server checks storage for the object and commits it. Safe to
 * repeat (OBJECT_EXISTS → call commit again).
 */
export interface CommitFileRoutePayload {
  sessionId: string;
}

/**
 * GET /api/documents/[documentId]/upload-status?sessionId=…
 *
 * Card polling for other tabs/devices. `sessionId` narrows the response to a
 * single attempt when the caller already knows it.
 */
export interface UploadStatusRouteQuery {
  sessionId?: string;
}
