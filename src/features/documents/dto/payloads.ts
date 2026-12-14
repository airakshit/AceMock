import {
  DocumentFilterProcessingStatus,
  FileUploadStatus,
} from "../types";

interface UploadFilePayload {
  clientFileId: string;
  name: string;
  size: number;
  mimeType: string;
  contentProbe: string;
  /** Whole-file SHA-256 (v2 identity; `contentProbe` kept for compatibility). */
  contentSha256?: string;
}

export interface CreateDocumentActionPayload {
  title: string;
  description?: string;
  files: UploadFilePayload[];
  /** Lease owner for the created upload session (per tab load). */
  clientId?: string;
  /** Repeat-safe create key, held in sessionStorage until success. */
  idempotencyKey?: string;
}

export interface DocumentSearchQueryPayload {
  searchKey?: string;
  processingStatus?: DocumentFilterProcessingStatus;
  pagination?: {
    cursor?: string;
    pageSize?: number;
  };
}

export interface SaveUploadReferenceActionPayload {
  sessionId: string;
  documentFileId: string;
  /** The TUS upload URL the client's TUS session created. */
  uploadRef: string;
}

export interface UploadHeartbeatFileProgress {
  documentFileId: string;
  status: FileUploadStatus;
  /** Last known confirmed byte offset in the TUS resource, when known. */
  offsetBytes?: number;
}

export interface HeartbeatUploadSessionActionPayload {
  sessionId: string;
  files?: UploadHeartbeatFileProgress[];
}

export interface GetUploadSessionStatusActionPayload {
  documentId: string;
}

export interface ResumeDocumentUploadActionPayload {
  documentId: string;
  /** Lease owner for the resumed session (per tab load). */
  clientId?: string;
}

export interface CompleteDocumentFileUploadActionPayload {
  sessionId: string;
  documentFileId: string;
}

export interface CompleteUploadSessionActionPayload {
  sessionId: string;
}

export interface RetryDocumentUploadActionPayload {
  documentId: string;
}

export interface CancelUploadSessionActionPayload {
  sessionId: string;
  /** Lease epoch held by the caller (v2 single-writer protocol). */
  leaseEpoch: number;
  /** Lease owner (per tab load). */
  clientId?: string;
}

export interface CancelUploadFileActionPayload {
  sessionId: string;
  documentFileId: string;
  /** Lease epoch held by the caller (v2 single-writer protocol). */
  leaseEpoch: number;
  /** Lease owner (per tab load). */
  clientId?: string;
}

export interface ProcessDocumentActionPayload {
  documentId: string;
}

export interface GetUserDocumentActionPayload {
  documentId: string;
}

export interface DeleteDocumentActionPayload {
  documentId: string;
}

export interface DeleteDocumentFileActionPayload {
  documentId: string;
  fileId: string;
}

export interface UpdateDocumentActionPayload {
  documentId: string;
  title: string;
  description?: string;
}

export interface GetDocumentFileAccessUrlActionPayload {
  documentId: string;
  fileId: string;
}
