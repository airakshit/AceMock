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
  uploadRef: string;
  token: string;
  /** Absolute expiry of the freshly minted token. */
  expiresAt: Date;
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
