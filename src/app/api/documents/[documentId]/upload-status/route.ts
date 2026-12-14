import type { NextRequest } from "next/server";
import { requireRouteSession, routeErrorResponse, notImplemented } from "@/features/shared/actions/route-helpers";
import type { UploadStatusRouteQuery } from "@/features/documents/dto/route-payloads";

/**
 * GET /api/documents/[documentId]/upload-status?sessionId=…
 *
 * Polled by document cards in other tabs/devices. Returns derived, user-safe
 * state only (never storage paths or signed credentials).
 *
 * Errors: UNAUTHENTICATED, NOT_FOUND, TRANSIENT.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ documentId: string }> },
) {
  try {
    await requireRouteSession();

    const { documentId } = await params;
    const query: UploadStatusRouteQuery = {
      sessionId: request.nextUrl.searchParams.get("sessionId") ?? undefined,
    };

    // TODO(upload-v2): load the document's current session + file states and
    // return DocumentUploadStatusRouteResponse.
    notImplemented(
      `upload-status for document ${documentId}${query.sessionId ? ` (session ${query.sessionId})` : ""}`,
    );
  } catch (error) {
    return routeErrorResponse(error);
  }
}
