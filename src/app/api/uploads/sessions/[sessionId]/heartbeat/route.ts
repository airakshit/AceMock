import { requireRouteSession, routeErrorResponse, notImplemented } from "@/features/shared/actions/route-helpers";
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
    await requireRouteSession();

    const { sessionId } = await params;
    const body = (await request.json()) as HeartbeatSessionRoutePayload;

    // TODO(upload-v2): validate lease (owner + epoch), touch the session,
    // persist body.files progress, return HeartbeatSessionRouteResponse.
    notImplemented(`heartbeat for session ${sessionId} (epoch ${body.leaseEpoch})`);
  } catch (error) {
    return routeErrorResponse(error);
  }
}
