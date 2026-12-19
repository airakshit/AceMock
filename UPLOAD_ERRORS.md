# Upload Error Handling Documentation

This document describes every error raised by upload-related route handlers and server actions, how the frontend handles each error, and the error format/data that reaches the frontend.

---

## 1. Error Code Taxonomy

### Common Error Codes (Shared)

Defined in `src/features/shared/actions/error-codes.ts`:

| Code | HTTP Status | Meaning |
|------|-------------|---------|
| `UNAUTHENTICATED` | 401 | No valid session — user must sign in |
| `UNAUTHORIZED` | 401 | Not authorized |
| `FORBIDDEN` | 403 | Access forbidden |
| `BAD_REQUEST` | 400 | Malformed request |
| `CONFLICT` | 409 | Resource conflict |
| `INTERNAL_ERROR` | 500 | Server-side failure |
| `NOT_FOUND` | 404 | Resource does not exist (or not owned) |
| `VALIDATION` | 422 | Payload failed validation |
| `RATE_LIMITED` | 429 | Too many requests |

### Document-Upload Specific Error Codes

Defined in `src/features/documents/error-codes.ts`:

| Code | HTTP Status | Meaning |
|------|-------------|---------|
| `LEASE_HELD` | 409 | Another tab/device holds the upload lease — offer retry after delay |
| `LEASE_LOST` | 409 | This client's lease epoch is stale — pause Uppy and stop heartbeats |
| `SESSION_ENDED` | 409 | Session is terminal or past recovery window — refresh the card |
| `OBJECT_EXISTS` | 409 | Object already exists in storage — call commit |
| `TRANSIENT` | 503 | Transient infrastructure failure — retry with exponential backoff |

---

## 2. Error Format That Reaches the Frontend

### Server Action Envelope (`ServerActionResult`)

Defined in `src/features/shared/actions/types.ts`:

```ts
export type ServerActionResult<T = void> =
  | {
      success: true;
      data: T;
      message?: string;
    }
  | {
      success: false;
      error: {
        code: string;
        message: string;
      };
    };
```

### Route Handler JSON Response

Defined in `src/features/shared/actions/route-helpers.ts` (`routeErrorResponse`):

```json
{
  "success": false,
  "error": {
    "code": "LEASE_LOST",
    "message": "Your lease for this session has been lost."
  }
}
```

The HTTP status code is derived from the error code via `httpStatusForErrorCode()` (e.g., 409 for `LEASE_LOST`, 503 for `TRANSIENT`).

### Client-Side Error Wrapper (`UploadApiError`)

Defined in `src/features/documents/uploads/upload-routes.ts`:

```ts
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
```

All route handler calls go through `requestJson()` which throws `UploadApiError` when:
- The HTTP response is not OK (`!response.ok`)
- The JSON payload has `success: false`
- Network failure occurs (falls back to `TRANSIENT` / 503)

If the server returns a JSON body with `success: false`, the `code` and `message` from `payload.error` are used. Otherwise, a fallback code is derived from the HTTP status:

| HTTP Status | Fallback Code |
|-------------|---------------|
| 401 | `UNAUTHENTICATED` |
| 404 | `NOT_FOUND` |
| 422 | `VALIDATION` |
| 429 | `RATE_LIMITED` |
| >= 500 | `TRANSIENT` |
| Other | `TRANSIENT` |

---

## 3. Route Handlers and Their Errors

### POST `/api/uploads/sessions/[sessionId]/heartbeat`

File: `src/app/api/uploads/sessions/[sessionId]/heartbeat.ts`

**Errors thrown:**

| Code | Status | Condition | Frontend Handling |
|------|--------|-----------|-------------------|
| `UNAUTHENTICATED` | 401 | No valid auth session in Route Handler | Coordinator: `failLost("Your session expired. Sign in again to resume.")` |
| `NOT_FOUND` | 404 | Session not found by `sessionId` | Coordinator: `failLost("The upload session was not found on the server. Resume it from the document list.")` |
| `NOT_FOUND` | 404 | Document not owned by user ("Access denied.") | Coordinator: same as above |
| `SESSION_ENDED` | 409 | Session status is not `active` | Coordinator: `failLost("Another session took over this upload...")` |
| `LEASE_LOST` | 409 | Lease owner/epoch mismatch | Coordinator: `failLost("This client no longer holds the lease...")` |

**Frontend:** The coordinator's `tick()` method catches `UploadApiError` from `heartbeatSession()`. For `SESSION_ENDED`, `LEASE_LOST`, `UNAUTHENTICATED`, or `NOT_FOUND`, it calls `failLost()` which stops the coordinator, releases the Web Lock and server lease, calls `onError(message)` (toast), and calls `onSessionFinished("lost")`. For any other error (transient), it logs a warning and the next tick retries.

---

### POST `/api/uploads/files/[fileId]/upload-ref`

File: `src/app/api/uploads/files/[fileId]/upload-ref.ts`

**Errors thrown:**

| Code | Status | Condition | Frontend Handling |
|------|--------|-----------|-------------------|
| `UNAUTHENTICATED` | 401 | No valid auth session | Logged as warning via `onError` callback |
| `NOT_FOUND` | 404 | Session not found or access denied | Logged as warning via `onError` callback |
| `SESSION_ENDED` | 409 | Session not `active` | Logged as warning via `onError` callback |
| `LEASE_LOST` | 409 | Lease owner/epoch mismatch | Logged as warning via `onError` callback |
| `VALIDATION` | 422 | Invalid payload (sessionId, uploadRef, leaseEpoch, clientId) | Logged as warning via `onError` callback |
| `TRANSIENT` | 503 | Internal server error | Logged as warning via `onError` callback |

**Frontend:** Called from `create-uppy.ts` via `ensureRefSaved()` in `onBeforeRequest` (before PATCH requests) and `onUploadUrlAvailable`. Errors are caught and logged with `console.warn("[uppy:tus] upload-ref save failed:", error)`. The error is NOT fatal — Uppy continues to retry. The error is passed to `context.onError()` which shows a toast via `SessionUploadManager`.

---

### POST `/api/uploads/files/[fileId]/token`

File: `src/app/api/uploads/files/[fileId]/token.ts`

**Errors thrown:**

| Code | Status | Condition | Frontend Handling |
|------|--------|-----------|-------------------|
| `UNAUTHENTICATED` | 401 | No valid auth session | Token cache invalidates; next request mints fresh token |
| `NOT_FOUND` | 404 | Session not found or access denied | Token cache invalidates; `UploadTokenCache.getToken()` re-throws |
| `SESSION_ENDED` | 409 | Session not `active` | Token cache invalidates |
| `LEASE_LOST` | 409 | Lease owner/epoch mismatch | Token cache invalidates |
| `TRANSIENT` | 503 | Failed to mint upload token | Token cache re-throws; Uppy retries via `retryDelays` |
| `OBJECT_EXISTS` | 409 | Object already exists in storage | Client should call `commitFile()` instead of continuing transfer |

**Frontend:** Called via `UploadTokenCache.getToken()` (in `upload-token-cache.ts`). On error, the token cache entry is cleared/invalidated. The error propagates to `onBeforeRequest` in `create-uppy.ts`, which sets the `x-signature` header. If token minting fails, Uppy's retry mechanism kicks in (`retryDelays: [0, 3000, 5000, 10000, 20000]`).

---

### POST `/api/uploads/files/[fileId]/commit`

File: `src/app/api/uploads/files/[fileId]/commit.ts`

**Errors thrown:**

| Code | Status | Condition | Frontend Handling |
|------|--------|-----------|-------------------|
| `UNAUTHENTICATED` | 401 | No valid auth session | Coordinator `handleFileTransferred()` logs error via `onError()` |
| `NOT_FOUND` | 404 | Session not found or access denied | Coordinator logs error via `onError()` |
| `SESSION_ENDED` | 409 | Session not `active` | Coordinator logs error via `onError()` |
| `LEASE_LOST` | 409 | Lease owner/epoch mismatch | Coordinator logs error via `onError()` |
| `TRANSIENT` | 503 | Storage verification failure | Coordinator logs error via `onError()` |
| `OBJECT_EXISTS` | 409 | Object already in storage | Coordinator `commitWithRetry()` retries commit once; if still fails, throws |

**Frontend:** Called from `upload-coordinator.ts` `handleFileTransferred()` → `commitWithRetry()`. If `OBJECT_EXISTS`, commit is retried once. Other errors are caught and logged via `this.onError()` (toast: "Could not confirm a completed file with the server — resume from the document list if the upload stalls.").

---

### POST `/api/uploads/sessions/[sessionId]/complete`

File: `src/app/api/uploads/sessions/[sessionId]/complete.ts`

**Errors thrown:**

| Code | Status | Condition | Frontend Handling |
|------|--------|-----------|-------------------|
| `UNAUTHENTICATED` | 401 | No valid auth session | Coordinator `handleBatchComplete()` logs via `onError()` |
| `NOT_FOUND` | 404 | Session not found or access denied | Coordinator logs via `onError()` |
| `SESSION_ENDED` | 409 | Session not `active` | Coordinator: `failLost("This upload was already finalized elsewhere.")` |
| `LEASE_LOST` | 409 | Lease lost | Coordinator: `failLost("Another session took over this upload.")` |
| `TRANSIENT` | 503 | Internal server error | Coordinator logs via `onError()` |

**Frontend:** Called from `upload-coordinator.ts` `handleBatchComplete()`. For `SESSION_ENDED` or `LEASE_LOST`, `failLost()` is called. Other errors result in `onError("Finalizing the upload session failed — you can resume from the document list.")`.

---

### POST `/api/uploads/sessions/[sessionId]/release`

File: `src/app/api/uploads/sessions/[sessionId]/release.ts`

**Errors thrown:**

| Code | Status | Condition | Frontend Handling |
|------|--------|-----------|-------------------|
| `UNAUTHENTICATED` | 401 | No valid auth session | Best-effort — caught and ignored (lease expires on its own) |
| `NOT_FOUND` | 404 | Session not found or access denied | Best-effort — caught and ignored |
| `LEASE_LOST` | 409 | Lease not held by this client | Best-effort — caught and ignored (conditional update returns no row) |

**Frontend:** Called from `upload-coordinator.ts` `releaseLease()`. Errors are silently caught (`// Best-effort: the server lease expires on its own.`).

---

### GET `/api/documents/[documentId]/upload-status`

File: `src/app/api/documents/[documentId]/upload-status.ts`

**Errors thrown:**

| Code | Status | Condition | Frontend Handling |
|------|--------|-----------|-------------------|
| `UNAUTHENTICATED` | 401 | No valid auth session | Polling error — displayed via toast |
| `NOT_FOUND` | 404 | Document not found | Polling error — displayed via toast |

**Frontend:** Used for document card polling. Errors surface through the standard Server Action error envelope.

---

## 4. Server Actions and Their Errors

### `createDocumentAction`

File: `src/features/documents/actions/create-document.ts`

**Errors thrown:**

| Code | Status | Condition |
|------|--------|-----------|
| `UNAUTHENTICATED` | 401 | No valid session |
| `QUOTA_EXCEEDED` | 409 | User's unfinished bytes + new total > 5 GB |
| `VALIDATION` | 422 | Invalid payload (title, files, clientId, sha256, etc.) |
| `TRANSIENT` | 503 | Failed to create session or mint tokens |

**Frontend:** `DocumentForm.onSubmit()` catches `result.success === false` and shows `toast.error(result.error.message)`.

---

### `resumeDocumentUploadAction`

File: `src/features/documents/actions/resume-document-upload.ts`

**Errors thrown:**

| Code | Status | Condition |
|------|--------|-----------|
| `UNAUTHENTICATED` | 401 | No valid session |
| `NOT_FOUND` | 404 | Document not found |
| `LEASE_HELD` | 409 | Another client holds the session |
| `SESSION_ENDED` | 409 | Session ended / recovery window elapsed |

**Frontend:** `startResume()` in `document-uploader-provider.tsx` shows `toast.error(result.error.message)` if `!result.success`. If `canResume === false`, shows reason-specific toast (session-expired, no-session, etc.).

---

## 5. Frontend Error Handling Flow

### Uppy Layer (`create-uppy.ts`)

- **401/403 on TUS response:** `onAfterResponse` invalidates the token cache for that `serverFileId`, forcing a fresh token on the next request.
- **Upload errors:** `uppy.on("upload-error")` → `context.onError()` → toast via `SessionUploadManager`.
- **Uppy global errors:** `uppy.on("error")` → `context.onError()` → toast.

### Coordinator Layer (`upload-coordinator.ts`)

| Error Code | Action |
|------------|--------|
| `SESSION_ENDED` | `failLost()` — stop coordinator, release lock+lease, toast, mark session lost |
| `LEASE_LOST` | `failLost()` — same as above |
| `UNAUTHENTICATED` | `failLost()` — same as above, message: "Sign in again to resume." |
| `NOT_FOUND` | `failLost()` — same as above, message: session not found |
| `OBJECT_EXISTS` (commit) | Retry commit once; if still fails, throw → `onError()` |
| Other (transient) | Log warning, next tick retries |

### Uploader Provider Layer (`document-uploader-provider.tsx`)

- `onError` toast messages are shown via `sonner`.
- `onLockUnavailable` → toast: "This upload is already running in another browser tab."
- `onCompleted` → delete stored upload, dispatch `documents:refresh` event.

### Document Card Layer (`DocumentCard.tsx`)

- `isResumePending` computed from heartbeat staleness (`UPLOAD_HEARTBEAT_STALE_MS`).
- "Resume Upload" button calls `startResume()` → `resumeDocumentUploadAction()`.
- Errors from resume action: `toast.error("Failed to start the upload resume")`.

---

## 6. Summary Table: Code → Status → Frontend Behavior

| Code | Status | Source | Frontend Behavior |
|------|--------|--------|-------------------|
| `UNAUTHENTICATED` | 401 | All route handlers, Server Actions | Coordinator: stop + "Sign in again" toast. Client: token cache invalidates. |
| `NOT_FOUND` | 404 | All route handlers | Coordinator: stop + "session not found" toast. Client: shows resume option. |
| `VALIDATION` | 422 | Server Actions, upload-ref route | Server Action: `result.error.message` toast. Route: logged warning. |
| `QUOTA_EXCEEDED` | 409 | `createDocumentAction` | `toast.error("Upload would exceed your storage quota.")` |
| `LEASE_HELD` | 409 | `resumeDocumentUploadAction` | `toast.error("Another client holds this upload session.")` |
| `LEASE_LOST` | 409 | heartbeat, upload-ref, token, commit, complete | Coordinator: stop + "Another session took over" toast. |
| `SESSION_ENDED` | 409 | heartbeat, token, commit, complete | Coordinator: stop + session ended toast. Client: shows resume option. |
| `OBJECT_EXISTS` | 409 | token, commit | Token route: client calls commit. Commit route: retry once, then error. |
| `TRANSIENT` | 503 | All route handlers | Coordinator: log warning, retry next tick. Client: Uppy retryDelays. |
| `RATE_LIMITED` | 429 | All route handlers | Fallback: treated as transient, retry. |
| `INTERNAL_ERROR` | 500 | Unknown server errors | `handleActionError` / `routeErrorResponse` → toast "Internal Server Error". |
