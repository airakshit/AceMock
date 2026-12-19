import type { NextRequest } from "next/server";
import {
  requireRouteSession,
  routeErrorResponse,
  routeSuccessResponse,
} from "@/features/shared/actions/route-helpers";
import { documentsService } from "@/features/documents/service";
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
    const session = await requireRouteSession();

    const { documentId } = await params;
    const query: UploadStatusRouteQuery = {
      sessionId: request.nextUrl.searchParams.get("sessionId") ?? undefined,
    };

    const data = await documentsService.getDocumentUploadStatus(
      session.user.id,
      documentId,
      query.sessionId,
    );

    return routeSuccessResponse(data);
  } catch (error) {
    return routeErrorResponse(error);
  }
}
