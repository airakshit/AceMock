import { requireRouteSession, routeErrorResponse, notImplemented } from "@/features/shared/actions/route-helpers";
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
    await requireRouteSession();

    const { fileId } = await params;
    const body = (await request.json()) as MintUploadTokenRoutePayload;

    // TODO(upload-v2): verify lease, mint token for the stored uploadRef,
    // return MintUploadTokenRouteResponse.
    notImplemented(`token for file ${fileId} (epoch ${body.leaseEpoch})`);
  } catch (error) {
    return routeErrorResponse(error);
  }
}
