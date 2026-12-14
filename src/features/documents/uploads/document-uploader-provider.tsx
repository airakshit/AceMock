"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { authClient } from "@/lib/auth/auth-client";
import { env } from "@/config/env/client";
import { isProbeVerified } from "./upload-probe";
import {
  clearIdempotencyKey,
  createClientFileId,
  CREATE_DOCUMENT_IDEMPOTENCY_SCOPE,
  getClientId,
} from "./upload-identifiers";
import {
  clearStoredUploads,
  deleteStoredUpload,
  ensureFSHandleReadAccess,
  ensureFSHandlesReadAccess,
  loadStoredUpload,
  saveStoredUpload,
  sweepStoredUploads,
  type StoredUpload,
  type StoredUploadFile,
} from "./upload-session-storage";
import {
  SessionUploadManager,
  type SessionFileDescriptor,
} from "./upload-session-manager";
import { completeSession } from "./upload-routes";
import { resumeDocumentUploadAction } from "../actions/resume-document-upload";
import type {
  DocumentFileRecoveryPlan,
  DocumentFileWithSignedUrls,
} from "../dto/results";
import type { FileRecoveryAction } from "../types";
import type { DocumentFileItem } from "../schemas";
import type { FileProgressState } from "./upload.types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ResumableFileView {
  clientFileId: string;
  serverFileId: string;
  storageKey: string;
  attemptNo: number;
  filename: string;
  mimeType: string;
  fileSize: number;
  /** Whole-file SHA-256 the re-selected file must match. */
  sha256: string | null;
  /** Server recovery plan for this file. */
  action: FileRecoveryAction;
  /** Fresh, short-lived token minted by the resume server action. */
  token: string;
  /** Existing TUS resource to continue (only for action === "resume"). */
  uploadRef: string | null;
  /** Server-confirmed byte offset (only for action === "resume"). */
  offsetBytes: number | null;
  /**
   * Restored File — from the persisted File System Access handle.
   * null when it must be re-selected by the user.
   */
  file: File | null;
  /** Persisted handle, carried forward on refresh so restores keep working. */
  handle?: FileSystemFileHandle | null;
}

export interface ResumeTarget {
  documentId: string;
  sessionId: string;
  title: string;
  description: string | null;
  /** Files (with restored blobs) already enqueued into the session. */
  files: ResumableFileView[];
  /** Files whose content could not be restored — need a SHA-256 re-select. */
  filesNeedingReselect: ResumableFileView[];
  /** Files the server transferred/committed already; resume skips them. */
  skippedServerFileIds: string[];
}

export type UploaderContextValue = {
  /** Set while a resume session is being bootstrapped. */
  isResumeBusy: boolean;
  /** Every document actively transferring in this tab. */
  activeDocumentIds: string[];
  /** Non-null while a resumed session has files pending re-selection. */
  resumeTarget: ResumeTarget | null;
  startResume: (documentId: string) => Promise<void>;
  attachReselectedFile: (view: ResumableFileView, file: File) => Promise<void>;
  beginUploadSession: (params: BeginUploadSessionParams) => Promise<boolean>;
  notifyKnownDocuments: (documentIds: string[]) => void;

  uploadStates: Record<string, FileProgressState>;
  uploadStatesByServerFileId: Record<string, FileProgressState>;
  progressByDocumentId: Record<string, number>;
  totalProgress: number;

  removeFile: (clientFileId: string) => void;
  pauseFile: (clientFileId: string) => void;
  resumeFile: (clientFileId: string) => void;
  retryFile: (clientFileId: string) => void;
  pauseAll: () => void;
  resumeAll: () => void;
  retryAll: () => void;
};

export interface BeginUploadSessionParams {
  documentId: string;
  sessionId: string;
  title: string;
  description: string | null;
  files: DocumentFileItem[];
  /** Whole-file SHA-256 per clientFileId, computed before the create action. */
  probes: Map<string, string>;
  /** File System Access handles per clientFileId (drop/picker, Chromium). */
  fileHandles: Map<string, FileSystemFileHandle | null>;
  credentials: DocumentFileWithSignedUrls[];
  /** Lease epoch granted by the create action (0 until server v2 lands). */
  leaseEpoch?: number;
  onLocked?: () => void;
}

interface PendingResumeSession {
  userId: string;
  documentId: string;
  sessionId: string;
  leaseEpoch: number;
  title: string;
  description: string | null;
  createdAt: number;
}

const DocumentUploaderContext = createContext<UploaderContextValue | null>(
  null,
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Rehydrates a File for a recovery-plan entry from the persisted File
 * System Access handle, re-verifying the whole-file SHA-256 (the file on
 * disk may have changed since the session started).
 */
async function restoreFileViaHandle(
  plan: DocumentFileRecoveryPlan,
  expectedSha256: string | null,
  handle: FileSystemFileHandle | null,
): Promise<File | null> {
  if (!handle) return null;

  try {
    /**
     * MDN query → request → getFile pattern: Chromium reverts access to a
     * persisted handle after every page load, and calling getFile() directly
     * in that state throws. Query → request (inside the Resume click
     * gesture) → only then getFile().
     */
    if (!(await ensureFSHandleReadAccess(handle))) {
      return null; // access refused/expired → re-select fallback
    }

    let file = await handle.getFile();

    // Cheap sanity: exact size drift means the hash WILL fail — skip hashing.
    if (file.size !== plan.fileSize) return null;

    if (!(await isProbeVerified(file, expectedSha256))) return null;

    // Present the original name to Uppy (handles expose on-disk names).
    if (file.name !== plan.filename) {
      file = new File([file], plan.filename, {
        type: file.type,
        lastModified: file.lastModified,
      });
    }

    return file;
  } catch (error) {
    console.error("[DocumentUploaderProvider] handle restore failed:", error);
    return null;
  }
}

function viewToDescriptor(view: ResumableFileView): SessionFileDescriptor {
  if (!view.file) {
    throw new Error("Cannot build a descriptor for a file without bytes.");
  }

  return {
    clientFileId: view.clientFileId,
    file: view.file,
    serverFileId: view.serverFileId,
    attemptNo: view.attemptNo,
    storageKey: view.storageKey,
    token: view.token,
    uploadUrl: view.action === "resume" ? view.uploadRef : null,
  };
}

function buildRecordFromViews(
  pending: PendingResumeSession,
  views: ResumableFileView[],
): StoredUpload {
  return {
    userId: pending.userId,
    documentId: pending.documentId,
    sessionId: pending.sessionId,
    title: pending.title,
    description: pending.description,
    createdAt: pending.createdAt,
    updatedAt: Date.now(),
    files: views.map<StoredUploadFile>((view) => ({
      fileId: view.serverFileId,
      attemptNo: view.attemptNo,
      name: view.filename,
      size: view.fileSize,
      type: view.mimeType,
      lastModified: view.file?.lastModified ?? 0,
      sha256: view.sha256 ?? "",
      handle: view.handle ?? null,
    })),
  };
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export function DocumentUploaderProvider({
  children,
}: {
  children: ReactNode;
}) {
  const sessionQuery = authClient.useSession();
  const userId = sessionQuery.data?.user?.id ?? null;

  const [manager] = useState(
    () =>
      new SessionUploadManager({
        onError: (message) => toast.error(message),
        onLockUnavailable: () =>
          toast.error(
            "This upload is already running in another browser tab.",
          ),
        onCompleted: () => {},
      }),
  );

  const snapshot = useSyncExternalStore(
    manager.subscribe,
    manager.getSnapshot,
    manager.getSnapshot,
  );

  const [resumeTarget, setResumeTarget] = useState<ResumeTarget | null>(null);
  const [isResumeBusy, setIsResumeBusy] = useState(false);

  const userIdRef = useRef<string | null>(userId);
  const previousUserIdRef = useRef<string | null>(null);
  const isResumeBusyRef = useRef(false);
  const pendingResumeRef = useRef<PendingResumeSession | null>(null);

  useEffect(() => {
    userIdRef.current = userId;

    const previous = previousUserIdRef.current;
    if (previous && previous !== userId) {
      // Signed out (or switched accounts) in the same tab: never let the next
      // account inherit server ids, idempotency keys or FS handles. Stop the
      // old sessions first so no heartbeat/commit is sent for the new user.
      manager.stopAll();
      setResumeTarget(null);
      pendingResumeRef.current = null;
      clearIdempotencyKey(CREATE_DOCUMENT_IDEMPOTENCY_SCOPE);
      void clearStoredUploads();
    }
    previousUserIdRef.current = userId;
  }, [userId, manager]);

  useEffect(
    () => () => {
      // Whole provider unmounts (full page leave): release leases and stop
      // heartbeats. Do NOT cancel in-flight uploads — the server session
      // stays resumable.
      manager.stopAll();
    },
    [manager],
  );

  /**
   * Graceful offline handling: tus retryDelays recovers from transient drops,
   * but an explicit offline → paused / online → resume cycle avoids burning
   * retries during long outages and keeps heartbeats meaningful.
   */
  const autoPausedDuringOfflineRef = useRef(false);

  useEffect(() => {
    const handleOffline = () => {
      if (snapshot.activeDocumentIds.length === 0) return;
      manager.pauseAll();
      autoPausedDuringOfflineRef.current = true;
    };

    const handleOnline = () => {
      if (!autoPausedDuringOfflineRef.current) return;
      autoPausedDuringOfflineRef.current = false;
      manager.resumeAll();
    };

    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, [manager, snapshot.activeDocumentIds.length]);

  const notifyKnownDocuments = useCallback((documentIds: string[]) => {
    const currentUserId = userIdRef.current;
    if (!currentUserId) return;

    void sweepStoredUploads(documentIds, currentUserId).catch((error) =>
      console.error("[DocumentUploaderProvider] sweep failed:", error),
    );
  }, []);

  /**
   * Create path — after createDocumentAction returned document + session +
   * credentials. Metadata is persisted (never blobs), then the session is
   * accepted into the bounded queue.
   */
  const beginUploadSession = useCallback(
    async (params: BeginUploadSessionParams): Promise<boolean> => {
      const currentUserId = userIdRef.current;
      if (!currentUserId) {
        toast.error("Your session expired. Sign in again to upload.");
        return false;
      }

      const credentialsByClientId = new Map(
        params.credentials.map((credential) => [
          credential.clientFileId,
          credential,
        ]),
      );

      const files: SessionFileDescriptor[] = [];
      const recordFiles: StoredUploadFile[] = [];

      for (const item of params.files) {
        const credential = credentialsByClientId.get(item.clientFileId);
        if (!credential) {
          console.warn(
            "[DocumentUploaderProvider] missing credential for",
            item.clientFileId,
          );
          continue;
        }

        const sha256 =
          credential.sha256 ??
          params.probes.get(item.clientFileId) ??
          "";
        const attemptNo = credential.attemptNo ?? 1;

        files.push({
          clientFileId: item.clientFileId,
          file: item.file,
          serverFileId: credential.fileId,
          attemptNo,
          storageKey: credential.storageKey ?? credential.storagePath,
          token: credential.token,
          expiresInSeconds: credential.expiresInSeconds,
        });

        recordFiles.push({
          fileId: credential.fileId,
          attemptNo,
          name: item.file.name,
          size: item.file.size,
          type: item.file.type || "application/octet-stream",
          lastModified: item.file.lastModified,
          sha256,
          handle: params.fileHandles.get(item.clientFileId) ?? null,
        });
      }

      if (files.length === 0) {
        toast.error("No uploadable files were prepared.");
        return false;
      }

      const record: StoredUpload = {
        userId: currentUserId,
        documentId: params.documentId,
        sessionId: params.sessionId,
        title: params.title,
        description: params.description,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        files: recordFiles,
      };

      const accepted = await manager.enqueue({
        userId: currentUserId,
        documentId: params.documentId,
        sessionId: params.sessionId,
        leaseEpoch: params.leaseEpoch ?? 0,
        clientId: getClientId(),
        bucketName: env.NEXT_PUBLIC_SUPABASE_STORAGE_BUCKET_NAME,
        files,
        record,
      });

      if (!accepted) {
        params.onLocked?.();
      }

      return accepted;
    },
    [manager],
  );

  /**
   * Resume an interrupted upload. Called ONLY by the explicit "Resume upload"
   * button on the document card.
   *
   * The recovery plan comes from the SERVER (it decides resume/reupload/
   * verify-commit/skip after HEAD-probing stored TUS resources) — local
   * state only supplies restorable files, never resume decisions.
   */
  const startResume = useCallback(
    async (documentId: string) => {
      if (isResumeBusyRef.current) return;
      const currentUserId = userIdRef.current;
      if (!currentUserId) {
        toast.error("Your session expired. Sign in again to resume.");
        return;
      }

      isResumeBusyRef.current = true;
      setIsResumeBusy(true);

      try {
        // 1. Server-side recovery algorithm (decision table + HEAD probes).
        const result = await resumeDocumentUploadAction({
          documentId,
          clientId: getClientId(),
        });
        if (!result.success) {
          toast.error(result.error.message);
          return;
        }

        const { document, files: plans, canResume, reason } = result.data;

        if (!canResume) {
          const reasonText =
            reason === "session-expired"
              ? "The recovery window for this upload has elapsed."
              : reason === "no-session"
                ? "There is no upload session to continue."
                : "This upload can no longer be continued.";
          toast.error(reasonText);
          return;
        }

        // 2. Local persistence record (metadata + FS handles only).
        const persisted = await loadStoredUpload(documentId, currentUserId);
        const persistedByFileId = new Map(
          (persisted?.files ?? []).map((file) => [file.fileId, file]),
        );

        const restorable: ResumableFileView[] = [];
        const needingReselect: ResumableFileView[] = [];
        const skippedServerFileIds: string[] = [];

        for (const plan of plans) {
          // `verify-commit` means the bytes are already in storage; the
          // server finalizes it, so the client has nothing to transfer.
          if (plan.action === "skip" || plan.action === "verify-commit") {
            skippedServerFileIds.push(plan.serverFileId);
          }
        }

        const restorePlans = plans.filter(
          (plan) =>
            plan.action === "resume" || plan.action === "reupload",
        );

        /**
         * Batched permission wave: request read access for EVERY restorable
         * persisted handle in ONE concurrent burst inside this click's user
         * activation.
         */
        const handleGrants = await ensureFSHandlesReadAccess(
          restorePlans.map(
            (plan) => persistedByFileId.get(plan.serverFileId)?.handle ?? null,
          ),
        );

        for (const [entryIndex, plan] of restorePlans.entries()) {
          const persistedFile = persistedByFileId.get(plan.serverFileId);
          /**
           * Identity priority: server-computed SHA-256 → locally persisted
           * SHA-256 → legacy `contentProbe` (old rows). A legacy partial probe
           * can only ever fail closed (re-select), never falsely pass.
           */
          const expectedSha256 =
            plan.sha256 ?? persistedFile?.sha256 ?? plan.contentProbe ?? null;

          const view: ResumableFileView = {
            clientFileId: persistedFile
              ? `${plan.serverFileId}:${persistedFile.attemptNo}`
              : createClientFileId(),
            serverFileId: plan.serverFileId,
            storageKey: plan.storageKey ?? plan.storagePath,
            attemptNo: plan.attemptNo ?? persistedFile?.attemptNo ?? 1,
            filename: plan.filename,
            mimeType: plan.mimeType,
            fileSize: plan.fileSize,
            sha256: expectedSha256,
            action: plan.action,
            token: plan.token ?? "",
            uploadRef: plan.uploadRef,
            offsetBytes: plan.offsetBytes,
            file: null,
            handle: persistedFile?.handle ?? null,
          };

          const restorableHandle =
            handleGrants[entryIndex] === true
              ? (persistedFile?.handle ?? null)
              : null;

          const restoredFile = await restoreFileViaHandle(
            plan,
            expectedSha256,
            restorableHandle,
          );

          if (restoredFile) {
            view.file = restoredFile;
            restorable.push(view);
          } else {
            needingReselect.push(view);
          }
        }

        const pendingPlans = plans.filter(
          (plan) => plan.action === "resume" || plan.action === "reupload",
        );

        if (pendingPlans.length === 0) {
          // Bytes are all in storage; ask the server to verify + commit the
          // session (files caught in `verify-commit` need no transfer).
          try {
            await completeSession(result.data.sessionId, {
              files: plans.map((plan) => ({
                documentFileId: plan.serverFileId,
              })),
            });
            await deleteStoredUpload(documentId);
            toast.success(
              "All files of this attempt are uploaded — document is ready.",
            );
            if (typeof window !== "undefined") {
              window.dispatchEvent(new Event("documents:refresh"));
            }
          } catch (error) {
            const message =
              error instanceof Error
                ? error.message
                : "Could not finalize the upload session.";
            toast.error(message);
          }
          return;
        }

        const pending: PendingResumeSession = {
          userId: currentUserId,
          documentId,
          sessionId: result.data.sessionId,
          leaseEpoch: result.data.leaseEpoch ?? 0,
          title: document.title,
          description: document.description,
          createdAt: persisted?.createdAt ?? Date.now(),
        };

        // 3. Refresh the persistence record from the recovery plan so a
        //    browser close mid-resume keeps the CURRENT truth.
        const allViews = [...restorable, ...needingReselect];
        await saveStoredUpload(buildRecordFromViews(pending, allViews));

        // 4. Publish the resume target (the re-select flow's data source).
        setResumeTarget({
          documentId: document.documentId,
          sessionId: result.data.sessionId,
          title: document.title,
          description: document.description,
          files: restorable,
          filesNeedingReselect: needingReselect,
          skippedServerFileIds,
        });

        // The session context is needed until the LAST re-selection lands —
        // even when some files are already transferring.
        pendingResumeRef.current = pending;

        if (restorable.length > 0) {
          const queued = await manager.enqueue({
            ...pending,
            bucketName: env.NEXT_PUBLIC_SUPABASE_STORAGE_BUCKET_NAME,
            clientId: getClientId(),
            files: restorable.map(viewToDescriptor),
            record: buildRecordFromViews(pending, allViews),
          });

          if (!queued) {
            pendingResumeRef.current = null;
            toast.error(
              "This upload is already running in another browser tab.",
            );
          }
        }

        if (needingReselect.length > 0) {
          // Nothing to transfer until the user re-selects; keep the session
          // context so the final re-select can start the queue entry.
          toast.info(
            `${needingReselect.length} file(s) must be re-selected to continue — content is verified before upload resumes.`,
          );
        } else {
          pendingResumeRef.current = null;
        }
      } catch (error) {
        console.error("[DocumentUploaderProvider] resume failed:", error);
        toast.error("Failed to resume upload.");
      } finally {
        isResumeBusyRef.current = false;
        setIsResumeBusy(false);
      }
    },
    [manager],
  );

  /**
   * Re-select fallback: SHA-256 identity, then continue the same session.
   * A name/size match alone NEVER passes.
   */
  const attachReselectedFile = useCallback(
    async (view: ResumableFileView, file: File) => {
      const target = resumeTarget;
      if (!target) return;

      if (!(await isProbeVerified(file, view.sha256))) {
        toast.error(
          `The selected file does not match the original content of "${view.filename}". Pick the exact file you started with.`,
        );
        return;
      }

      try {
        const remaining = target.filesNeedingReselect.filter(
          (candidate) => candidate.serverFileId !== view.serverFileId,
        );
        const updatedView: ResumableFileView = { ...view, file };
        const allViews = [...target.files, updatedView];
        const pending = pendingResumeRef.current;

        /**
         * A re-selected file is a NEW transfer attempt for the same server
         * row: keep a fresh clientFileId so Uppy never reuses a completed
         * object's id, but retain the server identity/attempt for the DTO.
         */
        const reselectedDescriptor = {
          ...viewToDescriptor(updatedView),
          clientFileId: createClientFileId(),
        };

        if (manager.hasRuntime(target.documentId)) {
          manager.addFiles(target.documentId, [reselectedDescriptor]);

          if (pending) {
            await manager.refreshRecord(
              target.documentId,
              buildRecordFromViews(pending, allViews),
            );
          }

          if (remaining.length === 0) {
            pendingResumeRef.current = null;
            manager.uploadSession(target.documentId);
          }
        } else if (remaining.length === 0) {
          const pending = pendingResumeRef.current;
          if (!pending) {
            toast.error("The resume session is no longer available.");
            return;
          }

          await manager.enqueue({
            ...pending,
            bucketName: env.NEXT_PUBLIC_SUPABASE_STORAGE_BUCKET_NAME,
            clientId: getClientId(),
            files: allViews.map(viewToDescriptor),
            record: buildRecordFromViews(pending, allViews),
          });
          pendingResumeRef.current = null;
        }

        setResumeTarget((previous) =>
          previous
            ? {
                ...previous,
                files: allViews,
                filesNeedingReselect: remaining,
              }
            : previous,
        );
      } catch (error) {
        console.error("[DocumentUploaderProvider] reselect failed:", error);
        toast.error("Could not attach the re-selected file.");
      }
    },
    [manager, resumeTarget],
  );

  const activeDocumentIds = snapshot.activeDocumentIds;

  const contextValue = useMemo<UploaderContextValue>(() => {
    return {
      isResumeBusy,
      activeDocumentIds,
      resumeTarget,
      startResume,
      attachReselectedFile,
      beginUploadSession,
      notifyKnownDocuments,

      uploadStates: snapshot.uploadStatesByClientFileId,
      uploadStatesByServerFileId: snapshot.uploadStatesByServerFileId,
      progressByDocumentId: snapshot.progressByDocumentId,
      totalProgress: snapshot.totalProgress,

      removeFile: (clientFileId) => manager.removeFile(clientFileId),
      pauseFile: (clientFileId) => manager.pauseFile(clientFileId),
      resumeFile: (clientFileId) => manager.resumeFile(clientFileId),
      retryFile: (clientFileId) => manager.retryFile(clientFileId),
      pauseAll: () => manager.pauseAll(),
      resumeAll: () => manager.resumeAll(),
      retryAll: () => manager.retryAll(),
    };
  }, [
    activeDocumentIds,
    isResumeBusy,
    resumeTarget,
    startResume,
    attachReselectedFile,
    beginUploadSession,
    notifyKnownDocuments,
    snapshot.uploadStatesByClientFileId,
    snapshot.uploadStatesByServerFileId,
    snapshot.progressByDocumentId,
    snapshot.totalProgress,
    manager,
  ]);

  return (
    <DocumentUploaderContext.Provider value={contextValue}>
      {children}
    </DocumentUploaderContext.Provider>
  );
}

export function useDocumentUploaderContext(): UploaderContextValue {
  const ctx = useContext(DocumentUploaderContext);
  if (!ctx) {
    throw new Error(
      "useDocumentUploaderContext must be used inside <DocumentUploaderProvider>.",
    );
  }
  return ctx;
}
