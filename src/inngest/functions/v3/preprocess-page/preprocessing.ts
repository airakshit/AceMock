/**
 * OCR input preparation for physics / chemistry / math documents.
 *
 * Output: one PNG per page. No display copies — the original upload is shown
 * as-is. No PDF text-layer extraction: every page is rendered and OCR'd.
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
import { V3_PIPELINE_VERSION } from "../version";

export const PIPELINE_VERSION = V3_PIPELINE_VERSION;

/**
 * Orientation decision policy recorded in the preprocessing trace. Part of the
 * cache key so pages rendered under an older policy are re-rendered.
 */
export const ORIENTATION_POLICY = "model-first" as const;

const MAX_INPUT_PIXELS = 100_000_000; // decompression-bomb guard
export const MAX_PDF_PAGES = 100;
const PDF_DPI = 300;
const MAX_RENDER_PIXELS = 12_000_000; // caps oversized pages (A3, posters)
const OCR_LONG_EDGE = 3000; // photos: keeps subscripts >= ~12 px on a full A4 page
const MIN_LONG_EDGE = 1200;
const BLUR_MIN = 100; // variance of Laplacian; calibrate on real samples
const DIGITAL_WHITE_FRACTION = 0.3;
const PNG_COMPRESSION = 6;
const NORMALISE_LOWER = 1;
const NORMALISE_UPPER = 99;
const SHARPEN_SIGMA = 0.8;

const ALLOWED_IMAGE_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/tiff",
  "image/avif",
  "image/heic",
  "image/heif",
]);

export type PreprocessedPageKind = "digital" | "scanned" | "photo";
export type PageWarning = "low_resolution" | "blurry";

export interface FileInfo {
  mime: string;
  pageCount: number; // 1 for images
}

export interface OcrPage {
  pageNumber: number; // 1-based within the file
  kind: PreprocessedPageKind;
  buffer: Buffer; // PNG
  width: number;
  height: number;
  contentType: "image/png";
  isColour: boolean;
  blurScore: number | null;
  warnings: PageWarning[];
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
  /** EXIF tag angle, when present. */
  exifAngle?: 0 | 90 | 180 | 270;
  /** The model's own prediction, even when EXIF won. */
  modelAngle?: 0 | 90 | 180 | 270;
  /** The model's confidence for `modelAngle`. */
  modelConfidence?: number;
  /** True when the model overrode a disagreeing EXIF tag. */
  exifOverridden?: boolean;
}

export interface PreprocessPdfSource {
  /** Original PDF page size in points (1/72 inch). */
  widthPt: number;
  heightPt: number;
  dpi: number;
  /** Points-to-pixels scale actually used (may be reduced by the pixel cap). */
  scale: number;
  cappedAtMaxPixels: boolean;
  pureWhiteFraction: number;
  digitalWhiteThreshold: number;
}

export interface PreprocessImageSource {
  /** Stored pixel dimensions before any rotation. */
  decodedWidth: number;
  decodedHeight: number;
  /** Long-edge target; images are never enlarged past this. */
  longEdgeTarget: number;
  resizeApplied: boolean;
}

export interface PreprocessCleanup {
  grayscale: boolean;
  colourPreserved: boolean;
  flattenIllumination: boolean;
  normalise: { lower: number; upper: number } | null;
  sharpen: number | null;
}

/**
 * Structured preprocessing trace persisted with the page. It is deliberately
 * metadata-only (no buffers) so it can live in `extraction_steps.step_output`
 * and Inngest logs.
 */
export interface PreprocessDetails {
  pipelineVersion: string;
  /**
   * Orientation decision policy. Part of the cache key: rows written before the
   * model-over-EXIF change lack it and are re-rendered.
   */
  orientationPolicy: typeof ORIENTATION_POLICY;
  /** Real MIME sniffed from the bytes, not the declared upload type. */
  sourceMime: string;
  /** 0-based index inside the source file. */
  pageIndex: number;
  /** 1-based page number inside the source file. */
  pageNumber: number;
  kind: PreprocessedPageKind;
  orientation: PreprocessOrientation;
  source: {
    /** PDF: rendered pixels. Image: pixels after rotation, before resize. */
    width: number;
    height: number;
    pdf?: PreprocessPdfSource;
    image?: PreprocessImageSource;
  };
  output: { width: number; height: number };
  cleanup: PreprocessCleanup;
  quality: {
    blurScore: number | null;
    warnings: PageWarning[];
    lowResolutionThreshold: number;
    blurThreshold: number;
  };
  encode: {
    format: "png";
    compressionLevel: number;
    adaptiveFiltering: boolean;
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

  // 3. Render the page once, straight to raw pixels. No intermediate encode.
  const raw = await toRaw(
    rawSharp(await renderRaw(doc, index, width, height)).flatten({
      background: "#ffffff",
    }),
  );

  // 4. A vector render has a pure-white background; a scan never does.
  const whiteFraction = pureWhiteFraction(raw);
  const kind: PreprocessedPageKind =
    whiteFraction > DIGITAL_WHITE_FRACTION ? "digital" : "scanned";
  const isColour = isColourful(raw);

  // 5. Digital: grayscale only (or untouched colour). Scanned: photo cleanup.
  let prepared: Raw;
  let cleanup: PreprocessCleanup;
  if (kind === "digital") {
    if (isColour) {
      prepared = raw;
      cleanup = {
        grayscale: false,
        colourPreserved: true,
        flattenIllumination: false,
        normalise: null,
        sharpen: null,
      };
    } else {
      prepared = await toRaw(rawSharp(raw).grayscale());
      cleanup = {
        grayscale: true,
        colourPreserved: false,
        flattenIllumination: false,
        normalise: null,
        sharpen: null,
      };
    }
  } else {
    prepared = await cleanScan(raw, isColour);
    cleanup = {
      grayscale: !isColour,
      colourPreserved: isColour,
      flattenIllumination: true,
      normalise: { lower: NORMALISE_LOWER, upper: NORMALISE_UPPER },
      sharpen: SHARPEN_SIGMA,
    };
  }

  const png = await encodePng(prepared);
  const preprocessing: PreprocessDetails = {
    pipelineVersion: PIPELINE_VERSION,
    orientationPolicy: ORIENTATION_POLICY,
    sourceMime: "application/pdf",
    pageIndex: index,
    pageNumber: index + 1,
    kind,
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
        pureWhiteFraction: whiteFraction,
        digitalWhiteThreshold: DIGITAL_WHITE_FRACTION,
      },
    },
    output: { width: png.width, height: png.height },
    cleanup,
    quality: {
      blurScore: null,
      warnings: [],
      lowResolutionThreshold: MIN_LONG_EDGE,
      blurThreshold: BLUR_MIN,
    },
    encode: {
      format: "png",
      compressionLevel: PNG_COMPRESSION,
      adaptiveFiltering: true,
      bytes: png.buffer.length,
    },
  };
  return {
    pageNumber: index + 1,
    kind,
    ...png,
    isColour,
    blurScore: null,
    warnings: [],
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

  // Orientation is decided on the ORIGINAL bytes for JPEG/PNG/etc. (decoding
  // to raw pixels strips EXIF). For HEIC there is no EXIF tag: libheif already
  // applied the container's irot/imir, so the model reads the decoded pixels.
  const orientation = decoded.pixels
    ? await detectOrientationFromPixels(decoded.pixels)
    : await detectOrientation(input);

  const meta = await img.metadata();
  const decodedWidth = meta.width ?? 0;
  const decodedHeight = meta.height ?? 0;

  // Apply the detected rotation (if any) before colourspace/flatten/resize.
  const rotated = orientation.angle !== 0 ? img.rotate(orientation.angle) : img;
  const swapsAxes = orientation.angle % 180 !== 0;
  const rotatedWidth = swapsAxes ? decodedHeight : decodedWidth;
  const rotatedHeight = swapsAxes ? decodedWidth : decodedHeight;

  const raw = await toRaw(
    rotated.toColourspace("srgb").flatten({ background: "#ffffff" }).resize({
      width: OCR_LONG_EDGE,
      height: OCR_LONG_EDGE,
      fit: "inside",
      withoutEnlargement: true,
      kernel: sharp.kernel.lanczos3,
    }),
  );

  const warnings: PageWarning[] = [];
  if (Math.max(raw.width, raw.height) < MIN_LONG_EDGE) {
    warnings.push("low_resolution");
  }
  const blur = await blurScore(raw);
  if (blur < BLUR_MIN) warnings.push("blurry");

  const isColour = isColourful(raw);
  const png = await encodePng(await cleanScan(raw, isColour));

  const preprocessing: PreprocessDetails = {
    pipelineVersion: PIPELINE_VERSION,
    orientationPolicy: ORIENTATION_POLICY,
    sourceMime: mime,
    pageIndex: 0,
    pageNumber: 1,
    kind: "photo",
    orientation: {
      applied: orientation.angle !== 0,
      angle: orientation.angle,
      source: orientation.source,
      confidence: orientation.confidence,
      ...(orientation.exifAngle !== undefined && {
        exifAngle: orientation.exifAngle,
      }),
      ...(orientation.modelAngle !== undefined && {
        modelAngle: orientation.modelAngle,
      }),
      ...(orientation.modelConfidence !== undefined && {
        modelConfidence: orientation.modelConfidence,
      }),
      ...(orientation.exifOverridden !== undefined && {
        exifOverridden: orientation.exifOverridden,
      }),
    },
    source: {
      width: rotatedWidth,
      height: rotatedHeight,
      image: {
        decodedWidth,
        decodedHeight,
        longEdgeTarget: OCR_LONG_EDGE,
        resizeApplied:
          raw.width !== rotatedWidth || raw.height !== rotatedHeight,
      },
    },
    output: { width: png.width, height: png.height },
    cleanup: {
      grayscale: !isColour,
      colourPreserved: isColour,
      flattenIllumination: true,
      normalise: { lower: NORMALISE_LOWER, upper: NORMALISE_UPPER },
      sharpen: SHARPEN_SIGMA,
    },
    quality: {
      blurScore: blur,
      warnings,
      lowResolutionThreshold: MIN_LONG_EDGE,
      blurThreshold: BLUR_MIN,
    },
    encode: {
      format: "png",
      compressionLevel: PNG_COMPRESSION,
      adaptiveFiltering: true,
      bytes: png.buffer.length,
    },
  };

  return {
    pageNumber: 1,
    kind: "photo",
    ...png,
    isColour,
    blurScore: blur,
    warnings,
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
      // EXIF orientation is applied explicitly via .rotate() in prepareImage.
    }),
  };
}

/* ------------------------------------------------------------------ */
/* Cleanup (scans and photos only, never digital PDF renders)          */
/* ------------------------------------------------------------------ */

async function cleanScan(r: Raw, keepColour: boolean): Promise<Raw> {
  const base = keepColour ? r : await toRaw(rawSharp(r).grayscale());
  const flat = await flattenIllumination(base);
  return toRaw(
    rawSharp(flat)
      .normalise({ lower: NORMALISE_LOWER, upper: NORMALISE_UPPER })
      .sharpen({ sigma: SHARPEN_SIGMA }),
  );
}

/**
 * Divides by an estimate of the paper background, removing shadows and uneven
 * lighting without binarising. Two pipelines on purpose: sharp keeps only the
 * LAST resize() in a chain, so shrink-blur-enlarge cannot be one pipeline.
 */
async function flattenIllumination(r: Raw): Promise<Raw> {
  const sw = Math.max(1, Math.round(r.width / 8));
  const sh = Math.max(1, Math.round(r.height / 8));

  const small = await rawSharp(r)
    .grayscale()
    .resize(sw, sh, { fit: "fill" })
    .median(9) // removes text strokes at this scale, keeps the paper
    .blur(4)
    .extractChannel(0)
    .raw()
    .toBuffer();

  const bg = await sharp(small, {
    raw: { width: sw, height: sh, channels: 1 },
  })
    .resize(r.width, r.height, { fit: "fill" })
    .raw()
    .toBuffer();

  const out = Buffer.alloc(r.data.length);
  const c = r.channels;
  const alphaIndex = r.channels === 4 ? 3 : r.channels === 2 ? 1 : -1;

  for (let i = 0; i < r.data.length; i++) {
    // Alpha is opacity, not colour: never divide it by the background.
    if (alphaIndex !== -1 && i % c === alphaIndex) {
      out[i] = r.data[i];
      continue;
    }

    const v = (r.data[i] / Math.max(bg[(i / c) | 0], 1)) * 255;
    out[i] = v > 255 ? 255 : v;
  }
  return { ...r, data: out };
}

/* ------------------------------------------------------------------ */
/* Measurements                                                        */
/* ------------------------------------------------------------------ */

/** Variance of the Laplacian. Low = blurry. */
async function blurScore(r: Raw): Promise<number> {
  const stats = await rawSharp(r)
    .grayscale()
    .resize({ width: 1000, withoutEnlargement: true })
    .convolve({
      width: 3,
      height: 3,
      kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0],
      scale: 1,
      offset: 128,
    })
    .stats();
  return stats.channels[0].stdev ** 2;
}

/** True when colour carries meaning (red-ink answers, coloured graphs). */
function isColourful(r: Raw): boolean {
  if (r.channels < 3) return false;
  let coloured = 0;
  let sampled = 0;
  for (let i = 0; i + 2 < r.data.length; i += r.channels * 7) {
    const R = r.data[i];
    const G = r.data[i + 1];
    const B = r.data[i + 2];
    if (Math.max(R, G, B) - Math.min(R, G, B) > 70) coloured++; // tolerates warm light
    sampled++;
  }
  return sampled > 0 && coloured / sampled > 0.005;
}

/** Share of near-white pixels. Vector renders: high. Scans: near zero. */
function pureWhiteFraction(r: Raw): number {
  const n = Math.min(3, r.channels);
  let white = 0;
  let sampled = 0;
  for (let i = 0; i + n - 1 < r.data.length; i += r.channels * 5) {
    let isWhite = true;
    for (let k = 0; k < n; k++) {
      if (r.data[i + k] < 250) {
        isWhite = false;
        break;
      }
    }
    if (isWhite) white++;
    sampled++;
  }
  return sampled > 0 ? white / sampled : 0;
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

/** The only encode in the pipeline. PNG is deterministic for a given input. */
async function encodePng(r: Raw): Promise<{
  buffer: Buffer;
  width: number;
  height: number;
  contentType: "image/png";
}> {
  const { data, info } = await rawSharp(r)
    .png({ compressionLevel: PNG_COMPRESSION, adaptiveFiltering: true })
    .toBuffer({ resolveWithObject: true });
  return {
    buffer: data,
    width: info.width,
    height: info.height,
    contentType: "image/png",
  };
}
