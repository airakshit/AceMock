import { z } from "zod";
import type { CreateDocumentActionPayload } from "../dto/payloads";
import {
  FILE_COUNT_MESSAGE,
  MAX_FILE_SIZE,
  MAX_IMAGES,
  MAX_PDFS,
  isImageMimeType,
  isPdfMimeType,
} from "../file-validation";
import { parseOrThrow } from "./parse";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const UUID_SCHEMA = z.uuid();

function isUuid(value: string): boolean {
  return UUID_SCHEMA.safeParse(value).success;
}

/**
 * Unicode-normalize (NFC), strip control characters, make the name a single
 * safe path segment (no path separators or `..`), cap at 255 characters.
 */
export function normalizeDocumentFileName(name: string): string {
  return name
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .replace(/[/\\]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 255);
}

const createDocumentFileSchema = z
  .object({
    clientFileId: z.string(),
    name: z.string(),
    size: z.number(),
    mimeType: z.string(),
    sha256: z.string(),
  })
  .strict();

export const createDocumentPayloadSchema = z
  .object({
    clientId: z.string(),
    title: z.string(),
    description: z.string().optional(),
    files: z.array(createDocumentFileSchema),
  })
  .strict()
  .superRefine((payload, ctx) => {
    const fail = (message: string) => {
      ctx.addIssue({ code: "custom", message });
    };

    if (payload.title.trim().length < 1 || payload.title.trim().length > 200) {
      fail("Title must be between 1 and 200 characters.");
      return;
    }

    if ((payload.description ?? "").length > 2000) {
      fail("Description must be 2000 characters or less.");
      return;
    }

    if (!isUuid(payload.clientId)) {
      fail("Invalid client id.");
      return;
    }

    if (payload.files.length === 0) {
      fail("No files to upload.");
      return;
    }

    const seenClientFileIds = new Set<string>();
    let pdfCount = 0;
    let imageCount = 0;

    for (const file of payload.files) {
      if (!isUuid(file.clientFileId)) {
        fail(`File "${file.name}" has an invalid clientFileId.`);
        return;
      }

      if (seenClientFileIds.has(file.clientFileId)) {
        fail(`Duplicate clientFileId: ${file.clientFileId}`);
        return;
      }
      seenClientFileIds.add(file.clientFileId);

      if (normalizeDocumentFileName(file.name).length === 0) {
        fail("File name is required.");
        return;
      }

      if (!SHA256_PATTERN.test(file.sha256)) {
        fail(`File "${file.name}" has an invalid sha256.`);
        return;
      }

      if (!Number.isInteger(file.size) || file.size <= 0) {
        fail(`File "${file.name}" is empty.`);
        return;
      }

      if (file.size > MAX_FILE_SIZE) {
        fail(`File "${file.name}" exceeds 50 MB.`);
        return;
      }

      if (isPdfMimeType(file.mimeType)) {
        pdfCount += 1;
        if (pdfCount > MAX_PDFS) {
          fail(FILE_COUNT_MESSAGE);
          return;
        }
      } else if (isImageMimeType(file.mimeType)) {
        imageCount += 1;
        if (imageCount > MAX_IMAGES) {
          fail(FILE_COUNT_MESSAGE);
          return;
        }
      } else {
        fail(`File "${file.name}" must be a PDF or image.`);
        return;
      }
    }
  })
  .transform((payload) => ({
    ...payload,
    title: payload.title.trim(),
    files: payload.files.map((file) => ({
      ...file,
      name: normalizeDocumentFileName(file.name),
    })),
  }));

export function validateCreateDocumentPayload(
  input: unknown,
): CreateDocumentActionPayload {
  return parseOrThrow(createDocumentPayloadSchema, input);
}
