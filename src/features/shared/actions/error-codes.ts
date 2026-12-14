/**
 * Canonical error taxonomy for the document-upload server actions and route
 * handlers.
 *
 * Server actions return the machine-readable `code`; route handlers translate
 * the same code into the HTTP status below. The client branches on `code`
 * (never on the message) to decide its reaction.
 *
 * Keep this map as the single source of truth — do not hand-roll status
 * mappings in individual route handlers.
 */

export const ERROR_CODES = {
  /** No valid session — pause and ask the user to sign in. */
  UNAUTHENTICATED: "UNAUTHENTICATED",
  /** The referenced document/session/file does not exist (or is not owned). */
  NOT_FOUND: "NOT_FOUND",
  /** Payload failed validation — surface the message to the user. */
  VALIDATION: "VALIDATION",
  /** Storage quota would be exceeded — surface the message. */
  QUOTA_EXCEEDED: "QUOTA_EXCEEDED",
  /** Another tab/device holds the upload lease — offer retry after a delay. */
  LEASE_HELD: "LEASE_HELD",
  /** This client's lease epoch is stale — pause Uppy and stop heartbeats. */
  LEASE_LOST: "LEASE_LOST",
  /** The session is terminal or past its recovery window — refresh the card. */
  SESSION_ENDED: "SESSION_ENDED",
  /** The object already exists in storage — call commit. */
  OBJECT_EXISTS: "OBJECT_EXISTS",
  /** Too many requests — back off. */
  RATE_LIMITED: "RATE_LIMITED",
  /** Transient infrastructure failure — retry with exponential backoff. */
  TRANSIENT: "TRANSIENT",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export const ERROR_HTTP_STATUS: Record<ErrorCode, number> = {
  UNAUTHENTICATED: 401,
  NOT_FOUND: 404,
  VALIDATION: 422,
  QUOTA_EXCEEDED: 409,
  LEASE_HELD: 409,
  LEASE_LOST: 409,
  SESSION_ENDED: 409,
  OBJECT_EXISTS: 409,
  RATE_LIMITED: 429,
  TRANSIENT: 503,
};

/**
 * Codes still thrown by older, non-upload actions. Kept only so those paths
 * keep returning a sensible HTTP status; new upload code must use
 * `ERROR_CODES`.
 */
const LEGACY_HTTP_STATUS: Record<string, number> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  BAD_REQUEST: 400,
  CONFLICT: 409,
  FAILED: 500,
  INTERNAL_ERROR: 500,
};

/** Resolve the HTTP status for any error code (canonical or legacy). */
export function httpStatusForErrorCode(code: string): number {
  if (code in ERROR_HTTP_STATUS) {
    return ERROR_HTTP_STATUS[code as ErrorCode];
  }
  return LEGACY_HTTP_STATUS[code] ?? 500;
}
