import { assertTrustedUploadRequest, requireRouteSession, routeErrorResponse, routeSuccessResponse } from "@/features/shared/actions/route-helpers";
import { documentsService } from "@/features/documents/service";
import type { ReleaseSessionRoutePayload } from "@/features/documents/dto/route-payloads";

/**
 * POST /api/uploads/sessions/[sessionId]/release
 *
 * Sent on `pagehide` so the lease becomes immediately available instead of
 * waiting for expiry. Epoch-protected: an old tab cannot release a lease that
 * was re-acquired elsewhere.
 *
 * Errors: UNAUTHENTICATED, NOT_FOUND, LEASE_LOST, SESSION_ENDED, TRANSIENT.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  try {
    assertTrustedUploadRequest(request, { requireJson: true });
    const session = await requireRouteSession();

    const { sessionId } = await params;
    const body = (await request.json()) as ReleaseSessionRoutePayload;

    const data = await documentsService.releaseSessionRoute(
      session.user.id,
      sessionId,
      body,
    );

    return routeSuccessResponse(data);
  } catch (error) {
    return routeErrorResponse(error);
  }
}
