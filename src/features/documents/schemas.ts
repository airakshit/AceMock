import { z } from "zod";

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB
const MAX_PDFS = 4;
const MAX_IMAGES = 20;
import {
  ALLOWED_FILE_TYPE_MESSAGE,
  EMPTY_FILE_MESSAGE,
  FILE_COUNT_MESSAGE,
  MAX_FILE_SIZE,
  MAX_FILE_SIZE_MESSAGE,
  MAX_IMAGES,
  MAX_PDFS,
  isAllowedDocumentMimeType,
  isPdfMimeType,
} from "./file-validation";

/**
 * One unified file schema — the form has a single dropzone where PDFs and
 * images coexist, so the allow-list lives on every File instead of in
 * separate pdf/image arrays.
 */
export const documentFileSchema = z.object({
  clientFileId: z.string().uuid(),

  file: z
    .instanceof(File)
    .refine(
      (file) => isAllowedDocumentMimeType(file.type),
      ALLOWED_FILE_TYPE_MESSAGE,
    )
    .refine((file) => file.size > 0, EMPTY_FILE_MESSAGE)
    .refine((file) => file.size <= MAX_FILE_SIZE, MAX_FILE_SIZE_MESSAGE),

  /**
   * File System Access handle captured on drag & drop / picker (Chromium
   * only). Lets a later session re-obtain the file WITHOUT storing any
   * bytes — absent on `<input type=file>` picks and non-Chromium browsers,
   * in which case the probe-verified re-select fallback is used.
   */
  fileHandle: z
    .custom<FileSystemFileHandle | null>(() => true)
    .nullable()
    .optional(),
});

export const documentFormSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1, "Title is required")
    .max(200, "Title must be 200 characters or less"),

  description: z
    .string()
    .trim()
    .max(2000, "Description must be 2000 characters or less")
    .optional(),

  files: z
    .array(documentFileSchema)
    .refine(
      (files) => {
        const pdfCount = files.filter((item) =>
          isPdfMimeType(item.file.type),
        ).length;
        // The refines above already reject anything that isn't a PDF or an
        // image, so the remainder of the list is images.
        const imageCount = files.length - pdfCount;
        return pdfCount <= MAX_PDFS && imageCount <= MAX_IMAGES;
      },
      FILE_COUNT_MESSAGE,
    ),
});

export type DocumentFileItem = z.infer<typeof documentFileSchema>;
export type DocumentFormData = z.infer<typeof documentFormSchema>;
