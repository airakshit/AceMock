/**
 * Documents specific error codes.
 */

export const DOCUMENT_ERROR_CODES = {
  /** Another tab/device holds the upload lease — offer retry after a delay. */
  LEASE_HELD: "LEASE_HELD",
  /** This client's lease epoch is stale — pause Uppy and stop heartbeats. */
  LEASE_LOST: "LEASE_LOST",
  /** The session is terminal or past its recovery window — refresh the card. */
  SESSION_ENDED: "SESSION_ENDED",
  /** The object already exists in storage — call commit. */
  OBJECT_EXISTS: "OBJECT_EXISTS",
  /** Transient infrastructure failure — retry with exponential backoff. */
  TRANSIENT: "TRANSIENT",
} as const;

export type DocumentErrorCode =
  (typeof DOCUMENT_ERROR_CODES)[keyof typeof DOCUMENT_ERROR_CODES];

export const DOCUMENT_ERROR_HTTP_STATUS: Record<DocumentErrorCode, number> = {
  LEASE_HELD: 409,
  LEASE_LOST: 409,
  SESSION_ENDED: 409,
  OBJECT_EXISTS: 409,
  TRANSIENT: 503,
};
