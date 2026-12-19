import {
  DocumentFilterProcessingStatus,
  FileUploadStatus,
} from "../types";

interface UploadFilePayload {
  clientFileId: string;
  name: string;
  size: number;
  mimeType: string;
  /** Whole-file SHA-256 as 64 lowercase hex characters. */
  sha256: string;
}

export interface CreateDocumentActionPayload {
  /** Lease owner for the created upload session (per tab load). */
  clientId: string;
  title: string;
  description?: string;
  files: UploadFilePayload[];
}

export interface DocumentSearchQueryPayload {
  searchKey?: string;
  processingStatus?: DocumentFilterProcessingStatus;
  pagination?: {
    cursor?: string;
    pageSize?: number;
  };
}

export interface UploadHeartbeatFileProgress {
  documentFileId: string;
  status: FileUploadStatus;
  /** Last known confirmed byte offset in the TUS resource, when known. */
  offsetBytes?: number;
}

export interface ResumeDocumentUploadActionPayload {
  documentId: string;
  /** Lease owner for the resumed session (per tab load). */
  clientId: string;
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
