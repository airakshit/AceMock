"use client";

/**
 * Per-tab upload identifiers.
 *
 * These intentionally live in memory:
 *
 * - `clientId`      → module memory (one per tab load). The lease owner.
 *                     Persisting it would let two tabs impersonate one writer.
 * - `clientFileId`  → memory, created when a file is picked. Matches response
 *                     rows back to the picked File objects.
 *
 * Every helper degrades gracefully when crypto is unavailable (SSR, private
 * mode, locked-down browsers): ids still remain unique for in-memory
 * correlation and the user can re-select files.
 */

let clientIdMemory: string | null = null;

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
