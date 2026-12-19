"use client";

import type Uppy from "@uppy/core";
import type { UppyFile } from "@uppy/core";

import type { DocumentUploadMeta } from "./upload.types";
import {
  commitFile,
  completeSession,
  heartbeatSession,
  releaseSession,
  isUploadApiError,
} from "./upload-routes";
import { UPLOAD_HEARTBEAT_INTERVAL_MS } from "./upload-session-constants";

/**
 * Upload session coordinator (client side of the server-owned session).
 *
 * Uses the Web Locks API to prevent the same document's session from running
 * in two tabs at once; the server lease protects across browsers/devices.
 *
 * While the lock is held it:
 *  - heartbeats the server every 25s (lease epoch + progress snapshot),
 *  - flips each finished file to `uploaded` (commit),
 *  - commits the session once Uppy's batch ends with everything transferred,
 *  - releases the lease on stop/pagehide.
 *
 * The coordinator is deliberately NOT a React component: it outlives form
 * remounts and reports through callbacks.
 */

const TUS_LOCK_PREFIX = "upload-session:";

export interface UploadCoordinatorConfig {
  documentId: string;
  sessionId: string;
  /** Monotonic lease epoch granted by the server. */
  leaseEpoch: number;
  /** Lease owner for this tab load. */
  clientId: string;
  /** This session's Uppy instance. */
  uppy: Uppy<DocumentUploadMeta>;
  /**
   * Number of files the session is expected to transfer. Resume can hold the
   * session open while a file awaits re-selection; the batch must not commit
   * until every expected file has been added.
   */
  expectedFileCount?: number;
  /** Called when the lock is owned by another tab. */
  onLockUnavailable: () => void;
  /** Called once the session has been committed (or terminally lost). */
  onSessionFinished: (outcome: "completed" | "lost") => void;
  /** Non-fatal errors (single file failed to finalize etc.). */
  onError: (message: string) => void;
}

interface ProgressSnapshot {
  documentFileId: string;
  status: "uploading" | "uploaded";
  offsetBytes?: number;
}

export class UploadSessionCoordinator {
  private readonly uppy: Uppy<DocumentUploadMeta>;
  private readonly documentId: string;
  private readonly sessionId: string;
  private readonly leaseEpoch: number;
  private readonly clientId: string;
  private readonly expectedFileCount: number;

  private readonly onLockUnavailable: () => void;
  private readonly onSessionFinished: (outcome: "completed" | "lost") => void;
  private readonly onError: (message: string) => void;

  /** In-flight per-file commit requests (awaited before session commit). */
  private pendingCompletions = new Set<Promise<unknown>>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private detachFns: Array<() => void> = [];
  private isStopped = false;
  /** Resolves the Web Lock request callback by releasing the lock. */
  private releaseLock: (() => void) | null = null;
  /**
   * Set even before the lock callback runs: if `stop()` wins the race
   * against the lock callback (e.g. the provider unmounted between the
   * lock request being scheduled and executing), the lifecycle must
   * never begin and the lock must be released immediately.
   */
  private stopRequested = false;
  /** True only once the lock callback actually began the lifecycle. */
  private lifecycleStarted = false;
  /** Idempotency guard: stop() may be reached from several paths. */
  private hasStopped = false;
  private pagehideFlush: () => void = () => {};

  constructor(config: UploadCoordinatorConfig) {
    this.uppy = config.uppy;
    this.documentId = config.documentId;
    this.sessionId = config.sessionId;
    this.leaseEpoch = config.leaseEpoch;
    this.clientId = config.clientId;
    this.expectedFileCount = config.expectedFileCount ?? 0;
    this.onLockUnavailable = config.onLockUnavailable;
    this.onSessionFinished = config.onSessionFinished;
    this.onError = config.onError;
  }

  /**
   * Acquires `upload-session:{documentId}` (if available) and runs the
   * whole coordinator lifecycle INSIDE the lock callback, so the lock is
   * held until the session turns terminal (completed / lost) or `stop()`
   * is called.
   *
   * Resolves `true` as soon as the lifecycle has begun — NOT when the
   * lock is released. The caller must be able to start the TUS batch right
   * away while the coordinator keeps running in the background under the
   * lock.
   */
  async start(): Promise<boolean> {
    const locks = navigator.locks;
    this.stopRequested = false;

    if (!locks) {
      console.warn(
        "[upload-coordinator] Web Locks API unavailable — running without cross-tab guard.",
      );
      this.beginLifecycle();
      return true;
    }

    return await new Promise<boolean>((resolveStart) => {
      void locks.request(
        `${TUS_LOCK_PREFIX}${this.documentId}`,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) {
            // Another tab owns this document's session.
            resolveStart(false);
            this.onLockUnavailable();
            return;
          }

          if (this.stopRequested) {
            // stop() won the race during the async gap before the
            // callback executed — bail out without starting the
            // lifecycle; returning releases the lock immediately.
            resolveStart(false);
            return;
          }

          this.beginLifecycle();
          resolveStart(true);

          // Held until the session turns terminal or stop() resolves it.
          await new Promise<void>((resolveLock) => {
            this.releaseLock = resolveLock;
          });

          this.endLifecycle();
        },
      );
    });
  }

  /**
   * Leaves the lifecycle (releases the Web Lock and the server lease). Used
   * when the session is lost remotely, or when the whole provider unmounts —
   * the attempt goes quiet and stays resumable.
   */
  stop(): void {
    this.stopRequested = true;
    if (this.hasStopped) return;
    this.hasStopped = true;
    this.isStopped = true;
    this.releaseLock?.();
    this.releaseLock = null;
    this.endLifecycle();
    // Only the lease holder may release it; a tab that never acquired the
    // lock must not touch the session.
    if (this.lifecycleStarted) {
      this.lifecycleStarted = false;
      void this.releaseLease();
    }
  }

  private beginLifecycle() {
    this.isStopped = false;
    this.lifecycleStarted = true;

    // Establish the heartbeat immediately; the interval only refreshes it.
    void this.tick();
    this.heartbeatTimer = setInterval(
      () => void this.tick(),
      UPLOAD_HEARTBEAT_INTERVAL_MS,
    );

    // Per-file completion from Uppy's authoritative success event.
    const onUploadSuccess = (
      file?: UppyFile<DocumentUploadMeta, Record<string, never>>,
    ) => {
      if (!file) return;
      void this.handleFileTransferred(file);
    };
    this.uppy.on("upload-success", onUploadSuccess);

    // Batch finished → commit the session once all per-file flips land.
    const onComplete = () => {
      void this.handleBatchComplete();
    };
    this.uppy.on("complete", onComplete);

    this.detachFns = [
      () => this.uppy.off("upload-success", onUploadSuccess),
      () => this.uppy.off("complete", onComplete),
    ];

    // Flush one heartbeat + release when the tab is hidden/closed — the
    // server gets the very latest offsets and can free the lease.
    this.pagehideFlush = () => {
      void this.tick({ flushOnly: true });
      void this.releaseLease({ keepalive: true });
    };
    window.addEventListener("pagehide", this.pagehideFlush);
  }

  private endLifecycle() {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    for (const detach of this.detachFns) detach();
    this.detachFns = [];

    window.removeEventListener("pagehide", this.pagehideFlush);
  }

  private sessionFiles() {
    return this.uppy.getFiles().filter((file) => file.meta?.serverFileId);
  }

  /**
   * One heartbeat tick: progress snapshot. `flushOnly` sends the progress but
   * ignores terminal-error handling (the tab is going away anyway).
   */
  private async tick(options: { flushOnly?: boolean } = {}) {
    if (this.isStopped) return;

    const files = this.sessionFiles();

    const progress: ProgressSnapshot[] = files.map((file) => ({
      documentFileId: file.meta.serverFileId as string,
      status: file.progress?.uploadComplete
        ? ("uploaded" as const)
        : ("uploading" as const),
      offsetBytes:
        typeof file.progress?.bytesUploaded === "number"
          ? Math.max(0, Math.floor(file.progress.bytesUploaded))
          : undefined,
    }));

    try {
      const result = await heartbeatSession(this.sessionId, {
        leaseEpoch: this.leaseEpoch,
        clientId: this.clientId,
        files: progress,
      });

      if (!result.accepted && !options.flushOnly) {
        this.failLost(
          "The upload session was closed on the server. You can resume it from the document list.",
        );
      }
    } catch (error) {
      if (options.flushOnly) return;

      if (isUploadApiError(error)) {
        if (error.code === "SESSION_ENDED" || error.code === "LEASE_LOST") {
          this.failLost(
            "Another session took over this upload. Progress will resume from the document list.",
          );
          return;
        }
        if (error.code === "UNAUTHENTICATED") {
          this.failLost("Your session expired. Sign in again to resume.");
          return;
        }
        if (error.code === "NOT_FOUND") {
          this.failLost(
            "The upload session was not found on the server. Resume it from the document list.",
          );
          return;
        }
      }

      // Transient network failure is NOT fatal — the next tick reconciles.
      console.warn("[upload-coordinator] heartbeat failed (transient).");
    }
  }

  private failLost(message: string) {
    if (this.isStopped) return;
    this.stop();
    this.onError(message);
    this.onSessionFinished("lost");
  }

  private async releaseLease(options?: { keepalive?: boolean }) {
    try {
      await releaseSession(
        this.sessionId,
        { leaseEpoch: this.leaseEpoch, clientId: this.clientId },
        options,
      );
    } catch {
      // Best-effort: the server lease expires on its own.
    }
  }

  /**
   * Server tells the DB this file's bytes are in (uploaded). Awaited before
   * committing the session — no lost flips on browser close.
   */
  private async handleFileTransferred(
    file: UppyFile<DocumentUploadMeta, Record<string, never>>,
  ) {
    const serverFileId = file.meta?.serverFileId;
    if (!serverFileId) return;

    const completion = (async () => {
      try {
        await this.commitWithRetry(serverFileId);
      } catch (error) {
        console.error("[upload-coordinator] commit file failed:", error);
        this.onError(
          "Could not confirm a completed file with the server — resume from the document list if the upload stalls.",
        );
      }
    })();

    this.pendingCompletions.add(completion);
    try {
      await completion;
    } finally {
      this.pendingCompletions.delete(completion);
    }
  }

  /**
   * `OBJECT_EXISTS` means the bytes are already in storage — the commit call
   * itself was the only thing missing, so it is safe to repeat exactly once.
   */
  private async commitWithRetry(serverFileId: string): Promise<void> {
    try {
      await commitFile(serverFileId, { sessionId: this.sessionId });
    } catch (error) {
      if (isUploadApiError(error) && error.code === "OBJECT_EXISTS") {
        await commitFile(serverFileId, { sessionId: this.sessionId });
        return;
      }
      throw error;
    }
  }

  /**
   * Uppy batch ended. When nothing failed → await outstanding per-file
   * commits → commit the session. With failures → leave the session active;
   * the files stay resumable exactly where they are.
   */
  private async handleBatchComplete() {
    if (this.isStopped) return;

    const sessionFiles = this.sessionFiles();

    /**
     * Resume can be waiting on re-selected files that are not in Uppy yet.
     * Committing now would close the session before those bytes transfer.
     */
    if (sessionFiles.length < this.expectedFileCount) return;

    const allSettled = sessionFiles.every(
      (file) => file.progress?.uploadComplete || file.error,
    );

    if (!allSettled) return;

    const failed = sessionFiles.filter((file) => file.error);
    if (failed.length > 0) {
      return; // resumable interruption — commit later on resume
    }

    try {
      await Promise.all(Array.from(this.pendingCompletions));

      const result = await completeSession(this.sessionId, {
        files: sessionFiles
          .map((file) => file.meta?.serverFileId)
          .filter((id): id is string => Boolean(id))
          .map((documentFileId) => ({ documentFileId })),
      });

      if (result.unreconciledFiles.length > 0) {
        this.onError(
          `${result.unreconciledFiles.length} file(s) could not be verified in storage — re-upload them after re-selecting.`,
        );
        return;
      }

      // stop() first so the lease/lock are released before listeners tear
      // down this coordinator's Uppy instance.
      this.stop();
      this.onSessionFinished("completed");
    } catch (error) {
      console.error("[upload-coordinator] session commit failed:", error);

      if (isUploadApiError(error)) {
        if (error.code === "SESSION_ENDED") {
          this.failLost("This upload was already finalized elsewhere.");
          return;
        }
        if (error.code === "LEASE_LOST") {
          this.failLost("Another session took over this upload.");
          return;
        }
      }

      this.onError(
        "Finalizing the upload session failed — you can resume from the document list.",
      );
    }
  }
}
