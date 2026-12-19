"use client";

import { createSHA256 } from "hash-wasm";

/**
 * Content identity — the ONLY check trusted for re-selected files.
 *
 * A filename/size match is never sufficient (an edited file can keep both),
 * so resumable uploads verify the whole-file SHA-256:
 *
 *   sha256(file bytes)  →  lowercase hex
 *
 * The hash is computed ONCE when the user selects a file. It is sent with the
 * create request (`files[].sha256`), persisted as metadata in IndexedDB, and
 * re-computed on a re-select to prove identity. File bytes are never persisted
 * by the browser.
 *
 * Hashing runs in a dedicated worker and reads the File in bounded slices:
 * `crypto.subtle.digest` is not incremental, so it would have to buffer the
 * entire file in memory. The main-thread fallback below uses the same
 * streaming hasher for environments without workers (SSR/tests/old browsers).
 */

const HASH_SLICE_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface ComputeFileSha256Options {
  /** Called with a 0..1 fraction as slices are hashed. */
  onProgress?: (fraction: number) => void;
}

interface WorkerHashRequest {
  id: number;
  file: File;
}

type WorkerHashResponse =
  | { id: number; type: "progress"; loaded: number; total: number }
  | { id: number; type: "done"; sha256: string }
  | { id: number; type: "error"; message: string };

interface PendingHash {
  resolve: (sha256: string) => void;
  reject: (error: Error) => void;
  onProgress?: (fraction: number) => void;
}

let hashWorker: Worker | null = null;
/** A worker that failed to construct/load will not be retried this session. */
let hashWorkerUnavailable = false;
let nextHashRequestId = 1;
const pendingHashes = new Map<number, PendingHash>();

function rejectPendingHashes(error: Error): void {
  for (const pending of pendingHashes.values()) {
    pending.reject(error);
  }
  pendingHashes.clear();
}

function disposeHashWorker(error: Error): void {
  hashWorker?.terminate();
  hashWorker = null;
  rejectPendingHashes(error);
}

function ensureHashWorker(): Worker | null {
  if (hashWorker) return hashWorker;
  if (hashWorkerUnavailable) return null;
  if (typeof window === "undefined" || typeof Worker === "undefined") {
    return null;
  }

  try {
    const worker = new Worker(
      new URL("./upload-hash.worker.ts", import.meta.url),
      { type: "module" },
    );

    worker.onmessage = (event: MessageEvent<WorkerHashResponse>) => {
      const response = event.data;
      const pending = pendingHashes.get(response.id);
      if (!pending) return;

      if (response.type === "progress") {
        const fraction =
          response.total > 0
            ? Math.min(1, response.loaded / response.total)
            : 0;
        pending.onProgress?.(fraction);
        return;
      }

      pendingHashes.delete(response.id);

      if (response.type === "done") {
        pending.onProgress?.(1);
        pending.resolve(response.sha256);
      } else {
        pending.reject(new Error(response.message));
      }
    };

    worker.onerror = () => {
      hashWorkerUnavailable = true;
      disposeHashWorker(new Error("The hashing worker failed to load."));
    };

    worker.onmessageerror = () => {
      hashWorkerUnavailable = true;
      disposeHashWorker(new Error("The hashing worker returned unreadable data."));
    };

    hashWorker = worker;
    return worker;
  } catch {
    hashWorkerUnavailable = true;
    return null;
  }
}

function hashViaWorker(
  worker: Worker,
  file: File,
  onProgress?: (fraction: number) => void,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const id = nextHashRequestId;
    nextHashRequestId += 1;

    pendingHashes.set(id, { resolve, reject, onProgress });

    try {
      const request: WorkerHashRequest = { id, file };
      worker.postMessage(request);
    } catch (error) {
      pendingHashes.delete(id);
      reject(
        error instanceof Error ? error : new Error("Could not start hashing."),
      );
    }
  });
}

/**
 * In-thread streaming fallback. Still slice-based, so it never buffers the
 * whole file; it only blocks the main thread (acceptable for SSR/tests or the
 * rare browser where the worker cannot start).
 */
async function hashInSlices(
  file: File,
  onProgress?: (fraction: number) => void,
): Promise<string> {
  const hasher = await createSHA256();
  hasher.init();

  const total = file.size;

  for (let offset = 0; offset < total; offset += HASH_SLICE_BYTES) {
    const end = Math.min(offset + HASH_SLICE_BYTES, total);
    const buffer = await file.slice(offset, end).arrayBuffer();
    hasher.update(new Uint8Array(buffer));
    onProgress?.(total > 0 ? end / total : 1);
  }

  return hasher.digest("hex");
}

/** Whole-file SHA-256 as lowercase hex. */
export async function computeFileSha256(
  file: File,
  options: ComputeFileSha256Options = {},
): Promise<string> {
  const worker = ensureHashWorker();

  if (worker) {
    try {
      return await hashViaWorker(worker, file, options.onProgress);
    } catch {
      // Worker crashed or could not read the blob — fall through to the
      // incremental main-thread implementation.
    }
  }

  return hashInSlices(file, options.onProgress);
}

/**
 * Strict re-select verification: the user-picked file must prove it is the
 * same content the session expects. Filename/size matches alone NEVER
 * continue a session.
 */
export async function isProbeVerified(
  file: File,
  expectedSha256: string | null | undefined,
): Promise<boolean> {
  if (!expectedSha256) return false;
  const actual = await computeFileSha256(file);
  return actual === expectedSha256;
}
