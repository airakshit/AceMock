import { describe, expect, it } from "vitest";
import { ServerActionError } from "../src/features/shared/actions/error";
import { ERROR_CODES } from "../src/features/shared/actions/error-codes";
import { validateCreateDocumentPayload } from "../src/features/documents/validators/create-document";
import { validateDocumentSearchQueryPayload } from "../src/features/documents/validators/document-search-query";
import { validateHeartbeatSessionPayload } from "../src/features/documents/validators/heartbeat-session";
import { validateResumeDocumentUploadPayload } from "../src/features/documents/validators/resume-document-upload";
import { validateUpdateDocumentPayload } from "../src/features/documents/validators/update-document";
import { validateUploadReference } from "../src/features/documents/validators/upload-reference";

const CLIENT_ID = "01a0651f-5613-77cf-ac1c-1e72d5f47772";
const DOCUMENT_ID = "01a28e27-6ed1-754a-85ab-58366131b273";
const CLIENT_FILE_ID = "01a28e27-6fb1-777e-a205-837727b080ae";
const FILE_ID = "01a28e27-7550-7a8a-9d1a-9f4c6e3a2b10";

function validationError(fn: () => unknown): ServerActionError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ServerActionError);
    return error as ServerActionError;
  }
  throw new Error("Expected validator to throw");
}

function file(overrides: Record<string, unknown> = {}) {
  return {
    clientFileId: CLIENT_FILE_ID,
    name: "contract.pdf",
    size: 1024,
    mimeType: "application/pdf",
    sha256: "a".repeat(64),
    ...overrides,
  };
}

describe("document validators", () => {
  it("normalizes create payload title and file names", () => {
    const result = validateCreateDocumentPayload({
      clientId: CLIENT_ID,
      title: "  Q4 contracts  ",
      description: "desc",
      files: [file({ name: "  report\u0000.pdf  " })],
    });

    expect(result.title).toBe("Q4 contracts");
    expect(result.files[0].name).toBe("  report.pdf  ");
  });

  it("rejects create payload custom rules with VALIDATION", () => {
    const cases: Array<[unknown, string]> = [
      [{ clientId: CLIENT_ID, title: "", files: [file()] }, "Title must be between 1 and 200 characters."],
      [{ clientId: "bad", title: "Ok", files: [file()] }, "Invalid client id."],
      [{ clientId: CLIENT_ID, title: "Ok", files: [] }, "No files to upload."],
      [
        {
          clientId: CLIENT_ID,
          title: "Ok",
          files: [file(), file()],
        },
        `Duplicate clientFileId: ${CLIENT_FILE_ID}`,
      ],
      [
        { clientId: CLIENT_ID, title: "Ok", files: [file({ sha256: "ABC" })] },
        `File "contract.pdf" has an invalid sha256.`,
      ],
      [
        {
          clientId: CLIENT_ID,
          title: "Ok",
          files: [
            file(),
            file({ clientFileId: "01a28e27-6fb1-777e-a205-837727b080af" }),
            file({ clientFileId: "01a28e27-6fb1-777e-a205-837727b080b0" }),
          ],
        },
        "You can upload at most 2 PDFs and 10 images",
      ],
    ];

    for (const [input, message] of cases) {
      const error = validationError(() => validateCreateDocumentPayload(input));
      expect(error.code).toBe(ERROR_CODES.VALIDATION);
      expect(error.message).toBe(message);
    }
  });

  it("validates resume, update, search and heartbeat payloads", () => {
    expect(
      validateResumeDocumentUploadPayload({
        documentId: DOCUMENT_ID,
        clientId: CLIENT_ID,
      }),
    ).toEqual({ documentId: DOCUMENT_ID, clientId: CLIENT_ID });

    expect(
      validationError(() =>
        validateResumeDocumentUploadPayload({
          documentId: "bad",
          clientId: CLIENT_ID,
        }),
      ).message,
    ).toBe("Invalid document id.");

    expect(
      validateUpdateDocumentPayload({
        documentId: DOCUMENT_ID,
        title: "  Renamed  ",
      }).title,
    ).toBe("Renamed");

    expect(
      validateDocumentSearchQueryPayload({
        searchKey: "contract",
        processingStatus: "processing",
        pagination: { pageSize: 20 },
      }),
    ).toEqual({
      searchKey: "contract",
      processingStatus: "processing",
      pagination: { pageSize: 20 },
    });

    expect(
      validateHeartbeatSessionPayload({
        leaseEpoch: 1,
        clientId: CLIENT_ID,
        files: [
          {
            documentFileId: FILE_ID,
            status: "uploading",
            offsetBytes: 1024,
          },
        ],
      }),
    ).toMatchObject({ leaseEpoch: 1, clientId: CLIENT_ID });

    expect(
      validationError(() =>
        validateHeartbeatSessionPayload({
          leaseEpoch: 1,
          clientId: CLIENT_ID,
          files: [
            {
              documentFileId: FILE_ID,
              status: "not-a-status",
            },
          ],
        }),
      ).code,
    ).toBe(ERROR_CODES.VALIDATION);
  });

  it("validates TUS upload references", () => {
    const storageKey =
      "user/01a0651f-5613-77cf-ac1c-1e72d5f47772/documents/01a28e27-6ed1-754a-85ab-58366131b273/files/01a28e27-6fb1-777e-a205-837727b080ae/3e76c415-43a2-4ff2-89d3-d6cc86177383.pdf";
    const decoded = `ace-mock/${storageKey}/3e76c415-43a2-4ff2-89d3-d6cc86177383`;
    const uploadRef = `https://hvdqdwnymybvlculqlot.storage.supabase.co/storage/v1/upload/resumable/${Buffer.from(decoded).toString("base64url")}`;

    expect(() =>
      validateUploadReference({
        uploadRef,
        origin: "https://hvdqdwnymybvlculqlot.storage.supabase.co",
        bucket: "ace-mock",
        storageKey,
      }),
    ).not.toThrow();

    expect(
      validationError(() =>
        validateUploadReference({
          uploadRef: uploadRef.replace("/resumable/", "/resumable/sign/"),
          origin: "https://hvdqdwnymybvlculqlot.storage.supabase.co",
          bucket: "ace-mock",
          storageKey,
        }),
      ).message,
    ).toBe("Upload URL does not match the expected storage location.");

    const folderOnlyDecoded = `ace-mock/${storageKey.slice(
      0,
      storageKey.lastIndexOf("/"),
    )}/3e76c415-43a2-4ff2-89d3-d6cc86177383`;
    const folderOnlyRef = `https://hvdqdwnymybvlculqlot.storage.supabase.co/storage/v1/upload/resumable/${Buffer.from(folderOnlyDecoded).toString("base64url")}`;

    expect(() =>
      validateUploadReference({
        uploadRef: folderOnlyRef,
        origin: "https://hvdqdwnymybvlculqlot.storage.supabase.co",
        bucket: "ace-mock",
        storageKey,
      }),
    ).toThrow();
  });
});
