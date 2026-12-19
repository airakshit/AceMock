import {
  assertTrustedUploadRequest,
  requireRouteSession,
  routeErrorResponse,
  routeSuccessResponse,
} from "@/features/shared/actions/route-helpers";
import { documentsService } from "@/features/documents/service";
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
    assertTrustedUploadRequest(request, { requireJson: true });
    const session = await requireRouteSession();

    const { fileId } = await params;
    const body = (await request.json()) as CommitFileRoutePayload;

    const data = await documentsService.commitFileRoute(
      session.user.id,
      fileId,
      body,
    );

    return routeSuccessResponse(data);
  } catch (error) {
    return routeErrorResponse(error);
  }
}
