import { beforeEach, describe, expect, it, vi } from "vitest";

const existsMock = vi.hoisted(() => vi.fn());

vi.mock("../src/config/env/server", () => ({
  env: { NEXT_PUBLIC_SUPABASE_STORAGE_BUCKET_NAME: "documents" },
}));

vi.mock("../src/lib/supabase/server", () => ({
  createSupabaseServerClient: () => ({
    storage: {
      from: () => ({ exists: existsMock }),
    },
  }),
}));

import { supabaseStorageClient } from "../src/features/shared/storage-service";

function storageError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

describe("SupabaseStorageClient.objectExists", () => {
  beforeEach(() => {
    existsMock.mockReset();
  });

  it("returns true when storage reports the object exists", async () => {
    existsMock.mockResolvedValue({ data: true, error: null });

    await expect(
      supabaseStorageClient.objectExists("user/a/file/report.pdf"),
    ).resolves.toBe(true);
  });

  it.each([400, 404])(
    "treats Supabase missing-object status %s as false",
    async (status) => {
      existsMock.mockResolvedValue({
        data: false,
        error: storageError(status, status === 400 ? "Bad Request" : "Not Found"),
      });

      await expect(
        supabaseStorageClient.objectExists("user/a/file/report.pdf"),
      ).resolves.toBe(false);
    },
  );

  it("treats a thrown 400/404 as false", async () => {
    existsMock.mockRejectedValue(storageError(404, "Not Found"));

    await expect(
      supabaseStorageClient.objectExists("user/a/file/report.pdf"),
    ).resolves.toBe(false);
  });

  it("rethrows real storage failures instead of reporting the object missing", async () => {
    const failure = storageError(503, "Service Unavailable");
    existsMock.mockRejectedValue(failure);
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      supabaseStorageClient.objectExists("user/a/file/report.pdf"),
    ).rejects.toBe(failure);

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining("user/a/file/report.pdf"),
    );
    logSpy.mockRestore();
  });
});
