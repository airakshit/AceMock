import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { detectOrientation } from "../src/lib/page-orientation/model";

/**
 * EXIF Orientation is an authoritative hint for phone/scanner photos. Only the
 * four pure rotations are handled; the four mirrored variants (2, 4, 5, 7)
 * require a flip that this pipeline does not perform, so they fall through to
 * the model instead of being silently mis-rotated.
 */

async function markerJpeg(): Promise<Buffer> {
  const width = 300;
  const height = 100;
  const data = Buffer.alloc(width * height * 3, 255);
  // A black square in the stored top-left corner, so any flip/rotation is
  // visible in the resulting geometry.
  for (let y = 0; y < 30; y++) {
    for (let x = 0; x < 30; x++) {
      const i = (y * width + x) * 3;
      data[i] = 0;
      data[i + 1] = 0;
      data[i + 2] = 0;
    }
  }
  return sharp(data, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 100 })
    .toBuffer();
}

async function tagged(orientation: number): Promise<Buffer> {
  return sharp(await markerJpeg())
    .withMetadata({ orientation })
    .jpeg({ quality: 100 })
    .toBuffer();
}

describe("EXIF orientation mapping", () => {
  it.each([
    [3, 180],
    [6, 90],
    [8, 270],
  ] as const)("maps EXIF %i to %i° clockwise", async (tag, angle) => {
    const result = await detectOrientation(await tagged(tag));

    expect(result.angle).toBe(angle);
    expect(result.confidence).toBeGreaterThan(0);
    expect(result.exifAngle).toBe(angle);

    // Either the EXIF tag wins (model uncertain or agrees), or a confident
    // model overrides it. Both are acceptable outcomes; the angle is what's
    // applied.
    if (result.source === "exif") {
      expect(result.exifOverridden).toBeUndefined();
    } else if (result.source === "model") {
      expect(result.exifOverridden).toBe(true);
      expect(result.modelAngle).toBe(angle);
      expect(result.modelConfidence).toBeGreaterThanOrEqual(0.7);
    } else {
      fail(`unexpected source ${result.source}`);
    }
  });

  it("treats orientation 1 as no explicit rotation", async () => {
    const result = await detectOrientation(await tagged(1));
    expect(result.source).not.toBe("exif");
    expect(result.angle).toBe(0);
  });

  it("never claims a mirrored EXIF value as an exif rotation", async () => {
    // 2, 4, 5, 7 require a horizontal/vertical flip, which the pipeline does
    // not implement. They must not be treated as a plain rotation.
    for (const tag of [2, 4, 5, 7]) {
      const result = await detectOrientation(await tagged(tag));
      expect(result.source).not.toBe("exif");
    }
  });
});
