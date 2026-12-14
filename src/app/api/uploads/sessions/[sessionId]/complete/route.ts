import { requireRouteSession, routeErrorResponse, notImplemented } from "@/features/shared/actions/route-helpers";
import type { CompleteSessionRoutePayload } from "@/features/documents/dto/route-payloads";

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
    await requireRouteSession();

    const { sessionId } = await params;
    const body = (await request.json()) as CompleteSessionRoutePayload;

    // TODO(upload-v2): verify + commit every file, then transition the
    // session; return CompleteSessionRouteResponse.
    void body;
    notImplemented(`complete for session ${sessionId}`);
  } catch (error) {
    return routeErrorResponse(error);
  }
}
