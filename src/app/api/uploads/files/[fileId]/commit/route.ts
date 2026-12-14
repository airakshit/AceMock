import { requireRouteSession, routeErrorResponse, notImplemented } from "@/features/shared/actions/route-helpers";
import type { CommitFileRoutePayload } from "@/features/documents/dto/route-payloads";

/**
 * POST /api/uploads/files/[fileId]/commit
 *
 * Called by Uppy when one file finishes. No lease epoch: the server asks
 * storage whether the object landed and commits from that answer. Safe to
 * repeat; a client that gets OBJECT_EXISTS simply calls commit again.
 *
 * Errors: UNAUTHENTICATED, NOT_FOUND, SESSION_ENDED, OBJECT_EXISTS, TRANSIENT.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ fileId: string }> },
) {
  try {
    await requireRouteSession();

    const { fileId } = await params;
    const body = (await request.json()) as CommitFileRoutePayload;

    // TODO(upload-v2): verify the object in storage, conditionally flip the
    // file row, and return its REAL status after the update.
    notImplemented(`commit for file ${fileId} in session ${body.sessionId}`);
  } catch (error) {
    return routeErrorResponse(error);
  }
}
