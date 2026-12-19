import { DOCUMENT_ERROR_HTTP_STATUS } from "@/features/documents/error-codes";

/**
 * Common error codes
 */

export const ERROR_CODES = {
  UNAUTHENTICATED: "UNAUTHENTICATED",
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  BAD_REQUEST: "BAD_REQUEST",
  CONFLICT: "CONFLICT",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  NOT_FOUND: "NOT_FOUND",
  VALIDATION: "VALIDATION",
  RATE_LIMITED: "RATE_LIMITED",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export const ERROR_HTTP_STATUS: Record<ErrorCode, number> = {
  UNAUTHENTICATED: 401,
  NOT_FOUND: 404,
  VALIDATION: 422,
  RATE_LIMITED: 429,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  BAD_REQUEST: 400,
  CONFLICT: 409,
  INTERNAL_ERROR: 500,
};

/** Resolve the HTTP status for any error code (canonical or legacy). */
export function httpStatusForErrorCode(code: string): number {
  if (code in ERROR_HTTP_STATUS) {
    return ERROR_HTTP_STATUS[code as ErrorCode];
  }
  if (code in DOCUMENT_ERROR_HTTP_STATUS) {
    return DOCUMENT_ERROR_HTTP_STATUS[
      code as keyof typeof DOCUMENT_ERROR_HTTP_STATUS
    ];
  }
  return 500;
}
