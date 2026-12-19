import { assertTrustedUploadRequest, requireRouteSession, routeErrorResponse, routeSuccessResponse } from "@/features/shared/actions/route-helpers";
import { documentsService } from "@/features/documents/service";
import type { MintUploadTokenRoutePayload } from "@/features/documents/dto/route-payloads";

/**
 * POST /api/uploads/files/[fileId]/token
 *
 * Mints a fresh signed upload token when the current one nears expiry. The
 * token is returned to the browser only — it is never persisted. Epoch
 * protected.
 *
 * Errors: UNAUTHENTICATED, NOT_FOUND, LEASE_LOST, SESSION_ENDED, TRANSIENT.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ fileId: string }> },
) {
  try {
    assertTrustedUploadRequest(request, { requireJson: true });
    const session = await requireRouteSession();

    const { fileId } = await params;
    const body = (await request.json()) as MintUploadTokenRoutePayload;

    const data = await documentsService.mintUploadTokenRoute(
      session.user.id,
      fileId,
      body,
    );

    return routeSuccessResponse(data);
  } catch (error) {
    return routeErrorResponse(error);
  }
}
