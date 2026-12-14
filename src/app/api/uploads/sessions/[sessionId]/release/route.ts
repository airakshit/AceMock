import { requireRouteSession, routeErrorResponse, notImplemented } from "@/features/shared/actions/route-helpers";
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
    await requireRouteSession();

    const { sessionId } = await params;
    const body = (await request.json()) as ReleaseSessionRoutePayload;

    // TODO(upload-v2): clear the lease when body.leaseEpoch still matches.
    notImplemented(`release for session ${sessionId} (epoch ${body.leaseEpoch})`);
  } catch (error) {
    return routeErrorResponse(error);
  }
}
