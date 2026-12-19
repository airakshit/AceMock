import { SignedUrlResponseObject } from "@/features/shared/storage-service";
import type { DocumentProcessingStatus } from "../types";
import type {
  DocumentUploadSessionSearchData,
  DocumentSearchData,
  DocumentWithQuestionCountProjection,
  DocumentDTO,
  DocumentFileSearchData,
} from "../dto/projections";
import { FileRecoveryAction } from "../types";

export interface DocumentFileWithSignedUrls
  extends Omit<SignedUrlResponseObject, "storageKey" | "token" | "signedUrl">,
    DocumentFileSearchData {
  /** Null for files that are already committed (no transfer needed). */
  token: string | null;
  signedUrl: string | null;
}

export interface CreateDocumentActionResponse {
  documentId: string;
  title: string;
  description: string | null;
  processingStatus: DocumentProcessingStatus;
  createdAt: Date;

  session: DocumentUploadSessionSearchData;
  files: DocumentFileWithSignedUrls[];
}

export interface DocumentSearchQueryResponse {
  documents: DocumentSearchData[];
  pagination: {
    cursor: string;
    hasMore: boolean;
  };
}

export interface GetUserDocumentActionResponse {
  document: DocumentSearchData;
}

/**
 * One per-file entry in the server-owned recovery plan. The server has
 * already applied the recovery decision table (including HEAD probes), so the
 * client only executes `action` mechanically.
 */
export interface DocumentFileRecoveryPlan {
  serverFileId: string;
  filename: string;
  mimeType: string;
  fileSize: number;
  /** Whole-file SHA-256 of the original bytes (DB: content_sha256). */
  contentSha256: string | null;
  storageKey: string;
  action: FileRecoveryAction;
  /** Fresh, short-lived token minted by the resume action. */
  token: string | null;
  /** Existing TUS resource to continue (only for action === "resume"). */
  uploadRef: string | null;
  /** Server-confirmed byte offset (only for action === "resume"). */
  offsetBytes: number | null;
}

export interface ResumeDocumentUploadActionResponse {
  document: DocumentDTO;
  sessionId: string;
  /** Lease epoch currently held for the session (0 when no session exists). */
  leaseEpoch: number;
  canResume: boolean;
  reason?: "session-expired" | "no-session" | "session-ended";
  files: DocumentFileRecoveryPlan[];
}

export type GetDocumentsSummaryActionResponse =
  DocumentWithQuestionCountProjection[];

export interface ProcessDocumentActionResponse {
  documentId: string;
  processingStatus: DocumentProcessingStatus;
}

export interface DeleteDocumentActionResponse {
  documentId: string;
}

export interface DeleteDocumentFileActionResponse {
  documentId: string;
  fileId: string;
}

export interface UpdateDocumentActionResponse {
  document: DocumentDTO;
}

export interface GetDocumentFileAccessUrlActionResponse {
  fileId: string;
  filename: string;
  mimeType: string;
  fileSize: number;
  signedUrl: string;
}


