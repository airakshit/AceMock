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
} from "../src/inngest/functions/v1/preprocess-page/preprocessing";
import {
  V1_FN_VERSION,
  V1_PIPELINE_VERSION,
} from "../src/inngest/functions/v1/version";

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

/** White page with a large red block: must still be flattened to grayscale. */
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
    "renders one A4 page at 300 DPI as a grayscale JPEG",
    async () => {
      const pdf = buildPdf(1);
      const page = await preparePage(pdf, 0);

      expect(page.pageNumber).toBe(1);
      expect(page.contentType).toBe("image/jpeg");
      expect(page.width).toBe(2480);
      expect(page.height).toBe(3508);
      expect(page.pipelineVersion).toBe(PIPELINE_VERSION);

      const trace = page.preprocessing;
      expect(trace.pipelineVersion).toBe(PIPELINE_VERSION);
      expect(trace.sourceMime).toBe("application/pdf");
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
      });
      expect(trace.source.pdf!.widthPt).toBeCloseTo(595.28, 2);
      expect(trace.source.pdf!.heightPt).toBeCloseTo(841.89, 2);
      expect(trace.output).toEqual({ width: 2480, height: 3508 });
      expect(trace.encode).toMatchObject({
        format: "jpeg",
        quality: 90,
      });
      expect(trace.encode.bytes).toBe(page.buffer.length);

      const metadata = await sharp(page.buffer).metadata();
      expect(metadata.format).toBe("jpeg");
      expect(metadata.channels).toBe(1);
      expect(metadata.width).toBe(2480);
      expect(metadata.height).toBe(3508);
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
    "produces a deterministic grayscale JPEG for the same input",
    async () => {
      const jpeg = await makeRedMarkJpeg();

      const first = await preparePage(jpeg, 0);
      const second = await preparePage(jpeg, 0);

      expect(first.contentType).toBe("image/jpeg");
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
    "always outputs grayscale, even for a colour image",
    async () => {
      const page = await preparePage(await makeRedMarkJpeg(), 0);
      const metadata = await sharp(page.buffer).metadata();
      expect(metadata.channels).toBe(1);
    },
    TIMEOUT,
  );

  it.skipIf(!hasOrientationModel)(
    "straightens a rotated page using the model",
    async () => {
      const portrait = await makeTextJpeg();
      const sideways = await sharp(portrait)
        .rotate(90, { background: "#fff" })
        .jpeg({ quality: 92 })
        .toBuffer();

      const inputMeta = await sharp(sideways).metadata();
      expect(inputMeta.width!).toBeGreaterThan(inputMeta.height!);

      const page = await preparePage(sideways, 0);
      expect(page.height).toBeGreaterThan(page.width);

      expect(page.preprocessing.orientation.source).toBe("model");
      expect(page.preprocessing.orientation.applied).toBe(true);
      expect(page.preprocessing.orientation.angle).toBe(270);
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

describe("V1 version identity", () => {
  it("uses only V1 / 4 for the pipeline", () => {
    expect(V1_PIPELINE_VERSION).toBe("v1");
    expect(V1_FN_VERSION).toBe(4);
    expect(PIPELINE_VERSION).toBe(V1_PIPELINE_VERSION);
  });
});

describe("module contract", () => {
  it("has no PNG, WebP or trim path", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(
      new URL("../src/inngest/functions/v1/preprocess-page/preprocessing.ts", import.meta.url),
      "utf8",
    );

    expect(source).not.toContain(".png(");
    expect(source).not.toContain(".webp(");
    expect(source).not.toContain(".trim(");
    expect(source).toContain(".jpeg(");
  });
});


