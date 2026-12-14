"use client";

/**
 * Content identity — the ONLY check trusted for re-selected files.
 *
 * A filename/size match is never sufficient (an edited file can keep both),
 * so resumable uploads verify the whole-file SHA-256:
 *
 *   sha256(file bytes)  →  lowercase hex
 *
 * The hash is computed ONCE when the user selects a file. It is sent with the
 * create request (as `contentSha256` and, for compatibility, `contentProbe`),
 * persisted as metadata in IndexedDB, and re-computed on a re-select to prove
 * identity. File bytes are never persisted by the browser.
 */

const HEX = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += HEX[bytes[i]];
  }
  return out;
}

/** Whole-file SHA-256 as lowercase hex. */
export async function computeFileSha256(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return toHex(digest);
}

/**
 * Backwards-compatible name used by the existing recovery path. It now
 * returns the whole-file SHA-256, matching `document_files.content_sha256`.
 */
export const computeContentProbe = computeFileSha256;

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
