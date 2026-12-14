import { NextResponse } from "next/server";
import { headers } from "next/headers";
import { auth } from "@/lib/auth/auth";
import { documentsService } from "@/features/documents/service";
import { ServerActionError } from "@/features/shared/actions/error";
import {
  ERROR_CODES,
  ERROR_HTTP_STATUS,
} from "@/features/shared/actions/error-codes";

export async function POST(request: Request) {
  try {
    const session = await auth.api.getSession({
      headers: await headers(),
    });

    if (!session?.user) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: ERROR_CODES.UNAUTHENTICATED,
            message: "Unauthorized. Please log in.",
          },
        },
        { status: ERROR_HTTP_STATUS[ERROR_CODES.UNAUTHENTICATED] },
      );
    }

    const body = await request.json();
    const { sessionId, documentFileId, uploadRef } = body ?? {};

    if (!sessionId || !documentFileId || !uploadRef) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: ERROR_CODES.VALIDATION,
            message:
              "Missing required fields: sessionId, documentFileId, uploadRef",
          },
        },
        { status: ERROR_HTTP_STATUS[ERROR_CODES.VALIDATION] },
      );
    }

    const data = await documentsService.saveUploadReference(session.user.id, {
      sessionId,
      documentFileId,
      uploadRef,
    });

    return NextResponse.json({
      success: true,
      data,
      message: "Upload reference saved.",
    });
  } catch (error) {
    if (error instanceof ServerActionError) {
      return NextResponse.json(
        { success: false, error: { code: error.code, message: error.message } },
        { status: error.status },
      );
    }

    const message = error instanceof Error ? error.message : "Internal Server Error";
    return NextResponse.json(
      { success: false, error: { code: "INTERNAL_ERROR", message } },
      { status: 500 },
    );
  }
}
