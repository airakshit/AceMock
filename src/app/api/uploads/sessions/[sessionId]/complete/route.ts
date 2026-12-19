import { assertTrustedUploadRequest, requireRouteSession, routeErrorResponse, routeSuccessResponse } from "@/features/shared/actions/route-helpers";
import { documentsService } from "@/features/documents/service";

/**
 * POST /api/uploads/sessions/[sessionId]/complete
 *
 * Called when the Uppy batch finishes. No lease epoch: the server verifies
 * every file against storage and commits what actually landed. A file is done
 * as soon as it verifies, regardless of its siblings.
 *
 * Errors: UNAUTHENTICATED, NOT_FOUND, SESSION_ENDED, TRANSIENT.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  try {
    assertTrustedUploadRequest(request);
    const session = await requireRouteSession();

    const { sessionId } = await params;

    const data = await documentsService.completeSessionRoute(
      session.user.id,
      sessionId,
    );

    return routeSuccessResponse(data);
  } catch (error) {
    return routeErrorResponse(error);
  }
}
