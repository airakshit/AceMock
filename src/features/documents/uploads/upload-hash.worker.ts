import { createSHA256 } from "hash-wasm";

/**
 * Incremental SHA-256 worker.
 *
 * `crypto.subtle.digest` cannot be fed incrementally, so it needs the whole
 * file in memory. This worker reads the file in bounded slices instead and
 * feeds each slice into a streaming hasher. The File itself is transferred to
 * the worker by reference (structured clone of the Blob handle), not copied
 * into the main thread heap.
 */

const DEFAULT_SLICE_BYTES = 2 * 1024 * 1024; // 2 MiB

interface HashRequest {
  id: number;
  file: File;
  sliceBytes?: number;
}

type HashResponse =
  | { id: number; type: "progress"; loaded: number; total: number }
  | { id: number; type: "done"; sha256: string }
  | { id: number; type: "error"; message: string };

interface WorkerScope {
  onmessage: ((event: MessageEvent<HashRequest>) => void) | null;
  postMessage: (message: HashResponse) => void;
}

const scope = globalThis as unknown as WorkerScope;

scope.onmessage = (event: MessageEvent<HashRequest>) => {
  const { id, file, sliceBytes } = event.data;
  void hashFile(id, file, sliceBytes ?? DEFAULT_SLICE_BYTES);
};

async function hashFile(
  id: number,
  file: File,
  sliceBytes: number,
): Promise<void> {
  try {
    const hasher = await createSHA256();
    hasher.init();

    const total = file.size;
    const safeSliceBytes = Math.max(1, Math.floor(sliceBytes));

    for (let offset = 0; offset < total; offset += safeSliceBytes) {
      const end = Math.min(offset + safeSliceBytes, total);
      // Slice + arrayBuffer keeps peak memory at one slice, not the file.
      const buffer = await file.slice(offset, end).arrayBuffer();
      hasher.update(new Uint8Array(buffer));
      scope.postMessage({ id, type: "progress", loaded: end, total });
    }

    scope.postMessage({ id, type: "done", sha256: hasher.digest("hex") });
  } catch (error) {
    scope.postMessage({
      id,
      type: "error",
      message:
        error instanceof Error ? error.message : "Could not hash the file.",
    });
  }
}
