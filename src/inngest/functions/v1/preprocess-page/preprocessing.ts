/**
 * OCR input preparation for physics / chemistry / math documents.
 *
 * Output: one grayscale JPEG per page. No display copies â€” the original upload
 * is shown as-is. No PDF text-layer extraction: every page is rendered and
 * OCR'd.
 *
 * One page per call: `inspectFile()` counts pages without rendering,
 * `preparePage()` prepares exactly one page.
 */
import sharp from "sharp";
import { PDFiumLibrary } from "@hyzyla/pdfium";
import { fileTypeFromBuffer } from "file-type";
import {
  detectOrientation,
  detectOrientationFromPixels,
  type OrientationInputPixels,
  type OrientationResult,
} from "@/lib/page-orientation";
import { V1_PIPELINE_VERSION } from "../version";

export const PIPELINE_VERSION = V1_PIPELINE_VERSION;

const MAX_INPUT_PIXELS = 100_000_000; // decompression-bomb guard
export const MAX_PDF_PAGES = 100;
const PDF_DPI = 300;
const MAX_RENDER_PIXELS = 12_000_000; // caps oversized pages (A3, posters)
const OCR_LONG_EDGE = 3000; // photos: keeps subscripts >= ~12 px on a full A4 page
/** JPEG is the only output format; grayscale keeps OCR pages small. */
const JPEG_QUALITY = 90;

const ALLOWED_IMAGE_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/tiff",
  "image/avif",
  "image/heic",
  "image/heif",
]);

export interface FileInfo {
  mime: string;
  pageCount: number; // 1 for images
}

export interface OcrPage {
  pageNumber: number; // 1-based within the file
  buffer: Buffer; // JPEG (grayscale)
  width: number;
  height: number;
  contentType: "image/jpeg";
  pipelineVersion: string;
  /** Full, JSON-safe record of everything preprocessing did to this page. */
  preprocessing: PreprocessDetails;
}

/** Where the rotation came from. `none` means the page needed no rotation. */
export interface PreprocessOrientation {
  applied: boolean;
  angle: 0 | 90 | 180 | 270;
  source: OrientationResult["source"] | "none";
  confidence: number;
}

export interface PreprocessPdfSource {
  /** Original PDF page size in points (1/72 inch). */
  widthPt: number;
  heightPt: number;
  dpi: number;
  /** Points-to-pixels scale actually used (may be reduced by the pixel cap). */
  scale: number;
  cappedAtMaxPixels: boolean;
}

export interface PreprocessImageSource {
  /** Stored pixel dimensions before any rotation. */
  decodedWidth: number;
  decodedHeight: number;
  /** Long-edge target; images are never enlarged past this. */
  longEdgeTarget: number;
  resizeApplied: boolean;
}

/**
 * Structured preprocessing trace persisted with the page. It is deliberately
 * metadata-only (no buffers) so it can live in `extraction_steps.step_output`
 * and Inngest logs.
 */
export interface PreprocessDetails {
  pipelineVersion: string;
  /** Real MIME sniffed from the bytes, not the declared upload type. */
  sourceMime: string;
  /** 0-based index inside the source file. */
  pageIndex: number;
  /** 1-based page number inside the source file. */
  pageNumber: number;
  orientation: PreprocessOrientation;
  source: {
    /** PDF: rendered pixels. Image: pixels after rotation, before resize. */
    width: number;
    height: number;
    pdf?: PreprocessPdfSource;
    image?: PreprocessImageSource;
  };
  output: { width: number; height: number };
  encode: {
    format: "jpeg";
    quality: number;
    bytes: number;
  };
}

type Raw = {
  data: Buffer;
  width: number;
  height: number;
  channels: 1 | 2 | 3 | 4;
};

type PdfDoc = Awaited<ReturnType<PDFiumLibrary["loadDocument"]>>;

export class UnsupportedFileError extends Error {}

/** The instance type returned by the sharp factory (esModuleInterop-safe). */
type SharpInstance = ReturnType<typeof sharp>;

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/** Inspect step: real type and page count. Renders nothing. */
export async function inspectFile(file: Buffer): Promise<FileInfo> {
  const mime = await sniffMime(file);
  if (mime !== "application/pdf") return { mime, pageCount: 1 };

  return withPdf(file, (doc) => {
    const pageCount = doc.getPageCount();
    if (pageCount < 1) throw new UnsupportedFileError("PDF has no pages");
    if (pageCount > MAX_PDF_PAGES) {
      throw new UnsupportedFileError(
        `PDF has ${pageCount} pages; the limit is ${MAX_PDF_PAGES}`,
      );
    }
    return { mime, pageCount };
  });
}

/** Page step: prepares exactly one page. pageIndex is 0-based; images accept only 0. */
export async function preparePage(
  file: Buffer,
  pageIndex: number,
): Promise<OcrPage> {
  const mime = await sniffMime(file);

  if (mime !== "application/pdf") {
    if (pageIndex !== 0) {
      throw new RangeError(`Images have one page; got page index ${pageIndex}`);
    }
    return prepareImage(file, mime);
  }

  return withPdf(file, (doc) => {
    const pageCount = doc.getPageCount();
    if (pageCount < 1) throw new UnsupportedFileError("PDF has no pages");
    if (
      !Number.isInteger(pageIndex) ||
      pageIndex < 0 ||
      pageIndex >= pageCount
    ) {
      throw new RangeError(
        `Page index ${pageIndex} is outside 0..${pageCount - 1}`,
      );
    }
    return preparePdfPage(doc, pageIndex);
  });
}

export async function sniffMime(buf: Buffer): Promise<string> {
  const type = await fileTypeFromBuffer(buf);
  if (!type) throw new UnsupportedFileError("Unrecognised file type");
  if (type.mime !== "application/pdf" && !ALLOWED_IMAGE_MIME.has(type.mime)) {
    throw new UnsupportedFileError(`Unsupported file type: ${type.mime}`);
  }
  return type.mime;
}

/* ------------------------------------------------------------------ */
/* PDF                                                                 */
/* ------------------------------------------------------------------ */

/** Opens the PDF, runs fn, and always releases WASM memory. */
async function withPdf<T>(
  pdf: Buffer,
  fn: (doc: PdfDoc) => T | Promise<T>,
): Promise<T> {
  const library = await getPdfium();
  const doc = await library.loadDocument(new Uint8Array(pdf)).catch(() => {
    throw new UnsupportedFileError(
      "Could not open this PDF. It may be password-protected or damaged.",
    );
  });
  try {
    return await fn(doc);
  } finally {
    doc.destroy();
  }
}

async function preparePdfPage(doc: PdfDoc, index: number): Promise<OcrPage> {
  // 1. Page size in points (1/72 inch). This is a metadata read, not a render.
  const { originalWidth, originalHeight } = doc
    .getPage(index)
    .getOriginalSize();

  if (!(originalWidth > 0) || !(originalHeight > 0)) {
    throw new Error(`PDF page ${index + 1} has an invalid size`);
  }

  // 2. 300 DPI, reduced so the page stays at or under 12 MP.
  const scale = Math.min(
    PDF_DPI / 72,
    Math.sqrt(MAX_RENDER_PIXELS / (originalWidth * originalHeight)),
  );
  const width = Math.max(1, Math.round(originalWidth * scale));
  const height = Math.max(1, Math.round(originalHeight * scale));

  // 3. Render the page once, straight to raw pixels. Nothing else is applied:
  //    flatten transparency onto white and convert to grayscale.
  const prepared = await toRaw(
    rawSharp(await renderRaw(doc, index, width, height))
      .flatten({ background: "#ffffff" })
      .grayscale(),
  );

  const jpeg = await encodeJpeg(prepared);
  const preprocessing: PreprocessDetails = {
    pipelineVersion: PIPELINE_VERSION,
    sourceMime: "application/pdf",
    pageIndex: index,
    pageNumber: index + 1,
    orientation: {
      applied: false,
      angle: 0,
      source: "none",
      confidence: 0,
    },
    source: {
      width,
      height,
      pdf: {
        widthPt: originalWidth,
        heightPt: originalHeight,
        dpi: PDF_DPI,
        scale,
        cappedAtMaxPixels: scale < PDF_DPI / 72,
      },
    },
    output: { width: jpeg.width, height: jpeg.height },
    encode: {
      format: "jpeg",
      quality: JPEG_QUALITY,
      bytes: jpeg.buffer.length,
    },
  };
  return {
    pageNumber: index + 1,
    ...jpeg,
    pipelineVersion: PIPELINE_VERSION,
    preprocessing,
  };
}

/** Renders one page to raw RGBA, copied out of WASM memory. */
async function renderRaw(
  doc: PdfDoc,
  index: number,
  width: number,
  height: number,
): Promise<Raw> {
  const holder: { r?: Raw } = {};
  await doc.getPage(index).render({
    scale: 1,
    width,
    height,
    render: async (o) => {
      holder.r = {
        data: Buffer.from(o.data),
        width: o.width,
        height: o.height,
        channels: 4,
      };
      return o.data;
    },
  });
  if (!holder.r) throw new Error(`PDF page ${index + 1} did not render`);
  return holder.r;
}

/* ------------------------------------------------------------------ */
/* Image                                                               */
/* ------------------------------------------------------------------ */

async function prepareImage(input: Buffer, mime: string): Promise<OcrPage> {
  // Decode exactly once. HEIC/HEIF has to go through `heic-decode` (libheif)
  // because the local sharp/libvips build cannot decode HEVC; that path also
  // returns the raw pixels, so the model can read them directly.
  const decoded = await decodeImage(input, mime);
  const img = decoded.img;

  // Orientation is decided by the model on the original bytes for
  // JPEG/PNG/etc. For HEIC the model reads the decoded pixels directly.
  const orientation = decoded.pixels
    ? await detectOrientationFromPixels(decoded.pixels)
    : await detectOrientation(input);

  const meta = await img.metadata();
  const decodedWidth = meta.width ?? 0;
  const decodedHeight = meta.height ?? 0;

  // Apply the detected rotation (if any), flatten transparency onto white,
  // convert to grayscale and cap the long edge. Nothing else is applied.
  const rotated = orientation.angle !== 0 ? img.rotate(orientation.angle) : img;
  const swapsAxes = orientation.angle % 180 !== 0;
  const rotatedWidth = swapsAxes ? decodedHeight : decodedWidth;
  const rotatedHeight = swapsAxes ? decodedWidth : decodedHeight;

  const prepared = await toRaw(
    rotated.flatten({ background: "#ffffff" }).grayscale().resize({
      width: OCR_LONG_EDGE,
      height: OCR_LONG_EDGE,
      fit: "inside",
      withoutEnlargement: true,
      kernel: sharp.kernel.lanczos3,
    }),
  );

  const jpeg = await encodeJpeg(prepared);

  const preprocessing: PreprocessDetails = {
    pipelineVersion: PIPELINE_VERSION,
    sourceMime: mime,
    pageIndex: 0,
    pageNumber: 1,
    orientation: {
      applied: orientation.angle !== 0,
      angle: orientation.angle,
      source: orientation.source,
      confidence: orientation.confidence,
    },
    source: {
      width: rotatedWidth,
      height: rotatedHeight,
      image: {
        decodedWidth,
        decodedHeight,
        longEdgeTarget: OCR_LONG_EDGE,
        resizeApplied:
          prepared.width !== rotatedWidth || prepared.height !== rotatedHeight,
      },
    },
    output: { width: jpeg.width, height: jpeg.height },
    encode: {
      format: "jpeg",
      quality: JPEG_QUALITY,
      bytes: jpeg.buffer.length,
    },
  };

  return {
    pageNumber: 1,
    ...jpeg,
    pipelineVersion: PIPELINE_VERSION,
    preprocessing,
  };
}

interface DecodedImage {
  img: SharpInstance;
  /** Present for HEIC/HEIF, which we decode ourselves to RGBA pixels. */
  pixels?: OrientationInputPixels;
}

async function decodeImage(buf: Buffer, mime: string): Promise<DecodedImage> {
  if (mime === "image/heic" || mime === "image/heif") {
    const { default: decode } = await import("heic-decode");
    const { width, height, data } = await decode({ buffer: buf });
    if (width * height > MAX_INPUT_PIXELS) {
      throw new UnsupportedFileError("Image is too large");
    }
    const pixels: OrientationInputPixels = {
      data,
      width,
      height,
      channels: 4,
    };
    return {
      img: sharp(Buffer.from(data), { raw: { width, height, channels: 4 } }),
      pixels,
    };
  }
  return {
    img: sharp(buf, {
      limitInputPixels: MAX_INPUT_PIXELS,
      failOn: "error",
      // Rotation is applied per the model's decision via .rotate() in
      // prepareImage; sharp does not auto-orient.
    }),
  };
}

/* ------------------------------------------------------------------ */
/* Plumbing                                                            */
/* ------------------------------------------------------------------ */

let pdfiumPromise: Promise<PDFiumLibrary> | null = null;
function getPdfium(): Promise<PDFiumLibrary> {
  pdfiumPromise ??= PDFiumLibrary.init().catch((error: unknown) => {
    // Do not cache a failed init in a long-lived process; the next call retries.
    pdfiumPromise = null;
    throw error;
  });
  return pdfiumPromise;
}

function rawSharp(r: Raw): SharpInstance {
  return sharp(r.data, {
    raw: { width: r.width, height: r.height, channels: r.channels },
  });
}

/** Materialises a pipeline so width/height are the REAL output dimensions. */
async function toRaw(s: SharpInstance): Promise<Raw> {
  const { data, info } = await s.raw().toBuffer({ resolveWithObject: true });
  return {
    data,
    width: info.width,
    height: info.height,
    channels: info.channels as Raw["channels"],
  };
}

/** The only encode in the pipeline: grayscale JPEG. */
async function encodeJpeg(r: Raw): Promise<{
  buffer: Buffer;
  width: number;
  height: number;
  contentType: "image/jpeg";
}> {
  const { data, info } = await rawSharp(r)
    .toColourspace("b-w")
    .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });
  return {
    buffer: data,
    width: info.width,
    height: info.height,
    contentType: "image/jpeg",
  };
}



