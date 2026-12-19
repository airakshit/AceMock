import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  objectExists: vi.fn(),
  findById: vi.fn(),
  findByIdForUser: vi.fn(),
  findFileByIdForSession: vi.fn(),
  updateFile: vi.fn(),
}));

vi.mock("@/db", () => ({ db: {} }));

vi.mock("@/config/env/server", () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_STORAGE_BUCKET_NAME: "documents",
    NEXT_PUBLIC_SUPABASE_TUS_ENDPOINT: "https://project.storage.supabase.co",
  },
}));

vi.mock("@/inngest/client", () => ({ inngest: { send: vi.fn() } }));

vi.mock("@/inngest/functions/v2/process-document", () => ({
  PROCESS_DOCUMENT_EVENT: "process/document",
}));

vi.mock("@/lib/supabase/tus-probe", () => ({
  probeTusResource: vi.fn(),
}));

vi.mock("better-auth/crypto", () => ({
  generateRandomString: () => "abcde",
}));

vi.mock("../src/features/shared/storage-service", () => ({
  supabaseStorageClient: { objectExists: mocks.objectExists },
}));

vi.mock(
  "../src/features/documents/repositories/documents.repository",
  () => ({
    documentRepository: {
      queries: {
        findFileByIdForSession: mocks.findFileByIdForSession,
        findByIdForUser: mocks.findByIdForUser,
      },
      commands: {
        updateFile: mocks.updateFile,
      },
    },
  }),
);

vi.mock(
  "../src/features/documents/repositories/upload-sessions.repository",
  () => ({
    uploadSessionsRepository: {
      findById: mocks.findById,
    },
  }),
);

import { documentsService } from "../src/features/documents/service";
import { DOCUMENT_ERROR_CODES } from "../src/features/documents/error-codes";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const DOCUMENT_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_ID = "33333333-3333-4333-8333-333333333333";
const FILE_ID = "44444444-4444-4444-8444-444444444444";
const STORAGE_KEY = "user/u/documents/d/files/f/report.pdf";

describe("documentsService.commitFileRoute", () => {
  beforeEach(() => {
    mocks.objectExists.mockReset();
    mocks.findById.mockReset();
    mocks.findByIdForUser.mockReset();
    mocks.findFileByIdForSession.mockReset();
    mocks.updateFile.mockReset();

    mocks.findById.mockResolvedValue({
      id: SESSION_ID,
      status: "active",
      documentId: DOCUMENT_ID,
    });
    mocks.findByIdForUser.mockResolvedValue({
      documentId: DOCUMENT_ID,
      title: "Test",
      description: null,
      processingStatus: "pending",
      createdAt: new Date(),
    });
    mocks.findFileByIdForSession.mockResolvedValue({
      id: FILE_ID,
      documentId: DOCUMENT_ID,
      storageKey: STORAGE_KEY,
      uploadStatus: "uploading",
    });
  });

  it("returns the current status without updating when the object is missing", async () => {
    mocks.objectExists.mockResolvedValue(false);

    const result = await documentsService.commitFileRoute(
      USER_ID,
      FILE_ID,
      { sessionId: SESSION_ID },
    );

    expect(mocks.objectExists).toHaveBeenCalledWith(STORAGE_KEY);
    expect(result).toEqual({ fileId: FILE_ID, uploadStatus: "uploading" });
    expect(mocks.updateFile).not.toHaveBeenCalled();
  });

  it("commits the file when storage confirms the object exists", async () => {
    mocks.objectExists.mockResolvedValue(true);
    mocks.updateFile.mockResolvedValue({
      fileId: FILE_ID,
      uploadStatus: "uploaded",
    });

    const result = await documentsService.commitFileRoute(
      USER_ID,
      FILE_ID,
      { sessionId: SESSION_ID },
    );

    expect(mocks.updateFile).toHaveBeenCalledWith(
      {},
      {
        fileId: FILE_ID,
        documentId: DOCUMENT_ID,
        uploadStatus: "uploaded",
        failureCode: null,
      },
    );
    expect(result).toEqual({ fileId: FILE_ID, uploadStatus: "uploaded" });
  });

  it("maps storage probe failures to TRANSIENT (503), never to missing", async () => {
    mocks.objectExists.mockRejectedValue(
      Object.assign(new Error("Service Unavailable"), { status: 503 }),
    );
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      documentsService.commitFileRoute(USER_ID, FILE_ID, {
        sessionId: SESSION_ID,
      }),
    ).rejects.toMatchObject({
      code: DOCUMENT_ERROR_CODES.TRANSIENT,
      status: 503,
    });

    expect(mocks.updateFile).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });
});
