import { db } from "@/db";
import {
  CreateDocumentActionPayload,
  ResumeDocumentUploadActionPayload,
  DocumentSearchQueryPayload,
} from "./dto/payloads";
import {
  SaveUploadReferenceRoutePayload,
  MintUploadTokenRoutePayload,
  CommitFileRoutePayload,
  ReleaseSessionRoutePayload,
  HeartbeatSessionRoutePayload,
} from "./dto/route-payloads";
import {
  CreateDocumentActionResponse,
  ResumeDocumentUploadActionResponse,
  DocumentSearchQueryResponse,
  GetUserDocumentActionResponse,
  DeleteDocumentActionResponse,
  DeleteDocumentFileActionResponse,
  GetDocumentsSummaryActionResponse,
  ProcessDocumentActionResponse,
  GetDocumentFileAccessUrlActionResponse,
  DocumentFileWithSignedUrls,
  type DocumentFileRecoveryPlan,
} from "./dto/results";
import {
  MintUploadTokenRouteResponse,
  CommitFileRouteResponse,
  ReleaseSessionRouteResponse,
  CompleteSessionRouteResponse,
  HeartbeatSessionRouteResponse,
  SaveUploadReferenceRouteResponse,
  DocumentUploadStatusRouteResponse,
} from "./dto/route-results";
import { DocumentFileDTO } from "./dto/projections";

import { documentRepository } from "./repositories/documents.repository";
import { uploadSessionsRepository } from "./repositories/upload-sessions.repository";
import type { DocumentDTO } from "./dto/projections";
import { DbExecutor } from "../shared/types";
import {
  PDFStoragePathsRetriever,
  ImageStoragePathsRetriever,
} from "@/lib/supabase/storage-paths";
import { generateUUIDv7 } from "../shared/utils";
import { env } from "@/config/env/server";
import { supabaseStorageClient } from "../shared/storage-service";
import { ServerActionError } from "../shared/actions/error";
import { DOCUMENT_ERROR_CODES } from "./error-codes";
import { inngest } from "@/inngest/client";
import {
  decideFileRecoveryAction,
  type TusProbeOutcome,
} from "./uploads/recovery-decision";
import { probeTusResource } from "@/lib/supabase/tus-probe";
import {
  UPLOAD_RECOVERY_WINDOW_MS,
  UPLOAD_TUS_RESOURCE_LIFETIME_MS,
  UPLOAD_INITIAL_TOKEN_TTL_SECONDS,
} from "./uploads/upload-session-constants";
import { PROCESS_DOCUMENT_EVENT as PROCESS_DOCUMENT_EVENT_V2 } from "@/inngest/functions/v2/process-document";
import { decodeSearchCursor, encodeSearchCursor } from "../shared/pagination";
import { isExpectedUploadRef } from "@/lib/supabase/upload-ref";
import { generateRandomString } from "better-auth/crypto";
import { validateCreateDocumentPayload } from "./validators/create-document";
import { validateResumeDocumentUploadPayload } from "./validators/resume-document-upload";
import { validateSaveUploadReferencePayload } from "./validators/save-upload-reference";
import { validateUploadReference } from "./validators/upload-reference";
import { validateMintUploadTokenPayload } from "./validators/mint-upload-token";
import { validateCommitFilePayload } from "./validators/commit-file";
import { validateHeartbeatSessionPayload } from "./validators/heartbeat-session";
import { validateReleaseSessionPayload } from "./validators/release-session";
import { validateUpdateDocumentPayload } from "./validators/update-document";
import { validateDeleteDocumentPayload } from "./validators/delete-document";
import { validateDeleteDocumentFilePayload } from "./validators/delete-document-file";
import { validateProcessDocumentPayload } from "./validators/process-document";
import { validateGetUserDocumentPayload } from "./validators/get-user-document";
import { validateGetDocumentFileAccessUrlPayload } from "./validators/get-document-file-access-url";
import { validateDocumentSearchQueryPayload } from "./validators/document-search-query";
import { validateDocumentSearchCursor } from "./validators/document-search-cursor";
import { validateUploadStatusRouteQuery } from "./validators/upload-status-query";
import { ERROR_CODES } from "../shared/actions/error-codes";

class DocumentsService {
  private static readonly DOCUMENTS_PAGE_SIZE = 20;
  private static readonly MAX_DOCUMENTS_PAGE_SIZE = 50;

  /**
   * Mints signed upload tokens for the given files, translating storage
   * failures into the transient upload error taxonomy so raw Supabase errors
   * never escape an upload route as INTERNAL_ERROR.
   */
  private async mintSignedUploadUrls(
    files: Array<{
      clientFileId: string;
      serverFileId: string;
      storageKey: string;
    }>,
  ) {
    try {
      return await supabaseStorageClient.getUploadSignedUrls(files);
    } catch (storageError) {
      console.error("Failed to mint upload signed URLs:", storageError);
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.TRANSIENT,
        "Could not prepare upload credentials. Please retry.",
      );
    }
  }

  async createDocument(
    userId: string,
    payload: CreateDocumentActionPayload,
  ): Promise<CreateDocumentActionResponse> {
    const validated = validateCreateDocumentPayload(payload);

    const payloadByFileId = new Map<
      string,
      CreateDocumentActionPayload["files"][number]
    >();

    const data = await db.transaction(async (tx) => {
      // ---- 7.3 Insert document + session + files ----
      const documentId = generateUUIDv7();
      const sessionId = generateUUIDv7();
      const now = Date.now();
      const leaseEpoch = 1;
      const recoveryExpiresAt = new Date(now + UPLOAD_RECOVERY_WINDOW_MS);

      const createdDoc = await documentRepository.commands.create(tx, {
        documentId,
        userId,
        title: validated.title,
        description: validated.description,
      });

      const uploadSession = await uploadSessionsRepository.createWithLease(tx, {
        id: sessionId,
        userId,
        documentId,
        recoveryExpiresAt,
        leaseOwner: validated.clientId,
        leaseEpoch,
      });

      if (uploadSession === null) {
        throw new ServerActionError(
          DOCUMENT_ERROR_CODES.TRANSIENT,
          "Failed to create upload session for document.",
        );
      }

      const fileModels = validated.files.map((file) => {
        const documentFileId = generateUUIDv7();
        payloadByFileId.set(documentFileId, file);
        const storageKey =
          file.mimeType === "application/pdf"
            ? PDFStoragePathsRetriever.getDocumentFileSourceUrl(
                userId,
                documentId,
                documentFileId,
                file.name,
              )
            : ImageStoragePathsRetriever.getDocumentFileSourceUrl(
                userId,
                documentId,
                documentFileId,
                file.name,
              );
        return {
          id: documentFileId,
          documentId,
          sessionId,
          contentSha256: file.sha256,
          filename: file.name,
          mimeType: file.mimeType,
          fileSize: file.size,
          storageKey,
        };
      });

      const files = await documentRepository.commands.createManyFiles(
        tx,
        fileModels,
      );

      return {
        document: createdDoc,
        session: uploadSession,
        files,
        leaseEpoch,
      };
    });

    // ---- 7.3 After commit: mint signed upload tokens per file ----
    const signedUrls = await this.mintSignedUploadUrls(
      data.files.map((f) => {
        const payloadFile = payloadByFileId.get(f.fileId);
        return {
          clientFileId: payloadFile?.clientFileId ?? f.fileId,
          serverFileId: f.fileId,
          storageKey: f.storageKey,
        };
      }),
    );
    const signedByFileId = new Map(
      signedUrls.map((signed) => [signed.fileId, signed]),
    );

    const filesData: DocumentFileWithSignedUrls[] = data.files.map((file) => {
      const signedFile = signedByFileId.get(file.fileId);
      if (!signedFile) {
        throw new ServerActionError(
          DOCUMENT_ERROR_CODES.TRANSIENT,
          "Failed to mint upload token for file.",
        );
      }
      const payloadFile = payloadByFileId.get(file.fileId);
      return {
        clientFileId: signedFile.clientFileId,
        fileId: file.fileId,
        filename: file.filename,
        size: file.size,
        mimeType: file.mimeType,
        storageKey: file.storageKey,
        contentSha256: file.contentSha256 ?? payloadFile?.sha256 ?? null,
        uploadStatus: file.uploadStatus,
        failureCode: file.failureCode,
        token: signedFile.token,
        signedUrl: signedFile.signedUrl,
        expiresInSeconds:
          signedFile.expiresInSeconds ?? UPLOAD_INITIAL_TOKEN_TTL_SECONDS,
      };
    });

    return {
      ...data.document,
      session: {
        ...data.session,
        leaseEpoch: data.leaseEpoch,
      },
      files: filesData,
    };
  }

  // -------------------------------------------------------------------------
  // Route handler service methods (section 8)
  // -------------------------------------------------------------------------

  /**
   * POST /api/uploads/files/[fileId]/upload-ref
   * Persists the TUS upload URL for one file. Epoch-protected.
   */
  async saveUploadReferenceRoute(
    userId: string,
    fileId: string,
    payload: SaveUploadReferenceRoutePayload,
  ): Promise<SaveUploadReferenceRouteResponse> {
    const validated = validateSaveUploadReferencePayload(payload);

    // Look up session by id only (auth context may differ from Server Action
    // that created the session), then verify document ownership.
    const session = await uploadSessionsRepository.findById(
      db,
      validated.sessionId,
    );

    if (!session) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "Upload session not found.",
      );
    }

    const document = await documentRepository.queries.findByIdForUser(
      db,
      session.documentId,
      userId,
    );

    if (!document) {
      throw new ServerActionError(ERROR_CODES.NOT_FOUND, "Access denied.");
    }

    if (session.status !== "active") {
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.SESSION_ENDED,
        `Upload session is ${session.status}.`,
      );
    }

    // Lease check: owner and epoch must both match the current holder.
    if (
      session.leaseOwner !== validated.clientId ||
      session.leaseEpoch !== validated.leaseEpoch
    ) {
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.LEASE_LOST,
        "Your lease for this session has been lost.",
        409,
      );
    }

    const file = await documentRepository.queries.findFileByIdForSession(
      db,
      fileId,
      validated.sessionId,
    );

    if (!file) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "File not found in this session.",
      );
    }

    // Validate the upload URL against the storage/TUS origin. Supabase serves
    // the resumable endpoint from `<project>.storage.supabase.co`, which is a
    // different origin from the API URL (`<project>.supabase.co`).
    validateUploadReference({
      uploadRef: validated.uploadRef,
      origin: new URL(env.NEXT_PUBLIC_SUPABASE_TUS_ENDPOINT).origin,
      bucket: env.NEXT_PUBLIC_SUPABASE_STORAGE_BUCKET_NAME,
      storageKey: file.storageKey,
    });

    const updated = await documentRepository.commands.updateFile(db, {
      fileId,
      documentId: session.documentId,
      uploadRef: validated.uploadRef,
      uploadStatus: "uploading",
    });

    if (!updated) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "File not found or access denied.",
      );
    }

    await uploadSessionsRepository.touchHeartbeat(db, {
      sessionId: session.id,
      userId,
      leaseOwner: session.leaseOwner,
      leaseEpoch: session.leaseEpoch,
    });

    return {
      fileId: updated.fileId,
      sessionId: validated.sessionId,
      uploadStatus: updated.uploadStatus,
    };
  }

  /**
   * POST /api/uploads/files/[fileId]/token
   * Mints a fresh signed upload token. Epoch-protected.
   */
  async mintUploadTokenRoute(
    userId: string,
    fileId: string,
    payload: MintUploadTokenRoutePayload,
  ): Promise<MintUploadTokenRouteResponse> {
    const validated = validateMintUploadTokenPayload(payload);

    // Look up session by id only (auth context may differ from Server Action
    // that created the session), then verify document ownership.
    const session = await uploadSessionsRepository.findById(
      db,
      validated.sessionId,
    );

    if (!session) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "Upload session not found.",
      );
    }

    const document = await documentRepository.queries.findByIdForUser(
      db,
      session.documentId,
      userId,
    );

    if (!document) {
      throw new ServerActionError(ERROR_CODES.NOT_FOUND, "Access denied.");
    }

    if (session.status !== "active") {
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.SESSION_ENDED,
        `Upload session is ${session.status}.`,
      );
    }

    // Lease check: owner and epoch must both match the current holder.
    if (
      session.leaseOwner !== validated.clientId ||
      session.leaseEpoch !== validated.leaseEpoch
    ) {
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.LEASE_LOST,
        "Your lease for this session has been lost.",
        409,
      );
    }

    const file = await documentRepository.queries.findFileByIdForSession(
      db,
      fileId,
      validated.sessionId,
    );

    if (!file) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "File not found in this session.",
      );
    }

    const signed = await this.mintSignedUploadUrls([
      {
        clientFileId: generateRandomString(5),
        serverFileId: file.id,
        storageKey: file.storageKey,
      },
    ]);

    if (!signed || signed.length === 0) {
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.TRANSIENT,
        "Failed to mint upload token.",
      );
    }

    // Check OBJECT_EXISTS: if storage already has the object, tell the client
    // to call commit instead.
    try {
      const exists = await supabaseStorageClient.objectExists(file.storageKey);
      if (exists) {
        throw new ServerActionError(
          DOCUMENT_ERROR_CODES.OBJECT_EXISTS,
          "Object already exists in storage. Call commit.",
          409,
        );
      }
    } catch (error) {
      if (
        error instanceof ServerActionError &&
        error.code === DOCUMENT_ERROR_CODES.OBJECT_EXISTS
      ) {
        throw error;
      }
      // HEAD failures are transient for token minting; return the token anyway
      // and let the transfer surface real errors.
    }

    return {
      fileId: file.id,
      uploadRef: file.uploadRef ?? null,
      token: signed[0].token,
      expiresInSeconds:
        signed[0].expiresInSeconds ?? UPLOAD_INITIAL_TOKEN_TTL_SECONDS,
    };
  }

  /**
   * POST /api/uploads/files/[fileId]/commit
   * Verifies the object in storage and flips the file to `uploaded`.
   * No lease needed — server checks storage itself.
   */
  async commitFileRoute(
    userId: string,
    fileId: string,
    payload: CommitFileRoutePayload,
  ): Promise<CommitFileRouteResponse> {
    const validated = validateCommitFilePayload(payload);

    // Look up session by id only (auth context may differ from Server Action
    // that created the session), then verify document ownership.
    const session = await uploadSessionsRepository.findById(
      db,
      validated.sessionId,
    );

    if (!session) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "Upload session not found.",
      );
    }

    const document = await documentRepository.queries.findByIdForUser(
      db,
      session.documentId,
      userId,
    );

    if (!document) {
      throw new ServerActionError(ERROR_CODES.NOT_FOUND, "Access denied.");
    }

    if (session.status !== "active") {
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.SESSION_ENDED,
        `Upload session is ${session.status}.`,
      );
    }

    const file = await documentRepository.queries.findFileByIdForSession(
      db,
      fileId,
      validated.sessionId,
    );

    if (!file) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "File not found in this session.",
      );
    }

    // Verify the object actually landed in storage.
    let exists: boolean;
    try {
      exists = await supabaseStorageClient.objectExists(file.storageKey);
    } catch (storageError) {
      console.error(
        `Failed to verify file ${file.id} in storage at ${file.storageKey}:`,
        storageError,
      );
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.TRANSIENT,
        "Could not verify the uploaded file in storage. Please retry.",
      );
    }

    if (!exists) {
      console.debug(
        `File doesn't exists: ${file.id} in storage at ${file.storageKey}:`,
      );
      return {
        fileId: file.id,
        uploadStatus: file.uploadStatus,
      };
    }

    const updated = await documentRepository.commands.updateFile(db, {
      fileId: file.id,
      documentId: session.documentId,
      uploadStatus: "uploaded",
      failureCode: null,
    });

    return {
      fileId: file.id,
      uploadStatus: updated?.uploadStatus ?? file.uploadStatus,
    };
  }

  /**
   * POST /api/uploads/sessions/[sessionId]/heartbeat
   * Validates the lease epoch, refreshes last_heartbeat_at, persists progress.
   */
  async heartbeatSessionRoute(
    userId: string,
    sessionId: string,
    payload: HeartbeatSessionRoutePayload,
  ): Promise<HeartbeatSessionRouteResponse> {
    const validated = validateHeartbeatSessionPayload(payload);

    // Look up session by id only (auth context may differ from Server Action
    // that created the session), then verify document ownership.
    const session = await uploadSessionsRepository.findById(db, sessionId);

    if (!session) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "Upload session not found.",
      );
    }

    const document = await documentRepository.queries.findByIdForUser(
      db,
      session.documentId,
      userId,
    );

    if (!document) {
      throw new ServerActionError(ERROR_CODES.NOT_FOUND, "Access denied.");
    }

    if (session.status !== "active") {
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.SESSION_ENDED,
        `Upload session is ${session.status}.`,
      );
    }

    const now = Date.now();

    // Lease check: owner + epoch must match.
    if (
      session.leaseOwner !== validated.clientId ||
      session.leaseEpoch !== validated.leaseEpoch
    ) {
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.LEASE_LOST,
        "This client no longer holds the lease for this session.",
        409,
      );
    }

    // Lazy expiry
    if (now > session.recoveryExpiresAt.getTime()) {
      await uploadSessionsRepository.updateStatus(db, {
        sessionId: session.id,
        status: "abandoned",
        endReason: "recovery-window-elapsed",
      });
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.SESSION_ENDED,
        "Upload session recovery window has elapsed.",
      );
    }

    const progress =
      validated.files && validated.files.length > 0
        ? Object.fromEntries(
            validated.files.map((f) => [
              f.documentFileId,
              { status: f.status, offsetBytes: f.offsetBytes ?? null },
            ]),
          )
        : undefined;

    // Conditional on owner + epoch: a superseded holder must not refresh the
    // heartbeat or extend its own lease.
    const updated = await uploadSessionsRepository.touchHeartbeat(db, {
      sessionId: session.id,
      userId,
      leaseOwner: validated.clientId,
      leaseEpoch: validated.leaseEpoch,
      progress,
    });

    if (!updated) {
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.LEASE_LOST,
        "This client no longer holds the lease for this session.",
        409,
      );
    }

    return {
      sessionId: updated.id,
      leaseEpoch: updated.leaseEpoch,
      lastHeartbeatAt: updated.lastHeartbeatAt,
      recoveryExpiresAt: updated.recoveryExpiresAt,
      accepted: true,
    };
  }

  /**
   * POST /api/uploads/sessions/[sessionId]/release
   * Clears the lease on pagehide. Epoch-protected.
   */
  async releaseSessionRoute(
    userId: string,
    sessionId: string,
    payload: ReleaseSessionRoutePayload,
  ): Promise<ReleaseSessionRouteResponse> {
    const validated = validateReleaseSessionPayload(payload);

    // Look up session by id only (auth context may differ from Server Action
    // that created the session), then verify document ownership.
    const session = await uploadSessionsRepository.findById(db, sessionId);

    if (!session) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "Upload session not found.",
      );
    }

    const document = await documentRepository.queries.findByIdForUser(
      db,
      session.documentId,
      userId,
    );

    if (!document) {
      throw new ServerActionError(ERROR_CODES.NOT_FOUND, "Access denied.");
    }

    // Epoch check: only the current lease holder can release. The update is
    // conditional on owner + epoch so a stale tab cannot clear a new holder.
    const released = await uploadSessionsRepository.releaseLease(db, {
      sessionId,
      leaseOwner: validated.clientId,
      leaseEpoch: validated.leaseEpoch,
    });

    return {
      sessionId,
      released: Boolean(released),
    };
  }

  /**
   * POST /api/uploads/sessions/[sessionId]/complete
   * Verifies every file against storage, commits what landed, transitions
   * the session. No lease needed.
   */
  async completeSessionRoute(
    userId: string,
    sessionId: string,
  ): Promise<CompleteSessionRouteResponse> {
    // Look up session by id only (auth context may differ from Server Action
    // that created the session), then verify document ownership.
    const session = await uploadSessionsRepository.findById(db, sessionId);

    if (!session) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "Upload session not found.",
      );
    }

    const document = await documentRepository.queries.findByIdForUser(
      db,
      session.documentId,
      userId,
    );

    if (!document) {
      throw new ServerActionError(ERROR_CODES.NOT_FOUND, "Access denied.");
    }

    if (session.status === "completed") {
      return {
        sessionId: session.id,
        status: "completed",
        unreconciledFiles: [],
      };
    }

    if (session.status !== "active") {
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.SESSION_ENDED,
        `Upload session is ${session.status}.`,
      );
    }

    const files = await documentRepository.queries.findFilesBySessionId(
      db,
      session.id,
    );

    const unreconciled: CompleteSessionRouteResponse["unreconciledFiles"] = [];

    // Storage is the source of truth for bytes: verify every file that is
    // supposed to be present, commit what actually landed, and demote any
    // previously-uploaded file whose object is gone.
    for (const file of files) {
      const status = file.uploadStatus;

      if (status === "cancelled" || status === "expired") continue;

      let exists: boolean;
      try {
        exists = await supabaseStorageClient.objectExists(file.storageKey);
      } catch {
        // Transient storage failure — leave the row untouched and let the
        // client retry completion later.
        unreconciled.push({
          serverFileId: file.id,
          uploadStatus: file.uploadStatus,
        });
        continue;
      }

      if (exists) {
        if (status !== "uploaded") {
          const updated = await documentRepository.commands.updateFile(db, {
            fileId: file.id,
            documentId: session.documentId,
            uploadStatus: "uploaded",
            failureCode: null,
          });
          if (!updated) {
            unreconciled.push({
              serverFileId: file.id,
              uploadStatus: file.uploadStatus,
            });
          }
        }
        continue;
      }

      if (status === "uploaded") {
        await documentRepository.commands.updateFile(db, {
          fileId: file.id,
          documentId: session.documentId,
          uploadStatus: "failed",
          failureCode: "storage_object_missing",
        });
        unreconciled.push({
          serverFileId: file.id,
          uploadStatus: "failed",
        });
      } else {
        unreconciled.push({
          serverFileId: file.id,
          uploadStatus: file.uploadStatus,
        });
      }
    }

    if (unreconciled.length > 0) {
      return {
        sessionId: session.id,
        status: session.status,
        unreconciledFiles: unreconciled,
      };
    }

    const updatedFiles = await documentRepository.queries.findFilesBySessionId(
      db,
      session.id,
    );
    const isSuccessful = (status: DocumentFileDTO["uploadStatus"]) =>
      status === "uploaded";

    if (
      updatedFiles.length > 0 &&
      updatedFiles.every((f) => isSuccessful(f.uploadStatus))
    ) {
      await uploadSessionsRepository.updateStatus(db, {
        sessionId: session.id,
        status: "completed",
        endReason: "all-files-completed",
      });
      return {
        sessionId: session.id,
        status: "completed",
        unreconciledFiles: [],
      };
    }

    const allCancelledOrExpired = updatedFiles.every(
      (f) => f.uploadStatus === "cancelled" || f.uploadStatus === "expired",
    );
    if (allCancelledOrExpired) {
      await uploadSessionsRepository.updateStatus(db, {
        sessionId: session.id,
        status: "cancelled",
        endReason: "all-files-cancelled",
      });
      return {
        sessionId: session.id,
        status: "cancelled",
        unreconciledFiles: [],
      };
    }

    // Mixed terminal state: uploaded files are verified and committed while
    // siblings are cancelled/expired — the session's successful files are done.
    if (updatedFiles.some((f) => isSuccessful(f.uploadStatus))) {
      await uploadSessionsRepository.updateStatus(db, {
        sessionId: session.id,
        status: "completed",
        endReason: "files-finalized",
      });
      return {
        sessionId: session.id,
        status: "completed",
        unreconciledFiles: [],
      };
    }

    // Unreachable in practice: any non-terminal file was reported above.
    return {
      sessionId: session.id,
      status: session.status,
      unreconciledFiles: updatedFiles.map((f) => ({
        serverFileId: f.id,
        uploadStatus: f.uploadStatus,
      })),
    };
  }

  /**
   * Explicit resume (UploadFlow.md section 7 recovery decision table).
   *
   * The server decides resume/reupload/verify-commit for every file —
   * including live HEAD probes of stored TUS resources with freshly minted
   * tokens — and the client only executes the returned plan.
   */
  async resumeDocumentUpload(
    userId: string,
    payload: ResumeDocumentUploadActionPayload,
  ): Promise<ResumeDocumentUploadActionResponse> {
    const validated = validateResumeDocumentUploadPayload(payload);

    const document = await documentRepository.queries.findByIdForUser(
      db,
      validated.documentId,
      userId,
    );

    if (!document) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "Document not found or access denied.",
      );
    }

    const documentDTO: DocumentDTO = {
      documentId: document.id,
      title: document.title,
      description: document.description,
      processingStatus: document.processingStatus,
      createdAt: document.createdAt,
    };

    const latest =
      await uploadSessionsRepository.findLatestRowByDocumentIdForUser(
        db,
        validated.documentId,
        userId,
      );

    if (!latest) {
      return {
        document: documentDTO,
        sessionId: "",
        leaseEpoch: 0,
        canResume: false,
        reason: "no-session",
        files: [],
      };
    }

    if (latest.status !== "active") {
      return {
        document: documentDTO,
        sessionId: latest.id,
        leaseEpoch: latest.leaseEpoch,
        canResume: false,
        reason: "session-ended",
        files: [],
      };
    }

    const now = Date.now();

    // Lazy abandonment: an active session past its recovery window can no
    // longer be resumed.
    if (now > latest.recoveryExpiresAt.getTime()) {
      await uploadSessionsRepository.updateStatus(db, {
        sessionId: latest.id,
        status: "abandoned",
        endReason: "recovery-window-elapsed",
      });
      return {
        document: documentDTO,
        sessionId: latest.id,
        leaseEpoch: latest.leaseEpoch,
        canResume: false,
        reason: "session-expired",
        files: [],
      };
    }

    // Claim the single-writer lease for this resume attempt.
    const claimed = await uploadSessionsRepository.claimLease(db, {
      sessionId: latest.id,
      userId,
      leaseOwner: validated.clientId,
      leaseEpoch: latest.leaseEpoch,
    });

    if (!claimed) {
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.LEASE_HELD,
        "Another client holds this upload session.",
      );
    }

    const session = claimed;

    const files = await documentRepository.queries.findFilesBySessionId(
      db,
      session.id,
    );

    const filesNeedingTokens = files.filter(
      (file) => file.uploadStatus !== "uploaded",
    );

    const signedUrls =
      filesNeedingTokens.length > 0
        ? await this.mintSignedUploadUrls(
            filesNeedingTokens.map((file) => ({
              clientFileId: generateRandomString(5),
              serverFileId: file.id,
              storageKey: file.storageKey,
            })),
          )
        : [];

    const tokenByFileId = new Map(
      signedUrls.map((signed) => [signed.fileId, signed.token]),
    );

    const tusOrigin = new URL(env.NEXT_PUBLIC_SUPABASE_TUS_ENDPOINT).origin;
    const storageBucket = env.NEXT_PUBLIC_SUPABASE_STORAGE_BUCKET_NAME;

    const plans: DocumentFileRecoveryPlan[] = await Promise.all(
      files.map(async (file) => {
        const isReferenceWithinProviderLifetime = Boolean(
          file.uploadRef &&
          isExpectedUploadRef(file.uploadRef, {
            origin: tusOrigin,
            bucket: storageBucket,
            storageKey: file.storageKey,
          }) &&
          file.uploadRefCreatedAt &&
          now - file.uploadRefCreatedAt.getTime() <=
            UPLOAD_TUS_RESOURCE_LIFETIME_MS,
        );
        const token = tokenByFileId.get(file.id) ?? null;

        let probe: TusProbeOutcome = null;
        if (
          file.uploadStatus === "uploading" &&
          file.uploadRef &&
          isReferenceWithinProviderLifetime &&
          token
        ) {
          const result = await probeTusResource(file.uploadRef, token);
          probe = result.ok
            ? { ok: true, offsetBytes: result.offsetBytes }
            : { ok: false, reason: result.reason };
        }

        const action = decideFileRecoveryAction(
          {
            uploadStatus: file.uploadStatus,
            uploadRef: file.uploadRef,
            isReferenceWithinProviderLifetime,
          },
          probe,
        );

        return {
          serverFileId: file.id,
          filename: file.filename,
          mimeType: file.mimeType,
          fileSize: file.fileSize,
          contentSha256: file.contentSha256 ?? null,
          storageKey: file.storageKey,
          action,
          token: action === "resume" || action === "reupload" ? token : null,
          uploadRef: action === "resume" ? file.uploadRef : null,
          offsetBytes:
            action === "resume" && probe?.ok ? probe.offsetBytes : null,
        };
      }),
    );

    return {
      document: documentDTO,
      sessionId: session.id,
      leaseEpoch: session.leaseEpoch,
      canResume: true,
      files: plans,
    };
  }

  /**
   * GET /api/documents/[documentId]/upload-status
   * Polled by document cards in other tabs/devices.
   */
  async getDocumentUploadStatus(
    userId: string,
    documentId: string,
    sessionId?: string,
  ): Promise<DocumentUploadStatusRouteResponse> {
    const validated = validateUploadStatusRouteQuery({ sessionId });

    const status = await documentRepository.queries.getDocumentUploadStatus(
      db,
      userId,
      documentId,
      validated.sessionId,
    );

    if (!status) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "Document or upload session not found or access denied.",
      );
    }

    return status;
  }

  async getDocumentsSummary(
    userId: string,
  ): Promise<GetDocumentsSummaryActionResponse> {
    return documentRepository.queries.findDocumentsWithQuestionsCountForUser(
      db,
      userId,
    );
  }

  private async permanentlyDeleteDocument(userId: string, documentId: string) {
    const data = await db.transaction(async (tx) => {
      const deletedDocument = await documentRepository.commands.delete(tx, {
        userId,
        documentId,
      });

      if (deletedDocument === null) {
        throw new ServerActionError(
          ERROR_CODES.NOT_FOUND,
          "Document not found or access denied.",
        );
      }

      const documentStorageFolder = `user/${userId}/documents/${documentId}`;
      try {
        await supabaseStorageClient.deleteFolder(documentStorageFolder);
      } catch (storageError) {
        console.error(
          `Failed to delete storage objects for document ${documentId}:`,
          storageError,
        );
      }

      return {
        documentId: deletedDocument.documentId,
      };
    });

    return data;
  }

  async deleteDocument(
    userId: string,
    documentId: string,
    softDelete: boolean = true,
  ): Promise<DeleteDocumentActionResponse> {
    const validated = validateDeleteDocumentPayload({ documentId });

    if (!softDelete) {
      return await this.permanentlyDeleteDocument(userId, validated.documentId);
    }

    const document = await documentRepository.commands.update(db, {
      documentId: validated.documentId,
      userId: userId,
      delete: true,
    });

    if (!document) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "Document not found or access denied.",
      );
    }

    return {
      documentId: document.documentId,
    };
  }

  async deleteDocumentFile(
    userId: string,
    documentId: string,
    fileId: string,
  ): Promise<DeleteDocumentFileActionResponse> {
    const validated = validateDeleteDocumentFilePayload({
      documentId,
      fileId,
    });

    const documentWithSession =
      await documentRepository.queries.getSingleDocumentFileAndSession(
        db,
        userId,
        validated.documentId,
        validated.fileId,
      );

    if (!documentWithSession) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "Document not found for file.",
      );
    }
    if (!documentWithSession.file) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "File not found or accessed denied.",
      );
    }
    if (documentWithSession.session?.status === "active") {
      throw new ServerActionError(
        "FORBIDDEN",
        "Cannot delete file during active upload session.",
      );
    }
    if (documentWithSession.processingStatus !== "pending") {
      throw new ServerActionError(
        "FORBIDDEN",
        "Cannot delete file from processing/processed document.",
      );
    }

    // We do soft delete.
    const deletedFile = await documentRepository.commands.updateFile(db, {
      documentId: validated.documentId,
      fileId: validated.fileId,
      delete: true,
    });

    if (!deletedFile) {
      throw new ServerActionError(
        "FAILED",
        "Delete could not be succesful. Try again.",
      );
    }

    return {
      documentId: validated.documentId,
      fileId: deletedFile?.fileId,
    };
  }

  async updateDocument(
    userId: string,
    documentId: string,
    payload: { title?: string; description?: string },
  ): Promise<DocumentDTO> {
    const validated = validateUpdateDocumentPayload({
      documentId,
      title: payload.title,
      description: payload.description,
    });

    const updatedDoc = await documentRepository.commands.update(db, {
      documentId: validated.documentId,
      userId: userId,
      title: validated.title,
      description: validated.description,
    });

    if (!updatedDoc) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "Document not found or access denied.",
      );
    }

    return updatedDoc;
  }

  async getDocumentFileAccessUrl(
    userId: string,
    documentId: string,
    fileId: string,
    expiresIn = 3600,
  ): Promise<GetDocumentFileAccessUrlActionResponse> {
    const validated = validateGetDocumentFileAccessUrlPayload({
      documentId,
      fileId,
    });

    const file = await documentRepository.queries.findFileByIdForUser(
      db,
      userId,
      validated.documentId,
      validated.fileId,
    );

    if (!file) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "File not found or does not belong to this document.",
      );
    }

    let signedUrl: string;
    try {
      signedUrl = await supabaseStorageClient.getPageAccessUrl(
        file.storageKey,
        expiresIn,
      );
    } catch (storageError) {
      console.error(
        `Failed to generate access URL for file ${file.id} at ${file.storageKey}:`,
        storageError,
      );
      throw new ServerActionError(
        DOCUMENT_ERROR_CODES.TRANSIENT,
        "Could not generate a file access URL. Please retry.",
      );
    }

    return {
      fileId: file.id,
      filename: file.filename,
      mimeType: file.mimeType,
      fileSize: file.fileSize,
      signedUrl,
    };
  }

  async processDocument(
    userId: string,
    documentId: string,
  ): Promise<ProcessDocumentActionResponse> {
    const validated = validateProcessDocumentPayload({ documentId });

    const document = await documentRepository.commands.update(db, {
      documentId: validated.documentId,
      userId: userId,
      status: "queued",
    });

    if (!document) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "Document not found or access denied.",
      );
    }

    await inngest.send({
      name: PROCESS_DOCUMENT_EVENT_V2,
      data: {
        userId,
        documentId: validated.documentId,
      },
    });

    return {
      documentId: document.documentId,
      processingStatus: document.processingStatus,
    };
  }

  /**
   * Single user document in the exact shape the documents list renders
   * (`DocumentSearchData`), so the detail view can reuse the list mappers.
   */
  async getUserDocument(
    userId: string,
    documentId: string,
  ): Promise<GetUserDocumentActionResponse> {
    const validated = validateGetUserDocumentPayload({ documentId });

    const document = await documentRepository.queries.getUserDocument(
      db,
      userId,
      validated.documentId,
    );

    if (!document) {
      throw new ServerActionError(
        ERROR_CODES.NOT_FOUND,
        "Document not found or access denied.",
      );
    }

    return { document };
  }

  /**
   * User documents with search keys, status filter and cursor pagination —
   * all fields optional; called with an empty payload it is simply "all of
   * this user's documents, newest first".
   *
   * Fetches `pageSize + 1` rows to decide `hasMore`, so pages never skip or
   * duplicate a record: `cursor` holds the exact ORDER BY key of the last
   * returned row and must be replayed with the same filters.
   */
  async searchUserDocuments(
    userId: string,
    searchQuery: DocumentSearchQueryPayload = {},
  ): Promise<DocumentSearchQueryResponse> {
    const validated = validateDocumentSearchQueryPayload(searchQuery);

    const pageSize = Math.min(
      Math.max(
        Math.round(
          validated.pagination?.pageSize ??
            DocumentsService.DOCUMENTS_PAGE_SIZE,
        ),
        1,
      ),
      DocumentsService.MAX_DOCUMENTS_PAGE_SIZE,
    );

    const query = {
      searchKey: validated.searchKey ?? "",
      processingStatus: validated.processingStatus,
      pagination: {
        cursor: validated.pagination?.cursor
          ? decodeSearchCursor(
              validated.pagination.cursor,
              validateDocumentSearchCursor,
            )
          : undefined,
        pageSize,
      },
    };

    const data = await documentRepository.queries.searchUserDocuments(
      db,
      userId,
      query,
    );

    const hasMore = data.documents.length > query.pagination.pageSize;
    const items = hasMore
      ? data.documents.slice(0, query.pagination.pageSize)
      : data.documents;
    const lastItem = items[items.length - 1];

    return {
      documents: items,
      pagination: {
        cursor: lastItem
          ? encodeSearchCursor({
              createdAt: lastItem.createdAt,
              id: lastItem.documentId,
            })
          : "",
        hasMore: hasMore,
      },
    };
  }
}

export const documentsService = new DocumentsService();
