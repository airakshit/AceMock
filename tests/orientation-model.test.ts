import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { detectOrientation } from "../src/lib/page-orientation/model";

const MODEL_PATH = path.resolve(
  process.cwd(),
  "models/orientation/pp-lcnet_x1_0_doc_ori.onnx",
);
const hasModel = fs.existsSync(MODEL_PATH);

async function makeTextPage(): Promise<Buffer> {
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
  return sharp(Buffer.from(svg)).png().toBuffer();
}

describe.skipIf(!hasModel)("PP-LCNet orientation model", () => {
  it("maps 0/90/180/270 clockwise page rotations to correction angles", async () => {
    const base = await makeTextPage();

    // sharp.rotate() is clockwise. Correction must undo it.
    const cases: Array<[0 | 90 | 180 | 270, 0 | 90 | 180 | 270]> = [
      [0, 0],
      [90, 270],
      [180, 180],
      [270, 90],
    ];

    for (const [rotation, expectedAngle] of cases) {
      const rotated = await sharp(base)
        .rotate(rotation, { background: "#fff" })
        .png()
        .toBuffer();

      const result = await detectOrientation(rotated);
      expect(result.source).toBe("model");
      expect(result.angle).toBe(expectedAngle);
      expect(result.confidence).toBeGreaterThan(0.7);
    }
  }, 60_000);
});
