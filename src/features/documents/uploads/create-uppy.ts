"use client";

import Uppy, { type UppyFile } from "@uppy/core";
import Tus from "@uppy/tus";
import type { HttpRequest, HttpResponse } from "tus-js-client";
import { env } from "@/config/env/client";
import { UPPY_UPLOAD_CONFIG } from "./upload.config";
import type { DocumentUploadMeta } from "./upload.types";
import type { UploadTokenCache } from "./upload-token-cache";

/**
 * One Uppy instance per upload session.
 *
 * A session is the server-owned unit of intent; Uppy is only the local
 * executor for its bytes. Giving every session its own instance keeps file
 * limits, fingerprinting and plugin state from bleeding across documents,
 * and lets a completed session be destroyed without touching another one.
 */

export interface SessionUppyContext {
  documentId: string;
  sessionId: string;
  /** Lease epoch granted by the server for this session. */
  leaseEpoch: number;
  /** Lease owner (per tab load). */
  clientId: string;
  tokenCache: UploadTokenCache;
  /** Persists the TUS resource URL for a file (route handler). */
  saveUploadRef: (fileId: string, uploadUrl: string) => Promise<void>;
  onError?: (error: unknown) => void;
}

export interface SessionUppyFileInput {
  clientFileId: string;
  file: File;
  /** document_files.id — server identity. */
  serverFileId: string;
  attemptNo: number;
  bucketName: string;
  /** Server storage key — NEVER a filename. */
  storageKey: string;
  contentType: string;
  /** Existing TUS resource to continue (resume only). */
  uploadUrl?: string | null;
}

export interface SessionUppy {
  uppy: Uppy<DocumentUploadMeta>;
  /** Adds one file and applies its TUS options in a single state update. */
  addFile: (input: SessionUppyFileInput) => string;
}

/**
 * Extra options `@uppy/tus` merges from `file.tus` into the tus.Upload
 * constructor. The shipped `UppyFile` type does not model them, so the one
 * assignment below is narrowed explicitly instead of scattering casts.
 */
interface TusFileOptions {
  uploadUrl?: string | null;
  onUploadUrlAvailable?: () => void;
  [key: string]: unknown;
}

type FileStateWithTus = Partial<
  UppyFile<DocumentUploadMeta, Record<string, never>>
> & { tus?: TusFileOptions };

function getTusOptions(
  uppy: Uppy<DocumentUploadMeta>,
  uppyFileId: string,
): TusFileOptions | undefined {
  return (uppy.getFile(uppyFileId) as FileStateWithTus | undefined)?.tus;
}

/**
 * Decodes the TUS `Upload-Metadata` header value.
 * Value format: comma-separated `key base64Value` pairs.
 */
function parseTusMetadata(headerValue?: string | null): Record<string, string> {
  if (!headerValue) return {};
  const result: Record<string, string> = {};
  for (const pair of headerValue.split(",")) {
    const [key, b64Value] = pair.trim().split(" ");
    if (key && b64Value) {
      try {
        result[key] = atob(b64Value);
      } catch {
        // Ignore malformed base64
      }
    }
  }
  return result;
}

/**
 * Finds the Uppy file a TUS request belongs to. `serverFileId` is preferred
 * when present; otherwise the storage key (`objectName`) — the only field
 * guaranteed to be in the wire metadata — identifies it.
 */
export function findFileByRequest(
  req: HttpRequest,
  uppy: Uppy<DocumentUploadMeta>,
):
  | UppyFile<DocumentUploadMeta, Record<string, never>>
  | undefined {
  const metadata = parseTusMetadata(req.getHeader("Upload-Metadata"));
  const files = uppy.getFiles();

  if (metadata.serverFileId) {
    const file = files.find(
      (f) => f.meta.serverFileId === metadata.serverFileId,
    );
    if (file) return file;
  }

  if (metadata.objectName) {
    const file = files.find(
      (f) => f.meta.objectName?.trim() === metadata.objectName.trim(),
    );
    if (file) return file;
  }

  return undefined;
}

function resolveAgainst(base: string, location: string): string {
  try {
    return new URL(location, base).toString();
  } catch {
    return location;
  }
}

export function createSessionUppy(
  context: SessionUppyContext,
): SessionUppy {
  /**
   * Upload URL captured from the POST 201 `Location` header. tus invokes
   * `onUploadUrlAvailable` immediately after `onAfterResponse`, so the map is
   * already populated when the per-file callback runs.
   */
  const latestUploadUrlByUppyId = new Map<string, string>();

  /**
   * Resource references already persisted for this session. PATCH requests
   * await the shared save promise, so no byte leaves the browser before the
   * server knows where the TUS resource lives.
   */
  const savedUrlByServerFileId = new Map<string, string>();
  const pendingRefSaves = new Map<string, Promise<void>>();

  function ensureRefSaved(
    serverFileId: string,
    uploadUrl: string,
  ): Promise<void> {
    if (savedUrlByServerFileId.get(serverFileId) === uploadUrl) {
      return Promise.resolve();
    }

    const pendingKey = `${serverFileId}:${uploadUrl}`;
    const existing = pendingRefSaves.get(pendingKey);
    if (existing) return existing;

    const promise = context
      .saveUploadRef(serverFileId, uploadUrl)
      .then(() => {
        savedUrlByServerFileId.set(serverFileId, uploadUrl);
      })
      .finally(() => {
        pendingRefSaves.delete(pendingKey);
      });

    pendingRefSaves.set(pendingKey, promise);
    return promise;
  }

  const uppy = new Uppy<DocumentUploadMeta>({
    autoProceed: false,

    restrictions: {
      maxNumberOfFiles: 20,
      maxFileSize: UPPY_UPLOAD_CONFIG.MAX_FILE_SIZE_MB * 1024 * 1024,
    },

    /**
     * Resume can add a re-selected file after the first batch already
     * finished; Uppy blocks `addFile` once `allowNewUpload` flips false, so
     * keep multiple batches allowed. The coordinator still commits the
     * session only when every file of the session is accounted for.
     */
    allowMultipleUploadBatches: true,
  });

  uppy.use(Tus, {
    endpoint: UPPY_UPLOAD_CONFIG.TUS_ENDPOINT,
    limit: UPPY_UPLOAD_CONFIG.MAX_UPLOADS_PER_SESSION,
    retryDelays: UPPY_UPLOAD_CONFIG.RETRY_DELAYS,
    chunkSize: UPPY_UPLOAD_CONFIG.CHUNK_SIZE_MB * 1024 * 1024,

    /**
     * The session's resume identity is the server file row + sha256. tus's
     * local fingerprint store is deliberately not used: it leaks file bytes
     * identifiers into the browser between unrelated attempts.
     */
    storeFingerprintForResuming: false,
    removeFingerprintOnSuccess: true,
    uploadDataDuringCreation: false,

    /** Only these fields become TUS metadata (server wire contract). */
    allowedMetaFields: UPPY_UPLOAD_CONFIG.ALLOWED_METADATA_FIELDS,

    /**
     * Static headers only. `x-signature` is set per request in
     * `onBeforeRequest` from the token cache so a refreshed token is used
     * and the header is never sent twice.
     */
    headers: () => ({
      apikey: env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
      // Signed-token uploads must allow overwrite-from-scratch: the recovery
      // table reuses the same storage key for reupload.
      "x-upsert": "true",
    }),

    onAfterResponse: async (req: HttpRequest, res: HttpResponse) => {
      // A rejected token is dead: force a refresh on the next attempt.
      if (res.getStatus() === 401 || res.getStatus() === 403) {
        const file = findFileByRequest(req, uppy);
        const serverFileId = file?.meta.serverFileId;
        if (serverFileId) context.tokenCache.invalidate(serverFileId);
        return;
      }

      if (req.getMethod() !== "POST" || res.getStatus() !== 201) return;

      const location = res.getHeader("Location");
      if (!location) return;

      const file = findFileByRequest(req, uppy);
      if (!file) return;

      latestUploadUrlByUppyId.set(
        file.id,
        resolveAgainst(req.getURL(), location),
      );
    },

    onBeforeRequest: async (req: HttpRequest, file) => {
      const serverFileId = file?.meta.serverFileId as string | undefined;
      if (!serverFileId) return;

      // Fresh token on every request; the cache returns the same value while
      // it is comfortably valid and shares one refresh across parallel files.
      const token = await context.tokenCache.getToken(serverFileId);
      // Always overwrite: after a 401/403 the cache was invalidated and this
      // request must carry the newly minted token, not a stale value.
      req.setHeader("x-signature", token);

      // Bytes may only move after the server knows the TUS resource URL.
      if (req.getMethod() === "PATCH") {
        const uploadUrl =
          latestUploadUrlByUppyId.get(file.id) ??
          getTusOptions(uppy, file.id)?.uploadUrl ??
          req.getURL();

        if (uploadUrl) {
          await ensureRefSaved(serverFileId, uploadUrl);
        }
      }
    },
  });

  uppy.on("error", (error) => {
    console.error("[uppy:error] Global error:", error);
    context.onError?.(error);
  });

  uppy.on("upload-error", (_file, error) => {
    console.error("[uppy:upload-error]", error);
    context.onError?.(error);
  });

  uppy.on("complete", () => {
    latestUploadUrlByUppyId.clear();
  });

  function addFile(input: SessionUppyFileInput): string {
    const uppyFileId = uppy.addFile({
      id: input.clientFileId,
      name: input.file.name,
      type: input.contentType,
      data: input.file,
      meta: {
        clientFileId: input.clientFileId,
        serverFileId: input.serverFileId,
        attemptNo: input.attemptNo,
        sessionId: context.sessionId,
        documentId: context.documentId,
        bucketName: input.bucketName,
        objectName: input.storageKey,
        contentType: input.contentType,
        cacheControl: "3600",
        relativePath: input.file.name,
      },
    });

    const onUploadUrlAvailable = () => {
      const uploadUrl = latestUploadUrlByUppyId.get(uppyFileId);
      if (!uploadUrl) return;

      // Fire-and-forget: the PATCH barrier in onBeforeRequest awaits the same
      // promise (or retries it) before any byte is sent.
      void ensureRefSaved(input.serverFileId, uploadUrl).catch((error) =>
        console.warn("[uppy:tus] upload-ref save failed:", error),
      );
    };

    const tus: TusFileOptions = {
      onUploadUrlAvailable,
      ...(input.uploadUrl ? { uploadUrl: input.uploadUrl } : {}),
    };

    uppy.setFileState(uppyFileId, { tus } as FileStateWithTus);

    return uppyFileId;
  }

  return { uppy, addFile };
}
