import { assertTrustedUploadRequest, requireRouteSession, routeErrorResponse, routeSuccessResponse } from "@/features/shared/actions/route-helpers";
import { documentsService } from "@/features/documents/service";
import type { HeartbeatSessionRoutePayload } from "@/features/documents/dto/route-payloads";

/**
 * POST /api/uploads/sessions/[sessionId]/heartbeat
 *
 * Called every 25 s by the lease holder. Validates the lease epoch, refreshes
 * `last_heartbeat_at`, and optionally persists per-file progress.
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
    const body = (await request.json()) as HeartbeatSessionRoutePayload;

    const data = await documentsService.heartbeatSessionRoute(
      session.user.id,
      sessionId,
      body,
    );

    return routeSuccessResponse(data);
  } catch (error) {
    return routeErrorResponse(error);
  }
}
