import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import {
  inspectFile,
  MAX_PDF_PAGES,
  PIPELINE_VERSION,
  preparePage,
  sniffMime,
  UnsupportedFileError,
} from "../src/inngest/functions/v3/preprocess-page/preprocessing";
import {
  V3_FN_VERSION,
  V3_PIPELINE_VERSION,
} from "../src/inngest/functions/v3/version";

const TIMEOUT = 60_000;

const ORIENTATION_MODEL_PATH = path.resolve(
  process.cwd(),
  "models/orientation/pp-lcnet_x1_0_doc_ori.onnx",
);
const hasOrientationModel = fs.existsSync(ORIENTATION_MODEL_PATH);

/** Portrait page with printed-looking text lines, for orientation detection. */
async function makeTextJpeg(): Promise<Buffer> {
  const lines = [
    "CHAPTER 3",
    "Quadratic Equations",
    "1. Solve x^2 - 5x + 6 = 0.",
    "A. x = 2, 3",
    "B. x = -2, -3",
    "C. x = 1, 6",
    "D. x = -1, -6",
    "2. The roots of x^2 + 4x + 4 are",
    "A. real and equal",
    "B. real and distinct",
    "C. imaginary",
    "D. none of these",
  ];
  const svgLines = lines
    .map(
      (t, i) =>
        `<text x="${60 + (i % 5 === 0 ? 0 : 30)}" y="${120 + i * 80}" font-family="Arial, Helvetica, sans-serif" font-size="40" fill="#111">${t}</text>`,
    )
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1100"><rect width="100%" height="100%" fill="#fff"/>${svgLines}</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
}

/** White page with black horizontal strokes: high Laplacian variance. */
async function makePatternJpeg(width: number, height: number): Promise<Buffer> {
  const channels = 3;
  const data = Buffer.alloc(width * height * channels, 255);

  for (let y = 0; y < height; y += 20) {
    const start = y * width * channels;
    data.fill(0, start, start + width * channels);
  }

  return sharp(data, { raw: { width, height, channels } })
    .jpeg({ quality: 90 })
    .toBuffer();
}

/** White page with a large red block: colour must survive. */
async function makeRedMarkJpeg(): Promise<Buffer> {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="2400" height="1600">
      <rect width="100%" height="100%" fill="white"/>
      <rect x="200" y="300" width="1600" height="400" fill="red"/>
      <rect x="200" y="900" width="1200" height="300" fill="#cc0000"/>
    </svg>
  `;
  return sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
}

/** Solid white page: zero Laplacian variance -> blurry warning. */
async function makeSolidJpeg(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 255, g: 255, b: 255 },
    },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
}

/**
 * Builds a real, minimal PDF. The xref offsets are computed from the actual
 * byte positions, so PDFium opens it normally.
 */
function buildPdf(
  pageCount: number,
  content = "BT /F1 24 Tf 72 720 Td (Hello) Tj ET",
): Buffer {
  const fontId = 3 + pageCount * 2;
  const objects: string[] = [];

  const pageIds = Array.from({ length: pageCount }, (_, i) => 3 + i);
  const contentIds = Array.from(
    { length: pageCount },
    (_, i) => 3 + pageCount + i,
  );

  objects[0] =
    `<< /Type /Catalog /Pages 2 0 R >>`;
  objects[1] =
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageCount} >>`;

  for (let i = 0; i < pageCount; i++) {
    objects[2 + i] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] ` +
      `/Contents ${contentIds[i]} 0 R ` +
      `/Resources << /Font << /F1 ${fontId} 0 R >> >> >>`;
  }

  for (let i = 0; i < pageCount; i++) {
    objects[2 + pageCount + i] =
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  }

  objects[2 + pageCount * 2] =
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`;

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];

  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }

  const xrefStart = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;

  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }

  pdf +=
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n` +
    `startxref\n${xrefStart}\n%%EOF\n`;

  return Buffer.from(pdf, "latin1");
}

describe("inspectFile", () => {
  it(
    "reports a PDF page count without rendering",
    async () => {
      const info = await inspectFile(buildPdf(40));
      expect(info.mime).toBe("application/pdf");
      expect(info.pageCount).toBe(40);
    },
    TIMEOUT,
  );

  it("treats a standalone image as one page", async () => {
    const info = await inspectFile(await makePatternJpeg(1600, 1200));
    expect(info.mime).toBe("image/jpeg");
    expect(info.pageCount).toBe(1);
  });

  it(
    "rejects a PDF over MAX_PDF_PAGES",
    async () => {
      await expect(inspectFile(buildPdf(MAX_PDF_PAGES + 1))).rejects.toThrow(
        UnsupportedFileError,
      );
    },
    TIMEOUT,
  );

  it("detects the real type regardless of the file name", async () => {
    // A ".jpg" that is really a PDF must be sniffed as a PDF.
    expect(await sniffMime(buildPdf(1))).toBe("application/pdf");
  });

  it("rejects unrecognised bytes", async () => {
    await expect(
      inspectFile(Buffer.from("this is not a document")),
    ).rejects.toThrow(UnsupportedFileError);
  });
});

describe("preparePage - PDF", () => {
  it(
    "renders one A4 digital page at 300 DPI as a PNG",
    async () => {
      const pdf = buildPdf(1);
      const page = await preparePage(pdf, 0);

      expect(page.pageNumber).toBe(1);
      expect(page.kind).toBe("digital");
      expect(page.contentType).toBe("image/png");
      expect(page.width).toBe(2480);
      expect(page.height).toBe(3508);
      expect(page.isColour).toBe(false);
      expect(page.blurScore).toBeNull();
      expect(page.warnings).toEqual([]);
      expect(page.pipelineVersion).toBe(PIPELINE_VERSION);

      const trace = page.preprocessing;
      expect(trace.pipelineVersion).toBe(PIPELINE_VERSION);
      expect(trace.sourceMime).toBe("application/pdf");
      expect(trace.kind).toBe("digital");
      expect(trace.orientation).toEqual({
        applied: false,
        angle: 0,
        source: "none",
        confidence: 0,
      });
      expect(trace.source.width).toBe(2480);
      expect(trace.source.height).toBe(3508);
      expect(trace.source.pdf).toMatchObject({
        dpi: 300,
        cappedAtMaxPixels: false,
        digitalWhiteThreshold: 0.3,
      });
      expect(trace.source.pdf!.widthPt).toBeCloseTo(595.28, 2);
      expect(trace.source.pdf!.heightPt).toBeCloseTo(841.89, 2);
      expect(trace.source.pdf!.pureWhiteFraction).toBeGreaterThan(0.3);
      expect(trace.output).toEqual({ width: 2480, height: 3508 });
      expect(trace.cleanup).toEqual({
        grayscale: true,
        colourPreserved: false,
        flattenIllumination: false,
        normalise: null,
        sharpen: null,
      });
      expect(trace.quality).toMatchObject({
        blurScore: null,
        warnings: [],
        lowResolutionThreshold: 1200,
        blurThreshold: 100,
      });
      expect(trace.encode).toMatchObject({
        format: "png",
        compressionLevel: 6,
        adaptiveFiltering: true,
      });
      expect(trace.encode.bytes).toBe(page.buffer.length);

      const metadata = await sharp(page.buffer).metadata();
      expect(metadata.format).toBe("png");
      expect(metadata.width).toBe(2480);
      expect(metadata.height).toBe(3508);
    },
    TIMEOUT,
  );

  it(
    "classifies a non-white rendered page as scanned",
    async () => {
      // A full-page grey fill has no pure-white pixels, so it must take the
      // scan cleanup path instead of the digital-page path.
      const page = await preparePage(
        buildPdf(1, "0.9 g 0 0 595.28 841.89 re f"),
        0,
      );
      expect(page.kind).toBe("scanned");
    },
    TIMEOUT,
  );

  it(
    "rejects an out-of-range page index",
    async () => {
      await expect(preparePage(buildPdf(2), 2)).rejects.toThrow(RangeError);
      await expect(preparePage(buildPdf(2), -1)).rejects.toThrow(RangeError);
    },
    TIMEOUT,
  );

  it(
    "stays usable after a rejected page (PDFium is released)",
    async () => {
      await expect(preparePage(buildPdf(1), 5)).rejects.toThrow(RangeError);
      const page = await preparePage(buildPdf(1), 0);
      expect(page.kind).toBe("digital");
      expect(page.width).toBeGreaterThan(0);
    },
    TIMEOUT,
  );

  it(
    "rejects damaged PDF bytes with a clear error",
    async () => {
      const damaged = Buffer.concat([
        Buffer.from("%PDF-1.7\n"),
        Buffer.from("this is not a valid pdf body"),
      ]);
      await expect(preparePage(damaged, 0)).rejects.toThrow(
        UnsupportedFileError,
      );
    },
    TIMEOUT,
  );
});

describe("preparePage - image", () => {
  it(
    "produces a deterministic PNG for the same input",
    async () => {
      const jpeg = await makeRedMarkJpeg();

      const first = await preparePage(jpeg, 0);
      const second = await preparePage(jpeg, 0);

      expect(first.contentType).toBe("image/png");
      expect(first.kind).toBe("photo");
      expect(first.buffer.equals(second.buffer)).toBe(true);
      expect(first.width).toBe(second.width);
      expect(first.height).toBe(second.height);
    },
    TIMEOUT,
  );

  it(
    "caps the long edge at 3000 px and keeps the aspect ratio",
    async () => {
      const page = await preparePage(await makePatternJpeg(4000, 2000), 0);
      expect(Math.max(page.width, page.height)).toBeLessThanOrEqual(3000);
      expect(page.width / page.height).toBeCloseTo(2, 1);
    },
    TIMEOUT,
  );

  it(
    "keeps colour when red marks carry meaning",
    async () => {
      const page = await preparePage(await makeRedMarkJpeg(), 0);
      expect(page.isColour).toBe(true);

      const metadata = await sharp(page.buffer).metadata();
      expect(metadata.channels).toBeGreaterThanOrEqual(3);
    },
    TIMEOUT,
  );

  it(
    "applies EXIF orientation 6 before resizing",
    async () => {
      const landscape = await sharp(await makePatternJpeg(2000, 1000))
        .withMetadata({ orientation: 6 })
        .jpeg({ quality: 90 })
        .toBuffer();

      const page = await preparePage(landscape, 0);
      // Orientation 6 means "rotate 90° clockwise": landscape -> portrait.
      expect(page.height).toBeGreaterThan(page.width);

      expect(page.preprocessing.orientation).toMatchObject({
        applied: true,
        angle: 90,
        source: "exif",
        confidence: 1,
        exifAngle: 90,
      });
      // The model predicted 0° but below the 0.7 override threshold, so EXIF won.
      expect(page.preprocessing.orientation.modelAngle).toBe(0);
      expect(page.preprocessing.orientation.modelConfidence).toBeLessThan(0.7);
      expect(page.preprocessing.source.image).toMatchObject({
        decodedWidth: 2000,
        decodedHeight: 1000,
        longEdgeTarget: 3000,
      });
      expect(page.preprocessing.cleanup).toMatchObject({
        flattenIllumination: true,
        normalise: { lower: 1, upper: 99 },
        sharpen: 0.8,
      });
    },
    TIMEOUT,
  );

  it.skipIf(!hasOrientationModel)(
    "straightens a 90°-rotated page with no EXIF tag using the model",
    async () => {
      const portrait = await makeTextJpeg();
      // sharpen.rotate(90) is clockwise; no EXIF tag is written.
      const sideways = await sharp(portrait)
        .rotate(90, { background: "#fff" })
        .jpeg({ quality: 92 })
        .toBuffer();

      const inputMeta = await sharp(sideways).metadata();
      expect(inputMeta.width!).toBeGreaterThan(inputMeta.height!);

      const page = await preparePage(sideways, 0);
      // The model must rotate it back: landscape -> portrait.
      expect(page.height).toBeGreaterThan(page.width);

      expect(page.preprocessing.orientation.source).toBe("model");
      expect(page.preprocessing.orientation.applied).toBe(true);
      expect(page.preprocessing.orientation.angle).toBe(270);
      expect(page.preprocessing.orientation.confidence).toBeGreaterThan(0.7);
    },
    TIMEOUT,
  );

  it(
    "warns low_resolution for an 800 px photo",
    async () => {
      const page = await preparePage(await makePatternJpeg(800, 600), 0);
      expect(page.warnings).toContain("low_resolution");
      expect(Math.max(page.width, page.height)).toBe(800);
    },
    TIMEOUT,
  );

  it(
    "warns blurry for a flat image",
    async () => {
      const page = await preparePage(await makeSolidJpeg(1600, 1200), 0);
      expect(page.warnings).toContain("blurry");
      expect(page.blurScore).not.toBeNull();
      expect(page.blurScore!).toBeLessThan(100);
    },
    TIMEOUT,
  );

  it(
    "rejects page index 1 on an image",
    async () => {
      await expect(
        preparePage(await makePatternJpeg(1600, 1200), 1),
      ).rejects.toThrow(RangeError);
    },
    TIMEOUT,
  );
});

describe("v3 version identity", () => {
  it("uses only v3 / 3 for the pipeline", () => {
    expect(V3_PIPELINE_VERSION).toBe("v3");
    expect(V3_FN_VERSION).toBe(3);
    expect(PIPELINE_VERSION).toBe(V3_PIPELINE_VERSION);
  });
});

describe("module contract", () => {
  it("has no WebP, trim or JPEG encode path", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(
      new URL("../src/inngest/functions/v3/preprocess-page/preprocessing.ts", import.meta.url),
      "utf8",
    );

    expect(source).not.toContain(".webp(");
    expect(source).not.toContain(".trim(");
    expect(source).not.toContain(".jpeg(");
    expect(source).not.toContain("lossless");
  });
});
