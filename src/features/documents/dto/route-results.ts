// Response shapes for the upload Route Handlers.
//
// Mirror the ServerAction success envelope (`{ success, data, message? }`)
// so the client can branch on the same error taxonomy for both transports.

import type { FileUploadStatus, UploadSessionStatus } from "../types";

export interface HeartbeatSessionRouteResponse {
  sessionId: string;
  /** Epoch the server accepted; a lower client epoch means LEASE_LOST. */
  leaseEpoch: number;
  lastHeartbeatAt: Date;
  recoveryExpiresAt: Date;
  accepted: boolean;
}

export interface ReleaseSessionRouteResponse {
  sessionId: string;
  released: boolean;
}

export interface CompleteSessionRouteResponse {
  sessionId: string;
  status: UploadSessionStatus;
  /** Files the server could not verify in storage — client must re-upload. */
  unreconciledFiles: Array<{
    serverFileId: string;
    uploadStatus: FileUploadStatus;
  }>;
}

export interface SaveUploadReferenceRouteResponse {
  fileId: string;
  sessionId: string;
  uploadStatus: FileUploadStatus;
}

export interface MintUploadTokenRouteResponse {
  fileId: string;
  /** Resolved TUS resource URL for this file (if already known). */
  uploadRef: string | null;
  token: string;
  /**
   * Token lifetime in seconds. The client derives its own local expiry with
   * `Date.now() + expiresInSeconds * 1000`, so a wrong device clock cannot
   * make a fresh token look expired.
   */
  expiresInSeconds: number;
}

export interface CommitFileRouteResponse {
  fileId: string;
  uploadStatus: FileUploadStatus;
}

/**
 * Polled by document cards in other tabs/devices. Carries only derived,
 * user-safe state — never storage paths or signed credentials.
 */
export interface DocumentUploadStatusRouteResponse {
  documentId: string;
  sessionId: string | null;
  sessionStatus: UploadSessionStatus | null;
  lastHeartbeatAt: Date | null;
  recoveryExpiresAt: Date | null;
  files: Array<{
    documentFileId: string;
    filename: string;
    fileSize: number;
    mimeType: string;
    uploadStatus: FileUploadStatus;
    attemptNo: number;
  }>;
}
