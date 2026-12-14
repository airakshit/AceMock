"use client";

import type { UppyFile } from "@uppy/core";
import type { FileProgressState, UploadStatus, DocumentUploadMeta } from "./upload.types";
import {
  createSessionUppy,
  type SessionUppy,
  type SessionUppyFileInput,
} from "./create-uppy";
import { UploadTokenCache } from "./upload-token-cache";
import { UploadSessionCoordinator } from "./upload-coordinator";
import {
  deleteStoredUpload,
  saveStoredUpload,
  type StoredUpload,
} from "./upload-session-storage";
import { mintUploadToken, saveUploadReference } from "./upload-routes";
import { UPLOAD_MAX_ACTIVE_SESSIONS } from "./upload-session-constants";

/** Window event the documents list listens to (see YourDocuments). */
const DOCUMENTS_REFRESH_EVENT = "documents:refresh";

/** One file handed to a session's Uppy instance. */
export interface SessionFileDescriptor {
  clientFileId: string;
  file: File;
  serverFileId: string;
  attemptNo: number;
  storageKey: string;
  /** Pre-minted token (create/resume response). */
  token?: string | null;
  expiresInSeconds?: number;
  /** Existing TUS resource (resume only). */
  uploadUrl?: string | null;
}

export interface StartSessionParams {
  userId: string;
  documentId: string;
  sessionId: string;
  leaseEpoch: number;
  clientId: string;
  bucketName: string;
  files: SessionFileDescriptor[];
  /** Metadata record persisted before bytes move. */
  record: StoredUpload;
}

export interface SessionUploadsSnapshot {
  uploadStatesByServerFileId: Record<string, FileProgressState>;
  uploadStatesByClientFileId: Record<string, FileProgressState>;
  /** Documents this tab is actively transferring (queue excluded). */
  activeDocumentIds: string[];
  /** Per-document 0–100 progress for the live card. */
  progressByDocumentId: Record<string, number>;
  /** Aggregate 0–100 across every active session. */
  totalProgress: number;
}

const EMPTY_SNAPSHOT: SessionUploadsSnapshot = {
  uploadStatesByServerFileId: {},
  uploadStatesByClientFileId: {},
  activeDocumentIds: [],
  progressByDocumentId: {},
  totalProgress: 0,
};

type Listener = () => void;

interface SessionRuntime {
  params: StartSessionParams;
  sessionUppy: SessionUppy;
  tokens: UploadTokenCache;
  coordinator: UploadSessionCoordinator;
  /**
   * `activating` reserves a concurrency slot synchronously while the Web
   * Lock is being acquired, so the queue pump cannot over-admit sessions.
   */
  status: "queued" | "activating" | "active";
  detachUppy: () => void;
}

export interface SessionManagerCallbacks {
  onError: (message: string) => void;
  onLockUnavailable: (documentId: string) => void;
  onCompleted: (documentId: string) => void;
}

/**
 * Owns every live upload session in this tab.
 *
 * Each session has its own Uppy instance and token cache; a bounded queue
 * limits how many sessions transfer at once (`UPLOAD_MAX_ACTIVE_SESSIONS`).
 * The manager is not a React component: it survives form remounts and
 * publishes a stable snapshot through `subscribe`/`getSnapshot` for
 * `useSyncExternalStore`.
 */
export class SessionUploadManager {
  private readonly runtimes = new Map<string, SessionRuntime>();
  private readonly queue: string[] = [];
  private readonly listeners = new Set<Listener>();

  private snapshot: SessionUploadsSnapshot = EMPTY_SNAPSHOT;
  private isDirty = true;

  constructor(private readonly callbacks: SessionManagerCallbacks) {}

  // -------------------------------------------------------------------------
  // External store
  // -------------------------------------------------------------------------

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): SessionUploadsSnapshot => {
    if (this.isDirty) {
      this.snapshot = this.computeSnapshot();
      this.isDirty = false;
    }
    return this.snapshot;
  };

  private notify() {
    this.isDirty = true;
    for (const listener of this.listeners) listener();
  }

  // -------------------------------------------------------------------------
  // Session lifecycle
  // -------------------------------------------------------------------------

  /**
   * Accepts a session into the queue. Metadata is persisted once this tab
   * actually acquires the Web Lock (see `activate`). Resolves true once the
   * session has been accepted (it may still be waiting for a slot).
   */
  async enqueue(params: StartSessionParams): Promise<boolean> {
    const existing = this.runtimes.get(params.documentId);
    if (existing) return true;

    /**
     * Persistence happens only AFTER the Web Lock is granted (see
     * `activate`). Writing before the lock would let a losing tab overwrite
     * the winning tab's record (same documentId, same IndexedDB) with a
     * record that lacks its File System Access handles.
     */
    const runtime = this.buildRuntime(params);
    this.runtimes.set(params.documentId, runtime);
    this.notify();

    if (this.activeCount() >= UPLOAD_MAX_ACTIVE_SESSIONS) {
      runtime.status = "queued";
      this.queue.push(params.documentId);
      return true;
    }

    return this.activate(runtime);
  }

  /** Adds files to an existing session (resume re-selection path). */
  addFiles(documentId: string, files: SessionFileDescriptor[]): boolean {
    const runtime = this.runtimes.get(documentId);
    if (!runtime || files.length === 0) return false;

    for (const descriptor of files) {
      this.seedToken(runtime, descriptor);
      try {
        runtime.sessionUppy.addFile(toUppyFileInput(runtime, descriptor));
      } catch (error) {
        console.error("[session-manager] addFile failed:", error);
      }
    }

    this.notify();
    return true;
  }

  /** (Re)starts Uppy for a session — used after late re-selection. */
  uploadSession(documentId: string): void {
    const runtime = this.runtimes.get(documentId);
    if (!runtime || runtime.status !== "active") return;

    void runtime.sessionUppy.uppy.upload().catch((error) => {
      console.error("[session-manager] upload failed:", error);
    });
  }

  /** Rebuilds a session's stored metadata after a server plan refresh. */
  async refreshRecord(documentId: string, record: StoredUpload): Promise<void> {
    const runtime = this.runtimes.get(documentId);
    if (runtime) runtime.params.record = record;
    await saveStoredUpload(record);
  }

  hasRuntime(documentId: string): boolean {
    return this.runtimes.has(documentId);
  }

  getLease(documentId: string): { leaseEpoch: number; clientId: string } | null {
    const runtime = this.runtimes.get(documentId);
    if (!runtime) return null;
    return {
      leaseEpoch: runtime.params.leaseEpoch,
      clientId: runtime.params.clientId,
    };
  }

  stopAll(): void {
    for (const runtime of this.runtimes.values()) {
      runtime.coordinator.stop();
    }
    this.runtimes.clear();
    this.queue.length = 0;
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Per-file controls
  // -------------------------------------------------------------------------

  pauseFile(clientFileId: string): void {
    const found = this.findUppyFile(clientFileId);
    if (found && !found.file.isPaused) {
      found.runtime.sessionUppy.uppy.pauseResume(found.file.id);
    }
  }

  resumeFile(clientFileId: string): void {
    const found = this.findUppyFile(clientFileId);
    if (found && found.file.isPaused) {
      found.runtime.sessionUppy.uppy.pauseResume(found.file.id);
    }
  }

  retryFile(clientFileId: string): void {
    const found = this.findUppyFile(clientFileId);
    if (found) {
      void found.runtime.sessionUppy.uppy.retryUpload(found.file.id);
    }
  }

  removeFile(clientFileId: string): void {
    const found = this.findUppyFile(clientFileId);
    if (found) {
      found.runtime.sessionUppy.uppy.removeFile(found.file.id);
    }
  }

  pauseAll(): void {
    for (const runtime of this.activeRuntimes()) runtime.sessionUppy.uppy.pauseAll();
  }

  resumeAll(): void {
    for (const runtime of this.activeRuntimes()) runtime.sessionUppy.uppy.resumeAll();
  }

  retryAll(): void {
    for (const runtime of this.activeRuntimes()) {
      void runtime.sessionUppy.uppy.retryAll();
    }
  }

  clearAll(): void {
    for (const runtime of this.activeRuntimes()) runtime.sessionUppy.uppy.cancelAll();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private buildRuntime(params: StartSessionParams): SessionRuntime {
    const tokens = new UploadTokenCache(async (fileId) => {
      const response = await mintUploadToken(fileId, {
        sessionId: params.sessionId,
        leaseEpoch: params.leaseEpoch,
        clientId: params.clientId,
      });
      return {
        token: response.token,
        expiresInSeconds: response.expiresInSeconds,
      };
    });

    for (const descriptor of params.files) {
      if (descriptor.token) {
        tokens.seed(
          descriptor.serverFileId,
          descriptor.token,
          descriptor.expiresInSeconds,
        );
      }
    }

    const sessionUppy = createSessionUppy({
      documentId: params.documentId,
      sessionId: params.sessionId,
      leaseEpoch: params.leaseEpoch,
      clientId: params.clientId,
      tokenCache: tokens,
      saveUploadRef: async (fileId, uploadRef) => {
        await saveUploadReference(fileId, {
          sessionId: params.sessionId,
          uploadRef,
          leaseEpoch: params.leaseEpoch,
          clientId: params.clientId,
        });
      },
      onError: (error) => {
        this.callbacks.onError(
          error instanceof Error ? error.message : "An upload failed.",
        );
      },
    });

    for (const descriptor of params.files) {
      sessionUppy.addFile(toUppyFileInput(null, descriptor, params));
    }

    const coordinator = new UploadSessionCoordinator({
      documentId: params.documentId,
      sessionId: params.sessionId,
      leaseEpoch: params.leaseEpoch,
      clientId: params.clientId,
      uppy: sessionUppy.uppy,
      expectedFileCount: params.record.files.length,
      onLockUnavailable: () =>
        this.callbacks.onLockUnavailable(params.documentId),
      onSessionFinished: (outcome) =>
        this.handleSessionFinished(params.documentId, outcome),
      onError: (message) => this.callbacks.onError(message),
    });

    const notify = () => this.notify();
    sessionUppy.uppy.on("state-update", notify);
    sessionUppy.uppy.on("upload-progress", notify);
    sessionUppy.uppy.on("upload-error", notify);

    return {
      params,
      sessionUppy,
      tokens,
      coordinator,
      status: "queued",
      detachUppy: () => {
        sessionUppy.uppy.off("state-update", notify);
        sessionUppy.uppy.off("upload-progress", notify);
        sessionUppy.uppy.off("upload-error", notify);
      },
    };
  }

  private seedToken(runtime: SessionRuntime, descriptor: SessionFileDescriptor) {
    if (!descriptor.token) return;
    runtime.tokens.seed(
      descriptor.serverFileId,
      descriptor.token,
      descriptor.expiresInSeconds,
    );
  }

  private async activate(runtime: SessionRuntime): Promise<boolean> {
    // Reserve the slot before the first await so pump() cannot over-admit.
    runtime.status = "activating";
    this.notify();

    const acquired = await runtime.coordinator.start();

    if (!acquired) {
      // Another tab owns the session. Do NOT delete the shared record: it
      // belongs to the tab that actually holds the lock.
      this.teardown(runtime.params.documentId, { deleteRecord: false });
      return false;
    }

    // Metadata is persisted before any byte moves, now that this tab owns
    // the session.
    await saveStoredUpload(runtime.params.record);

    // The tab may have stopped/unmounted while persistence was in flight;
    // never start bytes after the lifecycle was torn down.
    if (this.runtimes.get(runtime.params.documentId) !== runtime) {
      return false;
    }

    runtime.status = "active";
    this.notify();

    void runtime.sessionUppy.uppy.upload().catch((error) => {
      console.error("[session-manager] upload failed:", error);
    });

    return true;
  }

  private handleSessionFinished(
    documentId: string,
    outcome: "completed" | "lost",
  ): void {
    if (outcome === "completed") {
      this.callbacks.onCompleted(documentId);
      void deleteStoredUpload(documentId);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event(DOCUMENTS_REFRESH_EVENT));
      }
    }

    this.teardown(documentId, { deleteRecord: false });
  }

  private teardown(
    documentId: string,
    options: { deleteRecord: boolean },
  ): void {
    const runtime = this.runtimes.get(documentId);
    if (!runtime) return;

    runtime.detachUppy();
    runtime.coordinator.stop();
    runtime.tokens.clear();
    runtime.sessionUppy.uppy.destroy();

    this.runtimes.delete(documentId);
    const queuedIndex = this.queue.indexOf(documentId);
    if (queuedIndex >= 0) this.queue.splice(queuedIndex, 1);

    if (options.deleteRecord) {
      void deleteStoredUpload(documentId);
    }

    this.notify();
    this.pump();
  }

  private pump(): void {
    while (
      this.queue.length > 0 &&
      this.activeCount() < UPLOAD_MAX_ACTIVE_SESSIONS
    ) {
      const documentId = this.queue.shift();
      if (!documentId) break;

      const runtime = this.runtimes.get(documentId);
      if (!runtime || runtime.status === "active") continue;

      void this.activate(runtime);
    }
  }

  private activeCount(): number {
    let count = 0;
    for (const runtime of this.runtimes.values()) {
      if (runtime.status === "active" || runtime.status === "activating") {
        count += 1;
      }
    }
    return count;
  }

  private activeRuntimes(): SessionRuntime[] {
    return Array.from(this.runtimes.values()).filter(
      (runtime) => runtime.status === "active",
    );
  }

  private findUppyFile(
    clientFileId: string,
  ): { runtime: SessionRuntime; file: UppyFile<DocumentUploadMeta, Record<string, never>> } | null {
    for (const runtime of this.runtimes.values()) {
      const file = runtime.sessionUppy.uppy
        .getFiles()
        .find(
          (candidate) =>
            candidate.meta?.clientFileId === clientFileId ||
            candidate.id === clientFileId,
        );
      if (file) return { runtime, file };
    }
    return null;
  }

  private computeSnapshot(): SessionUploadsSnapshot {
    const byServerFileId: Record<string, FileProgressState> = {};
    const byClientFileId: Record<string, FileProgressState> = {};
    const activeDocumentIds: string[] = [];
    const progressByDocumentId: Record<string, number> = {};

    let uploadedBytes = 0;
    let totalBytes = 0;

    for (const runtime of this.runtimes.values()) {
      const documentId = runtime.params.documentId;
      if (runtime.status === "active") {
        activeDocumentIds.push(documentId);
      }

      let docUploaded = 0;
      let docTotal = 0;

      for (const file of runtime.sessionUppy.uppy.getFiles()) {
        const state = toProgressState(file);
        byClientFileId[state.clientFileId] = state;
        if (state.serverFileId) byServerFileId[state.serverFileId] = state;

        docUploaded += state.bytesUploaded;
        docTotal += state.bytesTotal;
        uploadedBytes += state.bytesUploaded;
        totalBytes += state.bytesTotal;
      }

      progressByDocumentId[documentId] =
        docTotal > 0
          ? Math.min(100, Math.round((docUploaded / docTotal) * 100))
          : 0;
    }

    const totalProgress =
      totalBytes > 0
        ? Math.min(100, Math.round((uploadedBytes / totalBytes) * 100))
        : 0;

    return {
      uploadStatesByServerFileId: byServerFileId,
      uploadStatesByClientFileId: byClientFileId,
      activeDocumentIds,
      progressByDocumentId,
      totalProgress,
    };
  }
}

function toUppyFileInput(
  runtime: SessionRuntime | null,
  descriptor: SessionFileDescriptor,
  params?: StartSessionParams,
): SessionUppyFileInput {
  const source = runtime?.params ?? params;
  if (!source) {
    throw new Error("Session context is required to add a file.");
  }

  return {
    clientFileId: descriptor.clientFileId,
    file: descriptor.file,
    serverFileId: descriptor.serverFileId,
    attemptNo: descriptor.attemptNo,
    bucketName: source.bucketName,
    storageKey: descriptor.storageKey,
    contentType:
      descriptor.file.type ||
      (descriptor.file.name.toLowerCase().endsWith(".pdf")
        ? "application/pdf"
        : "application/octet-stream"),
    uploadUrl: descriptor.uploadUrl,
  };
}

function toProgressState(
  uppyFile: UppyFile<DocumentUploadMeta, Record<string, never>>,
): FileProgressState {
  const clientFileId =
    (uppyFile.meta?.clientFileId as string) || uppyFile.id;
  const serverFileId = uppyFile.meta?.serverFileId as string | undefined;
  const progress = uppyFile.progress;
  const isComplete = Boolean(progress?.uploadComplete);
  const isStarted = Boolean(progress?.uploadStarted);
  const isPaused = Boolean(uppyFile.isPaused);
  const error = uppyFile.error ? String(uppyFile.error) : null;

  let status: UploadStatus = "idle";
  if (error) {
    status = "error";
  } else if (isComplete) {
    status = "success";
  } else if (isPaused) {
    status = "paused";
  } else if (isStarted) {
    status = "uploading";
  }

  return {
    clientFileId,
    serverFileId,
    status,
    percentage:
      typeof progress?.percentage === "number" ? progress.percentage : 0,
    bytesUploaded:
      typeof progress?.bytesUploaded === "number" ? progress.bytesUploaded : 0,
    bytesTotal:
      typeof progress?.bytesTotal === "number"
        ? progress.bytesTotal
        : (uppyFile.size ?? 0),
    error,
    isPaused,
    isComplete,
  };
}
