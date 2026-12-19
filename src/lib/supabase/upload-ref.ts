/**
 * Validates that a TUS upload URL points at the exact expected object path.
 *
 * Supabase answers the TUS `POST` with a resource URL of the form
 * `/storage/v1/upload/resumable/{base64url(bucket/objectName)}`
 *
 * Exact storage/TUS origin (for Supabase this is the `storage.supabase.co`
 * host, not the API `supabase.co` host), resumable path, no
 * credentials/query/fragment, and a decoded upload id that is
 * `{bucket}/{storageKey}` or starts with `{bucket}/{storageKey}/`.
 * A folder-only key is rejected: bytes must land at the file's object path.
 */
export function isExpectedUploadRef(
  raw: string,
  opts: { origin: string; bucket: string; storageKey: string },
): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }

  const { origin, bucket, storageKey } = opts;
  const prefix = "/storage/v1/upload/resumable/";

  if (!bucket || !storageKey) return false;

  if (url.origin !== origin) return false;
  if (url.username || url.password) return false;
  if (url.search) return false;
  if (url.hash) return false;
  if (!url.pathname.startsWith(prefix)) return false;

  const id = url.pathname.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(id)) return false;

  let decoded: string;
  try {
    decoded = Buffer.from(id, "base64url").toString("utf8");
  } catch {
    return false;
  }

  const expected = `${bucket}/${storageKey}`;
  return decoded === expected || decoded.startsWith(`${expected}/`);
}
