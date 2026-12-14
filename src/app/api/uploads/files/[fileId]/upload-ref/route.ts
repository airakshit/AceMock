import { requireRouteSession, routeErrorResponse, notImplemented } from "@/features/shared/actions/route-helpers";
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
    await requireRouteSession();

    const { fileId } = await params;
    const body = (await request.json()) as SaveUploadReferenceRoutePayload;

    // TODO(upload-v2): verify lease, then persist body.uploadRef for fileId.
    notImplemented(`upload-ref for file ${fileId} (epoch ${body.leaseEpoch})`);
  } catch (error) {
    return routeErrorResponse(error);
  }
}
