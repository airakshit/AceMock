"use client";

/**
 * Per-tab upload identifiers.
 *
 * These intentionally live in different places:
 *
 * - `clientId`      → module memory (one per tab load). The lease owner.
 *                     Persisting it would let two tabs impersonate one writer.
 * - `idempotencyKey`→ sessionStorage (survives reloads in the same tab) until
 *                     the create succeeds. Makes a repeated create safe.
 * - `clientFileId`  → memory, created when a file is picked. Matches response
 *                     rows back to the picked File objects.
 *
 * Every helper degrades gracefully when storage/crypto is unavailable (SSR,
 * private mode, locked-down browsers): the upload then behaves like a fresh
 * attempt and the user can re-select files.
 */

const IDEMPOTENCY_KEY_PREFIX = "ace:upload:idempotency:";

let clientIdMemory: string | null = null;
/** Fallback when sessionStorage is unavailable (Safari private, SSR). */
const idempotencyMemory = new Map<string, string>();

/** URL-safe random id with a deterministic fallback for old browsers. */
export function createClientFileId(): string {
  return randomId();
}

function randomId(): string {
  try {
    if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
      return crypto.randomUUID();
    }
  } catch {
    // fall through
  }

  // RFC4122-ish fallback (not cryptographically perfect, but unique enough
  // for in-memory correlation keys).
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && "getRandomValues" in crypto) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"));
  return [
    hex.slice(0, 4).join(""),
    hex.slice(4, 6).join(""),
    hex.slice(6, 8).join(""),
    hex.slice(8, 10).join(""),
    hex.slice(10, 16).join(""),
  ].join("-");
}

/**
 * Lease owner for this tab. Memory-only by design: a value shared between
 * tabs (localStorage/BroadcastChannel) would defeat single-writer protection.
 */
export function getClientId(): string {
  if (!clientIdMemory) {
    clientIdMemory = randomId();
  }
  return clientIdMemory;
}

function idempotencyStorageKey(scope: string): string {
  return `${IDEMPOTENCY_KEY_PREFIX}${scope}`;
}

/**
 * First call for a form creates and persists the key; retries for the same
 * form reuse it. Callers clear it after the create succeeds.
 */
export function getOrCreateIdempotencyKey(
  scope = "create-document",
): string {
  const storageKey = idempotencyStorageKey(scope);

  try {
    if (typeof sessionStorage !== "undefined") {
      const existing = sessionStorage.getItem(storageKey);
      if (existing) return existing;

      const key = randomId();
      sessionStorage.setItem(storageKey, key);
      return key;
    }
  } catch {
    // Storage may be disabled — use the in-memory fallback.
  }

  const fallback = idempotencyMemory.get(scope);
  if (fallback) return fallback;

  const key = randomId();
  idempotencyMemory.set(scope, key);
  return key;
}

/** Called when the create finally succeeds (or the form is abandoned). */
export function clearIdempotencyKey(scope = "create-document"): void {
  const storageKey = idempotencyStorageKey(scope);

  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.removeItem(storageKey);
    }
  } catch {
    // ignore
  }

  idempotencyMemory.delete(scope);
}

/**
 * Lightweight client-side fingerprint of the create payload. It is not a
 * security boundary — the server's `request_hash` is. It only lets this form
 * notice that the payload changed after a failed attempt and start a fresh
 * idempotency key instead of reusing one with different content.
 */
export function fingerprintCreatePayload(input: {
  title: string;
  description?: string;
  files: Array<{ clientFileId: string; name: string; size: number }>;
}): string {
  const body = JSON.stringify({
    title: input.title,
    description: input.description ?? "",
    files: input.files.map((f) => [f.clientFileId, f.name, f.size]),
  });

  // Cheap deterministic 53-bit hash (FNV-1a-ish). Collisions are harmless:
  // the server still compares the authoritative request hash.
  let hash = 0x811c9dc5;
  for (let i = 0; i < body.length; i += 1) {
    hash ^= body.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${(hash >>> 0).toString(16)}:${body.length}`;
}

export const CREATE_DOCUMENT_IDEMPOTENCY_SCOPE = "create-document";
