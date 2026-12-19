import { describe, expect, it } from "vitest";
import { isExpectedUploadRef } from "../src/lib/supabase/upload-ref";

const ORIGIN = "https://project.storage.supabase.co";
const BUCKET = "ace-mock";
const STORAGE_KEY =
  "user/01a0651f-5613-77cf-ac1c-1e72d5f47772/documents/01a27f93-36b7-7199-a8ef-d73a9596964e/files/01a27f93-3783-72fa-a456-73cbefa52aa3/lecture-notes.pdf";
const FOLDER_ONLY_KEY = STORAGE_KEY.slice(0, STORAGE_KEY.lastIndexOf("/"));

function resumableUrl(decoded: string): string {
  const id = Buffer.from(decoded, "utf8").toString("base64url");
  return `${ORIGIN}/storage/v1/upload/resumable/${id}`;
}

function expectValid(
  url: string,
  storageKey: string = STORAGE_KEY,
): boolean {
  return isExpectedUploadRef(url, {
    origin: ORIGIN,
    bucket: BUCKET,
    storageKey,
  });
}

describe("isExpectedUploadRef", () => {
  it("accepts the Supabase TUS resource URL with the full object path (no /sign/ segment)", () => {
    const url = resumableUrl(
      `${BUCKET}/${STORAGE_KEY}/ee7efbf2-9340-4752-8e83-7db5b0ed27be`,
    );

    expect(expectValid(url)).toBe(true);
  });

  it("accepts the live Supabase storage subdomain URL", () => {
    const url = resumableUrl(
      `${BUCKET}/${STORAGE_KEY}/3e76c415-43a2-4ff2-89d3-d6cc86177383`,
    ).replace(ORIGIN, "https://hvdqdwnymybvlculqlot.storage.supabase.co");

    expect(
      isExpectedUploadRef(url, {
        origin: "https://hvdqdwnymybvlculqlot.storage.supabase.co",
        bucket: BUCKET,
        storageKey: STORAGE_KEY,
      }),
    ).toBe(true);
  });

  it("accepts the resource URL with no suffix after the object path", () => {
    expect(expectValid(resumableUrl(`${BUCKET}/${STORAGE_KEY}`))).toBe(true);
  });

  it("accepts a provider-appended upload id after the object path", () => {
    expect(
      expectValid(
        resumableUrl(
          `${BUCKET}/${STORAGE_KEY}/01a2b3c4-d5e6-4789-a0b1-c2d3e4f5a6b7`,
        ),
      ),
    ).toBe(true);
  });

  it("rejects a folder-only key URL (object would land at the wrong path)", () => {
    expect(
      expectValid(
        resumableUrl(
          `${BUCKET}/${FOLDER_ONLY_KEY}/01a2b3c4-d5e6-4789-a0b1-c2d3e4f5a6b7`,
        ),
      ),
    ).toBe(false);
  });

  it("rejects a different filename at the same folder", () => {
    expect(
      expectValid(
        resumableUrl(
          `${BUCKET}/${FOLDER_ONLY_KEY}/other-file.pdf/01a2b3c4-d5e6-4789-a0b1-c2d3e4f5a6b7`,
        ),
      ),
    ).toBe(false);
  });

  it("rejects the old /sign/ prefix", () => {
    const url = resumableUrl(`${BUCKET}/${STORAGE_KEY}`).replace(
      "/storage/v1/upload/resumable/",
      "/storage/v1/upload/resumable/sign/",
    );
    expect(expectValid(url)).toBe(false);
  });

  it("rejects a different origin", () => {
    const url = resumableUrl(`${BUCKET}/${STORAGE_KEY}`).replace(
      ORIGIN,
      "https://attacker.example.com",
    );
    expect(expectValid(url)).toBe(false);
  });

  it("rejects a different bucket", () => {
    expect(expectValid(resumableUrl(`other-bucket/${STORAGE_KEY}`))).toBe(
      false,
    );
  });

  it("rejects a different storage path", () => {
    expect(
      expectValid(
        resumableUrl(
          `${BUCKET}/user/01a0651f-5613-77cf-ac1c-1e72d5f47772/documents/other/files/other/lecture-notes.pdf`,
        ),
      ),
    ).toBe(false);
  });

  it("rejects a sibling path that only shares the key prefix", () => {
    expect(
      expectValid(resumableUrl(`${BUCKET}/${STORAGE_KEY}-evil`)),
    ).toBe(false);
  });

  it("rejects credentials, query strings and fragments", () => {
    const url = resumableUrl(`${BUCKET}/${STORAGE_KEY}`);

    expect(expectValid(url.replace("https://", "https://user:pass@"))).toBe(
      false,
    );
    expect(expectValid(`${url}?token=abc`)).toBe(false);
    expect(expectValid(`${url}#fragment`)).toBe(false);
  });

  it("rejects a non-base64url upload id", () => {
    expect(
      expectValid(`${ORIGIN}/storage/v1/upload/resumable/not base64!`),
    ).toBe(false);
  });

  it("rejects an empty storage path", () => {
    expect(expectValid(resumableUrl(`${BUCKET}/`), "")).toBe(false);
  });
});
