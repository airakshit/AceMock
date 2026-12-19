import {
  assertTrustedUploadRequest,
  requireRouteSession,
  routeErrorResponse,
  routeSuccessResponse,
} from "@/features/shared/actions/route-helpers";
import { documentsService } from "@/features/documents/service";
import type { SaveUploadReferenceRoutePayload } from "@/features/documents/dto/route-payloads";

/**
 * POST /api/uploads/files/[fileId]/upload-ref
 *
 * Called when Uppy's TUS session reports its upload URL. Persists the URL
 * server-side (never the token) so recovery decisions are made from server
 * state alone. Epoch-protected.
 *
 * Errors: UNAUTHENTICATED, NOT_FOUND, LEASE_LOST, SESSION_ENDED, VALIDATION,
 * TRANSIENT.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ fileId: string }> },
) {
  try {
    assertTrustedUploadRequest(request, { requireJson: true });
    const session = await requireRouteSession();

    const { fileId } = await params;
    const body = (await request.json()) as SaveUploadReferenceRoutePayload;

    const data = await documentsService.saveUploadReferenceRoute(
      session.user.id,
      fileId,
      body,
    );

    return routeSuccessResponse(data);
  } catch (error) {
    return routeErrorResponse(error);
  }
}
