/**
 * Document file limits and fast, client-side validation.
 *
 * These checks run the moment files are picked/dropped so the user gets
 * immediate feedback. The server repeats every one of them — this module is
 * only a UX shortcut, never a security boundary.
 */

export const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB
export const MAX_PDFS = 2;
export const MAX_IMAGES = 10;

const PDF_MIME_TYPE = "application/pdf";

export const ALLOWED_FILE_TYPE_MESSAGE = "Only PDF and image files are allowed";
export const EMPTY_FILE_MESSAGE = "File is empty";
export const MAX_FILE_SIZE_MESSAGE = "Each file must be smaller than 50 MB";
export const FILE_COUNT_MESSAGE = `You can upload at most ${MAX_PDFS} PDFs and ${MAX_IMAGES} images`;

export function isPdfMimeType(mimeType: string): boolean {
  return mimeType === PDF_MIME_TYPE;
}

export function isImageMimeType(mimeType: string): boolean {
  return mimeType.startsWith("image/");
}

export function isAllowedDocumentMimeType(mimeType: string): boolean {
  return isPdfMimeType(mimeType) || isImageMimeType(mimeType);
}

/**
 * Returns a user-facing error for one file, or null when the file is
 * acceptable in isolation (count limits are checked separately).
 */
export function validateSingleFile(file: File): string | null {
  if (file.size === 0) {
    return `"${file.name}" is empty and cannot be uploaded.`;
  }

  if (!isAllowedDocumentMimeType(file.type)) {
    return `"${file.name}" is not a PDF or image.`;
  }

  if (file.size > MAX_FILE_SIZE) {
    return `"${file.name}" is larger than 50 MB.`;
  }

  return null;
}

export interface FileSelectionValidation {
  /** Indexes (into the incoming array) that may be added. */
  acceptedIndexes: number[];
  /** Deduplicated, user-facing errors for rejected files. */
  errors: string[];
}

/**
 * Validates a fresh selection against the files already in the dropzone.
 * Checks, in order: empty file, type allow-list, size and per-type count.
 * Rejected files are reported; accepted files keep their original order.
 */
export function validateFileSelection(
  existingFiles: readonly File[],
  incomingFiles: readonly File[],
): FileSelectionValidation {
  let pdfCount = existingFiles.filter((file) =>
    isPdfMimeType(file.type),
  ).length;
  let imageCount = existingFiles.filter((file) =>
    isImageMimeType(file.type),
  ).length;

  const acceptedIndexes: number[] = [];
  const errors: string[] = [];

  incomingFiles.forEach((file, index) => {
    const singleFileError = validateSingleFile(file);
    if (singleFileError) {
      errors.push(singleFileError);
      return;
    }

    if (isPdfMimeType(file.type)) {
      if (pdfCount >= MAX_PDFS) {
        errors.push(FILE_COUNT_MESSAGE);
        return;
      }
      pdfCount += 1;
    } else {
      if (imageCount >= MAX_IMAGES) {
        errors.push(FILE_COUNT_MESSAGE);
        return;
      }
      imageCount += 1;
    }

    acceptedIndexes.push(index);
  });

  return {
    acceptedIndexes,
    errors: Array.from(new Set(errors)),
  };
}
