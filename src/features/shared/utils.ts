import { v7 as uuidv7 } from "uuid";

export const generateUUIDv7 = () => uuidv7();

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Guards untrusted server-action input before it reaches Postgres —
 * a malformed id would otherwise fail with a driver-level UUID error.
 */
export const isValidUUID = (value: string): boolean => UUID_REGEX.test(value);

/**
 * Splits the comma-separated diagram TEXT column of the questions table
 * into individual storage paths. A question or solution can print
 * MULTIPLE diagrams, so the column holds paths joined with "," — never
 * an array.
 */
export function splitDiagramPaths(field: string | null | undefined): string[] {
  if (!field) return [];
  return field
    .split(",")
    .map((path) => path.trim())
    .filter(Boolean);
}

/**
 * Re-joins a comma-separated diagram field with its signed URLs when
 * available; unsigned/failed paths degrade gracefully to the raw value.
 */
export function joinSignedDiagramPaths(
  field: string | null | undefined,
  urlMap: Map<string, string>,
): string | null {
  const parts = splitDiagramPaths(field);
  if (parts.length === 0) return null;
  return parts.map((path) => urlMap.get(path) || path).join(",");
}