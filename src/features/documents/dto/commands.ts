// Database write models consumed by repository insert/update operations
// Accessed by: services and repositories

import {
  DocumentProcessingStatus,
  FileProcessingStatus,
  FilePageOCRStatus,
  FileUploadStatus,
} from "../types";
import type { V3StepName } from "@/inngest/functions/v3";

// ===========================================================================
// Upload sessions
// ===========================================================================

export interface UpdateUploadSessionStatusCommand {
  sessionId: string;
  status: "completed" | "abandoned" | "cancelled";
  endReason?: string;
}

export interface TouchUploadSessionCommand {
  sessionId: string;
  userId: string;
  leaseOwner: string;
  leaseEpoch: number;
  /** Optional per-file progress snapshot (documentFileId → state). */
  progress?: Record<string, unknown>;
}

export interface ReleaseLeaseCommand {
  sessionId: string;
  leaseOwner: string;
  leaseEpoch: number;
}

export interface ClaimLeaseCommand {
  sessionId: string;
  userId: string;
  leaseOwner: string;
  leaseEpoch: number;
}

// ===========================================================================
// Document files & uploads
// ===========================================================================

export interface CreateDocumentCommand {
  documentId: string;
  userId: string;
  title: string;
  description?: string;
}

export interface CreateDocumentFileCommand {
  id: string;
  documentId: string;
  /** Upload session that owns this in-flight upload. */
  sessionId?: string | null;
  /** Whole-file SHA-256 (v2 identity). */
  contentSha256?: string | null;
  /** Canonical storage object key (folder + normalized filename). */
  storageKey: string;
  filename: string;
  mimeType: string;
  fileSize: number;
  /** Machine-readable reason for the last transfer failure, if any. */
  failureCode?: string | null;
}

export interface UpdateDocumentCommand {
  documentId: string;
  userId: string;
  title?: string;
  description?: string;
  status?: DocumentProcessingStatus;
  delete?: boolean;
}

export interface UpdateDocumentFileCommand {
  fileId: string;
  documentId: string;
  filename?: string;
  mimeType?: string;
  fileSize?: number;
  storageKey?: string;
  contentSha256?: string | null;
  failureCode?: string | null;
  uploadStatus?: FileUploadStatus;
  uploadRef?: string;
  delete?: boolean;
}

export interface UpdateDocumentFileProcessingStatusCommand {
  documentId: string;
  status: FileProcessingStatus;
}

export interface UpdateFilesUploadStatusCommand {
  documentId: string;
  /** Files whose uploadStatus should be flipped. */
  fileIds: string[];
  uploadStatus: FileUploadStatus;
}

// ===========================================================================
// File pages
// ===========================================================================

export interface CreateFilePageCommand {
  id: string;
  fileId: string;
  pageNo: number;
  /** Pipeline version that created the row. Defaults to the DB default. */
  fnVersion?: number;
}

export interface UpdateFilePageCommand {
  pageId: string;
  fileId: string;
  pageNo: number;
  ocrText?: string;
  ocrStatus?: FilePageOCRStatus;
  survivedValidation?: boolean;
  ocrModel?: string;
  isRelevant?: boolean;
  /**
   * Internal only: which inngest function version produced this page's
   * data. Never surfaced to users.
   */
  fnVersion?: number;
}

export interface UpdateFilePageStatusCommand {
  fileId: string;
  ocrStatus: FilePageOCRStatus;
}

export interface UpdateFilePageStatusByPageIdCommand {
  pageId: string;
  ocrStatus: FilePageOCRStatus;
}

export interface UpdateFilePagesStatusCommand {
  fileId: string;
  pageIds: string[];
  status: FilePageOCRStatus;
}

// ===========================================================================
// Deletions
// ===========================================================================

export interface DeleteDocumentCommand {
  documentId: string;
  userId: string;
}

export interface DeleteDocumentFileCommand {
  fileId: string;
  documentId: string;
}

export interface DeleteFilePageCommand {
  pageId: string;
  fileId: string;
}

// ===========================================================================
// Extraction Steps
// ===========================================================================

export interface UpsertExtractionStepCommand {
  documentId: string;
  fileId?: string | null;
  pageId?: string | null;
  stepName: V3StepName;
  fnVersion?: number;
  stepInput?: Record<string, unknown> | null;
  stepOutput?: Record<string, unknown> | null;
  stepMeta?: Record<string, unknown> | null;
}
