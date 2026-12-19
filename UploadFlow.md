# UploadFlow.md: multi-file resumable uploads (v3)

Stack: Next.js App Router, Supabase Storage (signed TUS uploads), Uppy `@uppy/tus`, Postgres with Drizzle.

This is a design specification. The code is illustrative and has not been run against your project. Items to confirm are listed in [section 13](#13-verify-before-relying-on-this).

## Contents

1. [Principles](#1-principles)
2. [Endpoint map](#2-endpoint-map)
3. [Data model](#3-data-model)
4. [Shared server rules](#4-shared-server-rules)
5. [The core helper: commitFile](#5-the-core-helper-commitfile)
6. [Client setup](#6-client-setup)
7. [Create flow](#7-create-flow)
8. [While uploading](#8-while-uploading)
9. [Resume and retry](#9-resume-and-retry)
10. [Cancel, delete, download](#10-cancel-delete-download)
11. [Background jobs](#11-background-jobs)
12. [Failure scenarios](#12-failure-scenarios)
13. [Verify before relying on this](#13-verify-before-relying-on-this)

---

## 1. Principles

1. **The file is the unit of success.** A file is `uploaded` as soon as the server verifies the bytes in storage, whatever happens to its siblings.
2. **The server decides, the browser executes.** The browser never decides whether it may resume, where to write, or whether an upload succeeded.
3. **Storage is the truth about bytes. Postgres is the truth about intent.** Before failing or finalizing an unfinished file, ask storage whether it landed.
4. **Lease state changes are conditional updates** (`UPDATE ... WHERE lease_owner = ... AND lease_epoch = ...`). Zero rows updated means someone else moved the lease first: report the current state (`LEASE_LOST` or `SESSION_ENDED`).
5. **Transfer and lifecycle requests are safe to repeat.** Each heartbeat, token, upload-ref, commit, completion and resume call is safe to retry. Document creation is always a fresh create; the form locks submission while the create request is in flight.
6. **A completed object is deleted only by an explicit user delete or stale-upload cleanup.** Storage objects are never deleted by SQL.

### Changes from the earlier design doc

Writing out every step exposed these. Follow this file where they differ.

| Change | Why |
| --- | --- |
| Create takes the lease (epoch 1) | Otherwise another client can claim a brand-new upload |
| `commitFile` accepts any unfinished file and verifies against storage | The upload can finish even if saving its URL failed |
| `commitFile` returns the real status after its update | Never report success when storage does not have the object |
| One Uppy instance per upload session | `pauseAll()` on a 409 would otherwise pause other documents |
| The epoch is required for heartbeat, upload-ref, token and release | Commit and completion verify against storage instead |
| `uploaded` is the terminal file upload status | There is no file `completed` status; session completion is separate |
| Resume plans use `resume`, `reupload` and `verify-commit` | `verify-commit` means bytes already landed; the client does not transfer them |

---

## 2. Endpoint map

**Use Server Actions for one-off user clicks. Use Route Handlers for anything that runs while bytes are moving.** Next.js [dispatches Server Actions one at a time per client](https://nextjs.org/docs/app/guides/server-actions), so a slow commit would delay heartbeats.

### Server Actions

| Action | Triggered by |
| --- | --- |
| `createDocumentAction` | Form submit |
| `resumeDocumentUploadAction` | "Resume Upload" button |
| `deleteDocumentAction` | Delete document |
| `deleteDocumentFileAction` | Remove one file after upload is no longer active |
| `updateDocumentAction` | Edit title/description |
| `processDocumentAction` | Start document processing |
| `getDocumentFileAccessUrlAction` | Open/download file |
| `getUserDocumentAction`, `searchUserDocumentsAction`, `getDocumentsSummaryAction` | List/detail reads |

### Route Handlers

| Route | Triggered by |
| --- | --- |
| `POST /api/uploads/sessions/[sessionId]/heartbeat` | Every 25 s |
| `POST /api/uploads/sessions/[sessionId]/release` | `pagehide` |
| `POST /api/uploads/sessions/[sessionId]/complete` | Uppy batch finished |
| `POST /api/uploads/files/[fileId]/upload-ref` | TUS upload URL created |
| `POST /api/uploads/files/[fileId]/token` | Token close to expiry |
| `POST /api/uploads/files/[fileId]/commit` | One file finished |
| `GET /api/documents/[documentId]/upload-status` | Card polling (other tabs and devices) |

---

## 3. Data model

```sql
-- upload_sessions
id                  uuid PRIMARY KEY
user_id             uuid NOT NULL REFERENCES "user"(id) ON DELETE CASCADE
document_id         uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE
status              upload_session_status_enum NOT NULL DEFAULT 'active'
                    -- active | completed | abandoned | cancelled
lease_owner         uuid
lease_epoch         integer NOT NULL DEFAULT 0
lease_expires_at    timestamptz
last_heartbeat_at   timestamptz NOT NULL DEFAULT now()
recovery_expires_at timestamptz NOT NULL
progress            jsonb DEFAULT '{}'::jsonb
created_at          timestamptz NOT NULL DEFAULT now()
ended_at            timestamptz
end_reason          text

CREATE UNIQUE INDEX uq_active_upload_session_per_document
  ON upload_sessions (document_id) WHERE status = 'active';
CREATE INDEX idx_upload_sessions_recovery_expires_at_active
  ON upload_sessions (recovery_expires_at) WHERE status = 'active';

-- document_files
id                   uuid PRIMARY KEY
document_id          uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE
session_id           uuid REFERENCES upload_sessions(id) ON DELETE SET NULL
filename             text NOT NULL
file_size            bigint NOT NULL
mime_type            text NOT NULL
storage_key          text NOT NULL UNIQUE
content_sha256       text,   -- whole-file SHA-256 identity
upload_status        file_upload_status_enum NOT NULL DEFAULT 'pending'
                     -- pending | uploading | uploaded | failed | cancelled | expired
failure_code         text
processing_status    file_processing_status_enum NOT NULL DEFAULT 'pending'
                     -- pending | running | completed | failed
upload_ref           text
upload_ref_created_at timestamptz
upload_complete_at   timestamptz
deleted_at           timestamptz
created_at           timestamptz NOT NULL DEFAULT now()

CREATE INDEX idx_document_files_session_id ON document_files (session_id);
```

### File status

| Status | Meaning |
| --- | --- |
| `pending` | Row exists, no TUS URL saved |
| `uploading` | TUS URL saved |
| `uploaded` | Object verified in storage. Transfer terminal state |
| `failed` | Attempt failed. Resume plans a fresh upload |
| `cancelled` | Transfer cancelled. Resume plans a fresh upload |
| `expired` | Transfer expired. Resume plans a fresh upload |

There is no file `completed` upload status. Document processing has its own `processing_status` column (`pending`, `running`, `completed`, `failed`).

**Unfinished** below means `pending`, `uploading` or `failed`.

### Session status

`active`, then one of `completed`, `cancelled` or `abandoned` (all final). "Live", "interrupted" and "expired" are computed from timestamps and never stored.

### Storage key

Built by the server from the stored file row; client-supplied paths are never trusted. The filename is stored in Postgres and normalized server-side before it appears in `storage_key`.

- `storage_key` — canonical storage object key (folder + normalized filename): `user/{userId}/documents/{documentId}/files/{fileId}/{filename}`. This is the path passed to Supabase signed upload, TUS `objectName`, object-exists, and access-URL calls. Documents are not public objects; `storage_key` is the single storage location source.

`storage_key` is what the storage provider sees during uploads and verification; a TUS upload URL must resolve under `{bucket}/{storage_key}`, so a folder-only upload reference can never write bytes beside the expected object.

---

## 4. Shared server rules

Every action and route does these, in order:

1. **Authenticate.** No session: `UNAUTHENTICATED` (`401` on routes).
2. **Check origin (routes only).** Server Actions have a built-in Origin check; your own routes need one. Require `Origin` to equal your app origin and `Content-Type: application/json`.
3. **Validate the body** with zod. Reject unknown fields.
4. **Authorize by query**, for example `WHERE id = $fileId AND user_id = $userId` (or session-scoped file lookup). Return `NOT_FOUND` for someone else's row, so ids cannot be probed.
5. **Rate limit** per user (create and token especially).
6. **Use database time** (`now()`), never a client timestamp.

Never log tokens or full upload URLs. The Supabase secret key stays on the server.

### Result shape

```ts
type Result<T> =
  | { ok: true; data: T }
  | { ok: false; code: ErrorCode; message: string; retryAfterSeconds?: number }
```

| Code | HTTP | Client reaction |
| --- | --- | --- |
| `UNAUTHENTICATED` | 401 | Pause, ask to sign in |
| `NOT_FOUND` | 404 | Drop local state |
| `VALIDATION` | 422 | Show the message |
| `QUOTA_EXCEEDED` | 409 | Show the message |
| `LEASE_HELD` | 409 | Show "uploading elsewhere", offer retry after the delay |
| `LEASE_LOST` | 409 | Pause/stop this session, release the Web Lock |
| `SESSION_ENDED` | 409 | Stop, refresh the card |
| `OBJECT_EXISTS` | 409 | Call commit |
| `RATE_LIMITED` | 429 | Back off |
| `TRANSIENT` | 503 | Retry with backoff |

Non-upload document actions (such as `deleteDocumentFileAction` refusal cases) use separate legacy codes (`FORBIDDEN`, `FAILED`); those are not part of the upload taxonomy.

### Lease check

Used by heartbeat, upload-ref, token and release:

```sql
SELECT 1 FROM upload_sessions
WHERE id = :session_id AND user_id = :user_id
  AND status = 'active'
  AND lease_owner = :client_id AND lease_epoch = :epoch
  AND recovery_expires_at > now();
```

It deliberately does not require `lease_expires_at > now()`. If a laptop slept and **nobody else claimed**, the epoch still matches and the same tab carries on. If someone else claimed, the epoch moved and the old tab is rejected.

---

## 5. The core helper: commitFile

Used by the commit route and mirrored by session completion and resume verification.

1. Load the session by id and owner (`user_id`). Missing: `NOT_FOUND`; not `active`: `SESSION_ENDED`.
2. Load the file by id and `session_id`. Missing: `NOT_FOUND`.
3. Ask storage whether the object exists at `storageKey`.
   - Not found: leave the row untouched and return its current `uploadStatus`.
   - Storage error: surface `TRANSIENT`; **never treat an error as "not found"**.
4. When the object exists, update the file:

```sql
UPDATE document_files
SET upload_status = 'uploaded',
    failure_code = NULL,
    upload_complete_at = now()
WHERE id = :file_id AND document_id = :document_id
RETURNING upload_status;
```

5. Return the real `uploadStatus` after the update. `OBJECT_EXISTS` from the token route means "stop minting, call commit": the bytes are already in storage.

The full hash is supplied by the client at create time (`content_sha256`) and re-verified on re-selection by the client before resuming; this implementation does not run a separate server-side full-file hash/malware scan during commit.

---

## 6. Client setup

### Identifiers

| Id | Created | Lives in | Purpose |
| --- | --- | --- | --- |
| `clientId` | Once per tab load | Memory only | Lease owner. A shared or persisted value would let two tabs pass as one |
| `clientFileId` | When a file is picked | Memory | Match response rows to picked files and Uppy files |

### Local persistence (IndexedDB)

```ts
type StoredUpload = {
  userId: string
  documentId: string
  sessionId: string
  title?: string
  description?: string | null
  createdAt?: number
  updatedAt: number
  files: {
    fileId: string          // document_files.id (server identity)
    name: string
    size: number
    type: string
    lastModified: number
    sha256: string          // whole-file SHA-256 (lowercase hex)
    handle?: FileSystemFileHandle // where the browser supports it
  }[]
}
```

No file bytes, no tokens, no upload URLs. Clear it on sign-out and ignore records whose `userId` is not the current user. Treat IndexedDB as optional: if it fails, the user re-selects files. `sweepStoredUploads` removes records for documents the server no longer lists.

### Uppy: one instance per session

```ts
function createSessionUppy(ctx: SessionContext) {
  const uppy = new Uppy({
    autoProceed: false,
    allowMultipleUploadBatches: true,
    restrictions: { maxNumberOfFiles: 20, maxFileSize: 50 * 1024 * 1024 },
  })
  uppy.use(Tus, {
    endpoint: TUS_ENDPOINT, // Supabase resumable endpoint
    chunkSize: 6 * 1024 * 1024,          // Supabase requires 6 MB
    limit: 3,
    retryDelays: [0, 3000, 5000, 10000, 20000],
    uploadDataDuringCreation: false,     // get the URL before sending bytes
    storeFingerprintForResuming: false,
    removeFingerprintOnSuccess: true,
    allowedMetaFields: ['bucketName', 'objectName', 'contentType', 'cacheControl'],
    headers: () => ({
      apikey: SUPABASE_PUBLISHABLE_KEY,
      'x-upsert': 'true',
    }),
    async onAfterResponse(req, res) {
      if (res.getStatus() === 401 || res.getStatus() === 403) {
        // Invalidate the cached token; the next onBeforeRequest refreshes it.
      }
      if (req.getMethod() === 'POST' && res.getStatus() === 201) {
        // Capture Location as the TUS upload URL for this file.
      }
    },
    async onBeforeRequest(req, file) {
      // Fresh token from the cache; set x-signature here only.
      req.setHeader('x-signature', await ctx.tokens.getFresh(file.meta.serverFileId))
      // Before the first PATCH, require the server to know the upload URL.
      if (req.getMethod() === 'PATCH') await ctx.ensureRefSaved(file)
    },
  })
  return uppy
}
```

With several documents uploading, total concurrency is 3 per document. `SessionUploadManager` caps the tab at 3 active sessions; extra sessions wait in a queue and still upload up to 3 files each.

Adding a file:

```ts
const uppyId = uppy.addFile({
  id: clientFileId,
  name: file.name,
  type: contentType,
  data: file,
  meta: {
    clientFileId,
    serverFileId: server.fileId,
    sessionId: ctx.sessionId,
    documentId: ctx.documentId,
    bucketName: BUCKET,
    objectName: server.storageKey, // server object path: storage_key (folder + normalized filename)
    contentType: server.mimeType,
    cacheControl: '3600',
    relativePath: file.name,
  },
})

uppy.setFileState(uppyId, {
  tus: {
    onUploadUrlAvailable: () => ctx.saveUploadRef(uppyId),
    ...(plan.uploadRef ? { uploadUrl: plan.uploadRef } : {}),
  },
})
```

Set both `tus` options in one object. A second `setFileState` with a new `tus` object would replace the first. A PATCH waits for `saveUploadRef` so bytes never move before the server knows the TUS resource URL.

### Token cache

```ts
type Token = { token: string; expiresAt: number } // Date.now() + expiresInSeconds * 1000
```

`getFresh(fileId)` returns the cached token if more than 10 minutes remain. Otherwise it calls the token route. Share one in-flight promise per file. The server sends `expiresInSeconds`, so a wrong device clock does not matter.

### Web Lock

Hold `upload-session:{documentId}` with `ifAvailable: true` for the whole run. It gives an instant answer between tabs. The server lease is what protects across browsers and devices.

---

## 7. Create flow

### 7.1 Client, before the call

1. User picks or drops files. Capture File System Access handles where available.
2. Check count, size, type and empty files for fast feedback (`MAX_PDFS = 2`, `MAX_IMAGES = 10`, 50 MB per file). The server repeats every check.
3. Hash each **whole file** with SHA-256 in a Web Worker (or streaming main-thread fallback), reading in 2 MiB slices (for example with `hash-wasm`). Show "Preparing". `crypto.subtle.digest` is not incremental, so it would load the whole file into memory.
4. Lock the form submit while the create action is in flight. A successful create closes/resets the form, and a failed submit lets the user try again.

### 7.2 Data sent

```ts
createDocumentAction({
  clientId: 'uuid',
  title: 'Q4 contracts',
  description: '...',
  files: [
    { clientFileId: 'uuid', name: 'contract.pdf', size: 1048576,
      mimeType: 'application/pdf', sha256: '64 hex chars' },
  ],
})
```

File bytes never go through the action. The browser sends them straight to storage.

### 7.3 Server: `createDocumentAction`

1. Run the shared rules.
2. Validate:
   - `title`: trimmed, 1 to 200 characters. `description`: 2000 characters or less.
   - `clientId`: UUID.
   - `files`: non-empty, unique `clientFileId` UUIDs.
   - `name`: Unicode-normalized (NFC), control characters removed, non-empty, at most 255 characters.
   - `size`: integer, above 0, at most 50 MB.
   - `mimeType`: PDF (`application/pdf`) or image (`image/*`); enforce `MAX_PDFS = 2` and `MAX_IMAGES = 10`.
   - `sha256`: 64 lowercase hex characters.
3. Open a transaction:
   1. Count unfinished bytes across the user's active sessions (`pending`, `uploading`, `failed`) and compare `unfinished + new total` against the 5 GB user quota. Over quota: `QUOTA_EXCEEDED`.
   2. Generate document, session and file ids (UUIDv7).
   3. Insert the document.
   4. Insert the session: `active`, `lease_owner = clientId`, `lease_epoch = 1`, `recovery_expires_at = now() + 24h`; `lease_expires_at` starts null and is extended by heartbeats/resume.
   5. Insert each file: `pending`, `session_id`, `storage_key`, `content_sha256`, `file_size`.
   6. Commit.
4. **After** commit, mint a signed upload token per file (`createSignedUploadUrl(storageKey, { upsert: true })`), a few at a time. If minting misses a file, return `TRANSIENT`.
5. Revalidate the list and return.

```ts
type CreateResult = {
  documentId: string
  title: string
  description: string | null
  processingStatus: DocumentProcessingStatus
  createdAt: Date
  session: {
    sessionId: string
    status: UploadSessionStatus
    lastHeartbeatAt: Date
    recoveryExpiresAt: Date
    progress: Record<string, unknown>
    leaseEpoch: number
  }
  files: {
    clientFileId: string
    fileId: string
    filename: string
    size: number
    mimeType: string
    storageKey: string
    contentSha256: string | null
    uploadStatus: FileUploadStatus
    failureCode: string | null
    token: string | null
    signedUrl: string | null
    expiresInSeconds: number
  }[]
}
```

Each accepted create is a new document. A repeated click is prevented by the form's in-flight lock.

### 7.4 Client, after the response

1. Close/reset the form and dispatch `documents:refresh` so the new document card appears.
2. Call `beginUploadSession`, which:
   - persists the IndexedDB metadata record (never bytes),
   - acquires the Web Lock through `SessionUploadManager` and starts the coordinator (heartbeat, ref-sync, per-file commit, session completion),
   - builds one Uppy instance for the session, seeds the token cache from the returned credentials,
   - adds each file and calls `uppy.upload()`.
3. The upload now belongs to the page-level uploader provider above the form, so closing the dialog changes nothing.

---

## 8. While uploading

### 8.1 Sequence per file

```text
Uppy                       Your server                Supabase Storage
 |-- POST resumable endpoint ------------------------------>|
 |<------------------------------ 201 + Location -----------|
 |-- upload-ref ------------>|                              |
 |-- PATCH 6 MB chunks ------------------------------------>|
 |   (token near expiry) --->| token                        |
 |-- upload-success -------->| commit: object exists? ----->|
 |<------ uploaded ----------|                              |
```

### 8.2 `POST /files/[fileId]/upload-ref`

Body: `{ sessionId, clientId, leaseEpoch, uploadRef }`

Client: fired by `onUploadUrlAvailable` / captured `Location` header. PATCH requests wait for this save to finish (or retry it) before sending bytes. Do not block the upload on it forever; retry with backoff.

Server:

1. Shared rules. Load session by id + user. Missing: `NOT_FOUND`; not `active`: `SESSION_ENDED`; owner or epoch mismatch: `LEASE_LOST` (`409`).
2. Load the file by id + `sessionId`. Missing: `NOT_FOUND`.
3. **Validate the URL.** Exact storage/TUS origin (for Supabase the `*.storage.supabase.co` host, not the API host), pathname under `/storage/v1/upload/resumable/`, no credentials/query/fragment, and a base64url-decoded upload id equal to `{bucket}/{storageKey}` or starting with `{bucket}/{storageKey}/`.
4. Update the file: `upload_ref`, `upload_ref_created_at = now()`, `upload_status = 'uploading'` (allowing replacement of an earlier URL).
5. Touch the session heartbeat (`last_heartbeat_at = now()`).
6. Return `{ fileId, sessionId, uploadStatus }`.

```ts
export function isExpectedUploadRef(
  raw: string,
  opts: { origin: string; bucket: string; storageKey: string },
) {
  let url: URL
  try { url = new URL(raw) } catch { return false }

  const { origin, bucket, storageKey } = opts
  const prefix = '/storage/v1/upload/resumable/'
  if (!bucket || !storageKey) return false
  if (url.origin !== origin || url.username || url.password) return false
  if (url.search || url.hash) return false
  if (!url.pathname.startsWith(prefix)) return false

  const id = url.pathname.slice(prefix.length)
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(id)) return false
  const decoded = Buffer.from(id, 'base64url').toString('utf8')
  const expected = `${bucket}/${storageKey}`
  return decoded === expected || decoded.startsWith(`${expected}/`)
}
```

### 8.3 `POST /files/[fileId]/token`

Body: `{ sessionId, leaseEpoch, clientId }`

1. Shared rules and rate limit. Load session by id + user; missing: `NOT_FOUND`; not `active`: `SESSION_ENDED`; owner or epoch mismatch: `LEASE_LOST`.
2. Load file by id + `sessionId`; missing: `NOT_FOUND`.
3. Mint a fresh signed upload token with `upsert: true`. If none: `TRANSIENT`.
4. If storage reports the object exists at `storageKey`, return `OBJECT_EXISTS` (`409`). The client calls commit. A storage HEAD failure is transient here and does not block minting.
5. Return `{ fileId, uploadRef, token, expiresInSeconds }`. Do not store the token.

Signed tokens for resumable uploads [last 2 hours](https://supabase.com/docs/guides/storage/uploads/faq); the client refreshes when less than 10 minutes remain.

### 8.4 `POST /sessions/[sessionId]/heartbeat`

Every 25 s (immediate tick when the coordinator starts):

```ts
{
  clientId: 'uuid',
  leaseEpoch: number,
  files: [{ documentFileId: 'uuid', status: 'uploading' | 'uploaded', offsetBytes?: number }]
}
```

1. Shared rules. Load session by id + user. Missing: `NOT_FOUND`.
2. Not `active`: `SESSION_ENDED`. Owner or epoch mismatch: `LEASE_LOST`.
3. If `recovery_expires_at` has elapsed: mark the session `abandoned` with reason `recovery-window-elapsed` and return `SESSION_ENDED`.
4. Persist progress and refresh the lease in one conditional update:

```sql
UPDATE upload_sessions
SET last_heartbeat_at = now(),
    lease_expires_at = now() + interval '120 seconds',
    progress = :progress
WHERE id = :session_id AND user_id = :user_id AND status = 'active'
  AND lease_owner = :client_id AND lease_epoch = :epoch
RETURNING lease_epoch, last_heartbeat_at, recovery_expires_at;
```

5. No row: `LEASE_LOST` (`409`).
6. Return `{ sessionId, leaseEpoch, lastHeartbeatAt, recoveryExpiresAt, accepted: true }`.

Progress is for display only and never proves completion. Each offset is optional and recorded as given.

Client (`UploadSessionCoordinator`):

- Start an immediate heartbeat tick and repeat every 25 s with `setInterval`.
- On `SESSION_ENDED` or `LEASE_LOST`: stop the coordinator, release the Web Lock, tear down this tab's Uppy instance and show a "resume from the document list" message.
- On `UNAUTHENTICATED`: stop and ask the user to sign in again.
- On a network error: ignore and try again next tick.
- On `pagehide`: send a `keepalive` heartbeat flush and release the lease.

### 8.5 `POST /files/[fileId]/commit`

Body: `{ sessionId }`. No lease needed, because the server checks storage itself.

1. Shared rules.
2. Load session by id + user. Missing: `NOT_FOUND`; not `active`: `SESSION_ENDED`.
3. Load file by id + `sessionId`. Missing: `NOT_FOUND`.
4. Ask storage whether the object exists at `storageKey`. If not: return the current `{ fileId, uploadStatus }` unchanged.
5. If it exists: set `upload_status = 'uploaded'`, clear `failure_code`, stamp `upload_complete_at`, and return `{ fileId, uploadStatus }` with the real status.

Client, on `upload-success`: call commit. `OBJECT_EXISTS` means the bytes are already there — repeat commit once. If commit still fails, report the error; the session stays active and resumable. Network failures during the TUS transfer use Uppy's `retryDelays`.

### 8.6 Errors during transfer

| Event | What the client does |
| --- | --- |
| Offline | `pauseAll()`; `resumeAll()` when online |
| 5xx, timeout | Uppy retries using `retryDelays` `[0, 3000, 5000, 10000, 20000]` |
| Retries used up (`upload-error`) | Keep the file in the session; `retryFile` calls `uppy.retryUpload(id)` |
| 401, 403 or a signature error | Drop the cached token for that file; `onBeforeRequest` mints a fresh one |
| `OBJECT_EXISTS` | Call commit (the object may already exist) |
| `LEASE_LOST`, `SESSION_ENDED` | Stop the coordinator, release the lock, tell the user to resume |

A network error never marks a file `failed`. Only the server changes file status, after checking.

### 8.7 `POST /sessions/[sessionId]/complete`

Client: on Uppy `complete`, the coordinator waits until every expected session file has settled and no file has an error, awaits all in-flight per-file commit calls, then calls this route with the server file ids as a hint.

Server (no lease required; storage is the authority):

1. Shared rules. Load session by id + user. Missing: `NOT_FOUND`.
2. A session already `completed` returns `{ sessionId, status: 'completed', unreconciledFiles: [] }`. Any other non-`active` status: `SESSION_ENDED`.
3. Load every non-deleted file in the session. For each file whose status is not `cancelled` or `expired`:
   - Probe storage with `objectExists(file.storageKey)`.
   - Probe error: leave the row untouched and add it to `unreconciledFiles`.
   - Object exists and status is not `uploaded`: set `uploaded`, clear `failureCode`. If the update misses, add the file to `unreconciledFiles`.
   - Object missing and status was `uploaded`: demote to `failed` with `failureCode: "storage_object_missing"` and add it to `unreconciledFiles`.
   - Object missing and status was not `uploaded`: add it to `unreconciledFiles` unchanged.
4. If `unreconciledFiles` is non-empty, return the current session status and the list. The session stays `active`.
5. Reload files. In order:
   - Every file is `uploaded` → session `completed`, `end_reason = 'all-files-completed'`.
   - Every file is `cancelled` or `expired` → session `cancelled`, `end_reason = 'all-files-cancelled'`.
   - At least one file is `uploaded` (mixed with cancelled/expired) → session `completed`, `end_reason = 'files-finalized'`.
   - Otherwise return the session status with the remaining files as `unreconciledFiles`.
6. Return `{ sessionId, status, unreconciledFiles }`.

Client, when `completed`:

- Stop the coordinator (releases the Web Lock and server lease), delete the IndexedDB record, destroy this session's Uppy instance, and dispatch `documents:refresh`.
- When `unreconciledFiles` is non-empty: surface the error; the session stays active and resumable.
- On `SESSION_ENDED` or `LEASE_LOST`: treat as lost and stop.

### 8.8 Leaving the page: `POST /sessions/[sessionId]/release`

```ts
addEventListener('pagehide', () => {
  // Flush one heartbeat with keepalive, then release the lease conditionally.
  heartbeatSession(sessionId, { clientId, leaseEpoch, files: progress }, { keepalive: true })
  releaseSession(sessionId, { clientId, leaseEpoch }, { keepalive: true })
})
```

Body: `{ clientId, leaseEpoch }`

Server: load the session by id and user (missing: `NOT_FOUND`), then conditionally clear the lease:

```sql
UPDATE upload_sessions
SET lease_owner = NULL,
    lease_expires_at = NULL,
    last_heartbeat_at = now()
WHERE id = :session_id AND user_id = :user_id
  AND lease_owner = :client_id AND lease_epoch = :epoch
RETURNING id;
```

Return `{ sessionId, released: Boolean(row) }`. A stale tab cannot clear a lease that was legitimately re-acquired elsewhere; it gets `released: false`. If the request never arrives (crash, power loss), the lease lapses after 120 s.

Do this on `pagehide`, not `visibilitychange`: a hidden tab is still uploading.

---

## 9. Resume and retry

### 9.1 Client

1. User clicks **Resume Upload**. Resume never starts by itself.
2. Call `resumeDocumentUploadAction({ documentId, clientId })`.
3. If the response has `canResume: false`, show the matching reason (`session-expired`, `no-session`, `session-ended`) and stop.
4. Load the IndexedDB record for this user and map persisted files by `serverFileId`.
5. Split the server plan:
   - `verify-commit` → `skippedServerFileIds` (bytes already in storage; client transfers nothing).
   - `resume` / `reupload` → `restorePlans`.
6. For all restorable persisted handles, run `ensureFSHandlesReadAccess` (concurrent `queryPermission`, then one concurrent `requestPermission` burst while the click's user activation is alive). Refused handles fall back to re-selection.
7. For each plan in `restorePlans`, compute `expectedSha256 = plan.contentSha256 ?? persistedFile?.sha256 ?? null`. Missing identity fails closed (re-select). Then try restoring from the persisted handle only if permission was granted, size matches `plan.fileSize`, and whole-file `isProbeVerified(file, expectedSha256)` passes. Give each view a fresh `clientFileId`; restored files go to the restorable list, everything else to `filesNeedingReselect`.
8. If `restorePlans.length === 0` (all files are `verify-commit`), call `completeSession(result.sessionId, { files: ... })`, delete the stored record, toast success and refresh the list.
9. Save a refreshed StoredUpload record built from all plan views (server ids, names, sizes, types, SHA-256 and handles) so a browser close mid-resume keeps current truth.
10. Publish `resumeTarget` (restorable files, files needing re-selection, skipped ids) and enqueue the restorable files into a new session runtime using the server-returned lease epoch. If none need re-selection, clear the pending resume context.
11. Re-selection fallback (`attachReselectedFile`):
    - Verify the picked file with `isProbeVerified(file, view.sha256)`; mismatch rejects that file.
    - Use a fresh `clientFileId` so Uppy never reuses a completed object's id, while keeping the server file identity.
    - If a runtime already exists, `addFiles` adds the descriptor and refreshes the stored record; when the last re-selection lands, call `uploadSession`.
    - If no runtime exists yet and this was the last re-selection, enqueue the full file list.
    - For `reupload`, no `uploadUrl` is passed; for `resume`, the stored `uploadRef` is passed so Uppy continues at the probed offset.

### 9.2 Server: `resumeDocumentUploadAction`

1. Shared rules. Validate `clientId` as UUID.
2. Load the document by id + user. Missing: `NOT_FOUND`.
3. Find the latest session for the document + user. None:

```ts
{ document, sessionId: '', leaseEpoch: 0, canResume: false, reason: 'no-session', files: [] }
```

4. Latest session not `active`:
   `{ document, sessionId, leaseEpoch, canResume: false, reason: 'session-ended', files: [] }`.
5. If `recovery_expires_at <= now()`: lazily mark it `abandoned` (`recovery-window-elapsed`) and return `reason: 'session-expired'`.
6. **Claim the lease before anything else:**

```sql
UPDATE upload_sessions
SET lease_owner = :client_id,
    lease_epoch = lease_epoch + 1,
    lease_expires_at = now() + interval '120 seconds',
    last_heartbeat_at = now()
WHERE id = :session_id AND user_id = :user_id AND status = 'active'
  AND lease_epoch = :previous_epoch
  AND (lease_owner IS NULL OR lease_owner = :client_id
       OR lease_expires_at IS NULL OR lease_expires_at <= now())
RETURNING lease_epoch;
```

   No row: `LEASE_HELD` (`409`).

7. Load the session files and mint fresh tokens for files whose status is not `uploaded`.
8. For each file, build the recovery plan:
   - A TUS resource is probeable only when status is `uploading`, `upload_ref` exists, `upload_ref_created_at` is within the provider lifetime (23.5 h), and a fresh token was minted.
   - Probe with `HEAD` using `redirect: 'error'`, a short timeout, `apikey` (publishable), `Authorization: Bearer <token>`, `x-signature`, and `Tus-Resumable: 1.0.0`. Return `{ ok: true, offsetBytes }` or a failure reason (`missing`, `unauthorized`, `unknown`).

| Condition | Plan action |
| --- | --- |
| File status `uploaded` | `verify-commit` |
| `uploading`, probeable and HEAD succeeds | `resume` at `Upload-Offset` |
| `uploading` and no valid `upload_ref` or older than 23.5 h | `reupload` |
| `uploading`, HEAD 404/410/401/403 or unknown failure | `reupload` |
| `pending`, `failed`, `cancelled`, `expired` | `reupload` |

9. Plan entry shape:

```ts
type DocumentFileRecoveryPlan = {
  serverFileId: string
  filename: string
  mimeType: string
  fileSize: number
  contentSha256: string | null
  storageKey: string
  action: 'resume' | 'reupload' | 'verify-commit'
  token: string | null       // resume/reupload only
  uploadRef: string | null   // resume only
  offsetBytes: number | null // resume with successful probe only
}
```

10. Return `{ document, sessionId, leaseEpoch, canResume: true, files: plans }`.

The client never decides resume/reupload/verify-commit; it only executes the server's plan. Uppy fingerprints are never trusted.

### 9.3 Failed and cancelled files

There is no separate retry-upload action. A file in `failed`, `cancelled` or `expired` gets `action: 'reupload'` from the resume plan and must be re-selected (verified by whole-file SHA-256) before it transfers again. A re-selected file reuses the same server file row and `storageKey`; no new attempt counter or storage key is minted.

---

## 10. Cancel, delete, download

### 10.1 Cancel upload session

There is no cancel-upload Server Action in this implementation. An upload session ends by:

- **completion** — all files verified/cancelled (section 8.7), or
- **abandonment** — the hourly cleanup job marks sessions past `recovery_expires_at` as `abandoned` and fails their unfinished files (section 11), or
- **document deletion** — deleting the document cascades its sessions and files.

The document row of an abandoned attempt is intentionally kept so the user can see and delete it.

### 10.2 Remove a file: `deleteDocumentFileAction({ documentId, fileId })`

1. Load the document file and its latest session, scoped to the user.
2. Reject with legacy `FORBIDDEN` if the session is `active` or the document `processingStatus` is not `pending`.
3. Soft-delete the file (`document_files.deleted_at = now()`); queries exclude soft-deleted files.
4. Return `{ documentId, fileId }`.

### 10.3 `deleteDocumentAction({ documentId })`

1. Shared rules. The action calls `deleteDocument` with `softDelete = false` (permanent delete).
2. In one transaction: delete the document row (`upload_sessions` and `document_files` cascade), then best-effort delete the document folder `user/{userId}/documents/{documentId}` through the Storage API. A storage error is logged, not thrown.
3. Client: stop any running uploader/session for that document and refresh the list. Access ends at once because the row is gone; object bytes are removed via the storage API call.

### 10.4 `getDocumentFileAccessUrlAction({ documentId, fileId })`

1. Shared rules.
2. Load the file scoped to `user_id`, `documentId` and `fileId`. Missing: `NOT_FOUND`.
3. Mint a signed URL for `file.storageKey` (default 3600 s).
4. Return `{ fileId, filename, mimeType, fileSize, signedUrl }`.

---

## 11. Background jobs

Use Inngest or any scheduler. Each job must be safe to run twice.

### 11.1 Expired sessions (hourly)

`cleanupStaleUploads` runs on cron `0 * * * *`:

1. Select active sessions whose `recovery_expires_at < now()` (`findStaleActiveSessions`).
2. For each session, load its files.
3. For each file in `pending`, `uploading` or `failed`:
   - best-effort delete the file folder `user/{userId}/documents/{documentId}/files/{fileId}` via the Storage API,
   - best-effort delete `file.storageKey`,
   - batch-set the file to `failed`.
4. Mark the session `abandoned` with `end_reason = 'recovery-window-elapsed'`, stamping `ended_at`.
5. Files already `uploaded` and the document row are kept; the user can delete them explicitly. A storage deletion error is logged and must not resurrect the session.

### 11.2 Document processing handoff

Once files are `uploaded`, `processDocumentAction({ documentId })` sets `documents.processing_status = 'queued'` and sends the v2 `process-document` Inngest event. Per-file `processing_status` (`pending`, `running`, `completed`, `failed`) and document processing states (`pending`, `queued`, `processing_files`, `extracting_questions`, `merging_questions`, `completed`, `failed`) belong to the processing pipeline, not the upload session.

---

## 12. Failure scenarios

| What happens | Outcome |
| --- | --- |
| Create response lost | The form is unlocked for a fresh submit; the list refetch shows any document that was created |
| Tab closes before upload URL saved | Resume plan has no valid `upload_ref` → `reupload` for that file |
| Upload finishes, tab closes before commit | Resume plan returns `verify-commit` if the row is already `uploaded`; otherwise the next probe/completion checks storage and commits what landed |
| Network drops mid-chunk | Uppy continues from the stored offset or restarts on the same `storageKey` |
| Upload runs past 2 h | Token route refreshes `x-signature` via `onBeforeRequest` |
| Laptop sleeps, phone resumes | Epoch moves; laptop gets `LEASE_LOST`, releases its lock and stops |
| Laptop sleeps, nobody else resumes | Same epoch; it carries on, ignoring the stale expiry |
| One file keeps failing | Other files can be `uploaded`; the session stays active and resumable until all files settle |
| Database fails after storage succeeded | Next commit, completion or resume verifies storage and repairs the row |
| Completion probe conflicts with storage | Unreconciled files are reported; uploaded files whose object vanished are demoted to `failed` (`storage_object_missing`) |
| IndexedDB unavailable or cleared | User re-selects files; whole-file SHA-256 gates re-selection |
| Sign-out / account switch in same tab | Stored upload records are cleared and active sessions stopped before the next user can inherit ids or handles |

---

## 13. Verify before relying on this

- [ ] A freshly minted token passes HEAD and PATCH on an upload URL created with an older token. The whole refresh and resume design depends on this.
- [ ] The resumable endpoint accepts the `apikey` and `x-upsert` headers and returns a `Location` URL whose decoded id matches `{bucket}/{storageKey}[/...]`.
- [ ] `createSignedUploadUrl` with `upsert: true` works for re-uploading the same `storageKey`, and `upsert: false` / object-exists checks behave as expected for your bucket policy.
- [ ] Your `@uppy/tus` version passes per-file `tus.onUploadUrlAvailable` and `tus.uploadUrl` through, supports `allowMultipleUploadBatches`, and awaits `onBeforeRequest` / `onAfterResponse`.
- [ ] `HEAD` against the TUS resource with a fresh token returns 200/offset or 404/410 as expected, and respects the 23.5 h reference lifetime.
- [ ] Your storage client can check object existence at `storageKey` and delete folders/files through the Storage API.
- [ ] Bucket is private, with size and MIME limits set.
- [ ] A batch throttled past 2 hours completes.
- [ ] The single-active-session unique index and lease conditional updates behave correctly under concurrent tabs/devices.

The limits used here are starting values to tune: 25 s heartbeat, 120 s lease, 24 h recovery window, 2 h token TTL with 10 min refresh margin, 23.5 h TUS reference lifetime, 6 MB chunks, `limit: 3` concurrent files per session, 3 active sessions per tab, `MAX_PDFS = 2`, `MAX_IMAGES = 10`, 50 MB per file, 5 GB user quota.
