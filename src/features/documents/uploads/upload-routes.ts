"use client";

/**
 * Typed client for the upload Route Handlers.
 *
 * Route Handlers (not Server Actions) are used for everything that runs while
 * bytes are moving: Next.js dispatches Server Actions one at a time per
 * client, which would serialize heartbeats against upload-ref/commit calls.
 *
 * Errors carry the shared machine-readable `code` so callers react to the
 * taxonomy (LEASE_LOST, SESSION_ENDED, OBJECT_EXISTS, …) and never match on
 * message text.
 */

import type { ServerActionResult } from "@/features/shared/actions/types";
import type {
  HeartbeatSessionRoutePayload,
  ReleaseSessionRoutePayload,
  CompleteSessionRoutePayload,
  SaveUploadReferenceRoutePayload,
  MintUploadTokenRoutePayload,
  CommitFileRoutePayload,
  UploadStatusRouteQuery,
} from "../dto/route-payloads";
import type {
  HeartbeatSessionRouteResponse,
  ReleaseSessionRouteResponse,
  CompleteSessionRouteResponse,
  SaveUploadReferenceRouteResponse,
  MintUploadTokenRouteResponse,
  CommitFileRouteResponse,
  DocumentUploadStatusRouteResponse,
} from "../dto/route-results";

export class UploadApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "UploadApiError";
  }
}

export function isUploadApiError(error: unknown): error is UploadApiError {
  return error instanceof UploadApiError;
}

async function requestJson<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      credentials: "same-origin",
      cache: "no-store",
      ...init,
      headers: {
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });
  } catch {
    // Network failure while bytes may be moving: the caller retries.
    throw new UploadApiError(
      "TRANSIENT",
      "Network request failed. Please retry.",
      503,
    );
  }

  const payload = (await response.json().catch(() => null)) as
    | ServerActionResult<T>
    | null;

  if (!response.ok || !payload || payload.success !== true) {
    const code =
      payload && payload.success === false
        ? payload.error.code
        : fallbackCodeForStatus(response.status);
    const message =
      payload && payload.success === false
        ? payload.error.message
        : `Upload request failed (HTTP ${response.status}).`;

    throw new UploadApiError(code, message, response.status);
  }

  return payload.data;
}

function fallbackCodeForStatus(status: number): string {
  if (status === 401) return "UNAUTHENTICATED";
  if (status === 404) return "NOT_FOUND";
  if (status === 422) return "VALIDATION";
  if (status === 429) return "RATE_LIMITED";
  if (status >= 500) return "TRANSIENT";
  return "TRANSIENT";
}

function postJson<T>(
  path: string,
  body: unknown,
  options?: { keepalive?: boolean },
): Promise<T> {
  return requestJson<T>(path, {
    method: "POST",
    body: JSON.stringify(body),
    keepalive: options?.keepalive,
  });
}

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

export function heartbeatSession(
  sessionId: string,
  payload: HeartbeatSessionRoutePayload,
): Promise<HeartbeatSessionRouteResponse> {
  return postJson(
    `/api/uploads/sessions/${encodeURIComponent(sessionId)}/heartbeat`,
    payload,
  );
}

export function releaseSession(
  sessionId: string,
  payload: ReleaseSessionRoutePayload,
  options?: { keepalive?: boolean },
): Promise<ReleaseSessionRouteResponse> {
  return postJson(
    `/api/uploads/sessions/${encodeURIComponent(sessionId)}/release`,
    payload,
    options,
  );
}

export function completeSession(
  sessionId: string,
  payload: CompleteSessionRoutePayload,
): Promise<CompleteSessionRouteResponse> {
  return postJson(
    `/api/uploads/sessions/${encodeURIComponent(sessionId)}/complete`,
    payload,
  );
}

// ---------------------------------------------------------------------------
// Per-file operations
// ---------------------------------------------------------------------------

export function saveUploadReference(
  fileId: string,
  payload: SaveUploadReferenceRoutePayload,
): Promise<SaveUploadReferenceRouteResponse> {
  return postJson(
    `/api/uploads/files/${encodeURIComponent(fileId)}/upload-ref`,
    payload,
  );
}

export function mintUploadToken(
  fileId: string,
  payload: MintUploadTokenRoutePayload,
): Promise<MintUploadTokenRouteResponse> {
  return postJson(
    `/api/uploads/files/${encodeURIComponent(fileId)}/token`,
    payload,
  );
}

export function commitFile(
  fileId: string,
  payload: CommitFileRoutePayload,
): Promise<CommitFileRouteResponse> {
  return postJson(
    `/api/uploads/files/${encodeURIComponent(fileId)}/commit`,
    payload,
  );
}

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------

export function getDocumentUploadStatus(
  documentId: string,
  query: UploadStatusRouteQuery = {},
): Promise<DocumentUploadStatusRouteResponse> {
  const params = new URLSearchParams();
  if (query.sessionId) params.set("sessionId", query.sessionId);

  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  return requestJson(
    `/api/documents/${encodeURIComponent(documentId)}/upload-status${suffix}`,
  );
}
