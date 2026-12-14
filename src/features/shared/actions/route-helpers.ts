// Shared plumbing for upload Route Handlers.
//
// Route Handlers are used for anything that runs while bytes are moving
// (heartbeat, release, complete, upload-ref, token, commit, status polling),
// because Next.js dispatches Server Actions one at a time per client.
//
// This helper keeps auth + error serialization identical to the Server Action
// envelope so the client can branch on `error.code` for both transports.

import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth/auth";
import { ServerActionError } from "./error";
import { ERROR_CODES } from "./error-codes";

/**
 * Resolves the current session or throws UNAUTHENTICATED (401). Route
 * handlers call this instead of `requireSession` (which is a Server Action).
 */
export async function requireRouteSession() {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session?.user) {
    throw new ServerActionError(
      ERROR_CODES.UNAUTHENTICATED,
      "Unauthorized. Please log in.",
    );
  }

  return session;
}

/** Serializes a caught error using the shared error taxonomy. */
export function routeErrorResponse(error: unknown): NextResponse {
  if (error instanceof ServerActionError) {
    return NextResponse.json(
      { success: false, error: { code: error.code, message: error.message } },
      { status: error.status },
    );
  }

  const message =
    error instanceof Error ? error.message : "Internal Server Error";

  return NextResponse.json(
    { success: false, error: { code: "INTERNAL_ERROR", message } },
    { status: 500 },
  );
}

/** Success envelope matching `ServerActionResult`. */
export function routeSuccessResponse<T>(
  data: T,
  message?: string,
): NextResponse {
  return NextResponse.json({
    success: true,
    data,
    ...(message ? { message } : {}),
  });
}

/**
 * Placeholder for scaffolding. Each upload mutation will replace its call
 * with the corresponding service method as it is implemented.
 */
export function notImplemented(operation: string): never {
  throw new ServerActionError(
    ERROR_CODES.TRANSIENT,
    `${operation} is not implemented yet.`,
  );
}
