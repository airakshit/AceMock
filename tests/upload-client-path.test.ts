import { describe, expect, it, vi } from "vitest";

vi.mock("@/config/env/client", () => ({
  env: {
    NEXT_PUBLIC_APP_URL: "http://localhost:3000",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "publishable-key",
    NEXT_PUBLIC_SUPABASE_STORAGE_BUCKET_NAME: "ace-mock",
    NEXT_PUBLIC_SUPABASE_TUS_ENDPOINT:
      "https://project.storage.supabase.co/storage/v1/upload/resumable",
  },
}));

import { createSessionUppy } from "../src/features/documents/uploads/create-uppy";

describe("createSessionUppy", () => {
  it("sends the canonical storageKey as the TUS objectName", () => {
    const storageKey =
      "user/u/documents/d/files/f/report.pdf";
    const folderKey = "user/u/documents/d/files/f";
    const saveUploadRef = vi.fn(async () => {});

    const { uppy, addFile } = createSessionUppy({
      documentId: "d",
      sessionId: "s",
      leaseEpoch: 1,
      clientId: "client",
      tokenCache: {
        getToken: async () => "token",
        invalidate: () => {},
      } as never,
      saveUploadRef,
    });

    const file = new File(["hello"], "report.pdf", {
      type: "application/pdf",
    });
    const uppyFileId = addFile({
      clientFileId: "client-file",
      file,
      serverFileId: "server-file",
      bucketName: "ace-mock",
      storageKey,
      contentType: "application/pdf",
    });

    const added = uppy.getFile(uppyFileId);
    expect(added?.meta.objectName).toBe(storageKey);
    expect(added?.meta.objectName).not.toBe(folderKey);
    expect(added?.meta.bucketName).toBe("ace-mock");

    uppy.destroy();
  });
});
