/**
 * ONNX Runtime wrapper for the PP-LCNet_x1_0_doc_ori document orientation model.
 *
 * The model file is expected in ONNX format. PaddleOCR publishes PP-LCNet
 * checkpoints in Paddle format; convert to ONNX with `paddle2onnx` before use.
 *
 * The model path is resolved from:
 *   1. The `modelPath` option passed to `loadOrientationModel`
 *   2. The `ORIENTATION_MODEL_PATH` environment variable
 *   3. `<cwd>/models/orientation/pp-lcnet_x1_0_doc_ori.onnx`
 *
 * If no model file is found, `detectOrientation` falls back to the EXIF
 * Orientation tag (or no rotation) instead of throwing, so the preprocessing
 * pipeline can continue without rotation in environments where the model is
 * not deployed.
 */

import { InferenceSession, Tensor } from "onnxruntime-node";
import sharp from "sharp";
import {
  type OrientationInputPixels,
  type OrientationModelOptions,
  DEFAULT_ORIENTATION_MODEL_OPTIONS,
  type OrientationResult,
  CLASS_TO_ANGLE,
} from "./types";

let inferenceSession: InferenceSession | null = null;
let modelOptions: OrientationModelOptions = { ...DEFAULT_ORIENTATION_MODEL_OPTIONS };
let warnedInferenceFailure = false;
let warnedLoadFailure = false;

function resolveModelPath(options: OrientationModelOptions): string | undefined {
  if (options.modelPath) return options.modelPath;
  if (typeof process !== "undefined" && process.env.ORIENTATION_MODEL_PATH) {
    return process.env.ORIENTATION_MODEL_PATH;
  }
  // Default location relative to the project root.
  const root =
    typeof process !== "undefined" && process.cwd
      ? process.cwd()
      : undefined;
  if (root) {
    return `${root}/models/orientation/pp-lcnet_x1_0_doc_ori.onnx`;
  }
  return undefined;
}

/**
 * Map EXIF Orientation tag values to the clockwise rotation angle needed to
 * make the image upright.
 *
 * EXIF orientation describes how the image should be rotated to be viewed
 * correctly:
 *   1 = Normal (0°)
 *   3 = Rotate 180°
 *   6 = Rotate 90° CW
 *   8 = Rotate 90° CCW (270° CW)
 */
const EXIF_ORIENTATION_TO_ANGLE: Record<number, 0 | 90 | 180 | 270> = {
  1: 0,
  3: 180,
  6: 90,
  8: 270,
};

/**
 * Read the EXIF Orientation tag from an image buffer and return the clockwise
 * rotation angle needed to make the image upright. Returns 0 when no EXIF
 * orientation tag is present or the image cannot be read.
 */
async function detectExifOrientation(
  buffer: Buffer,
): Promise<0 | 90 | 180 | 270> {
  try {
    const metadata = await sharp(buffer).metadata();
    const orientation = metadata.orientation;
    return orientation ? (EXIF_ORIENTATION_TO_ANGLE[orientation] ?? 0) : 0;
  } catch {
    return 0;
  }
}

/**
 * Load (or reuse a cached) ONNX inference session for the orientation model.
 * Returns null if the model file is not available.
 */
export async function loadOrientationModel(
  options: Partial<OrientationModelOptions> = {},
): Promise<
  | { session: InferenceSession; options: OrientationModelOptions }
  | null
> {
  const resolved = {
    ...DEFAULT_ORIENTATION_MODEL_OPTIONS,
    ...modelOptions,
    ...options,
  };
  modelOptions = resolved;

  if (inferenceSession) {
    return { session: inferenceSession, options: resolved };
  }

  const modelPath = resolveModelPath(resolved);
  if (!modelPath) return null;

  try {
    const session = await InferenceSession.create(modelPath, {
      executionProviders: [{ name: "cpu" }],
    });
    inferenceSession = session;
    return { session, options: resolved };

  } catch (err) {
    
    // Model file missing or invalid: fall back gracefully.
    if (!warnedLoadFailure) {
      warnedLoadFailure = true;
      console.warn(
        `[orientation] could not load model at ${modelPath}; falling back to EXIF:`,
        err,
      );
    }
    return null;
  }
}

/** Interleaved RGB(A) bytes -> NCHW float32 tensor, ImageNet-normalized. */
function buildTensor(
  data: Buffer | Uint8Array,
  info: { width: number; height: number; channels: number },
  mean: [number, number, number],
  std: [number, number, number],
): Float32Array {
  const pixelCount = info.width * info.height;
  const tensor = new Float32Array(3 * pixelCount);

  for (let i = 0; i < pixelCount; i++) {
    const base = i * info.channels;
    for (let c = 0; c < 3; c++) {
      const v = data[base + c] / 255;
      // NCHW layout: channel-major
      tensor[c * pixelCount + i] = (v - mean[c]) / std[c];
    }
  }

  return tensor;
}

/**
 * Preprocess an image buffer into the NCHW float32 tensor the model expects.
 *
 * Steps:
 *   1. Decode with sharp (no auto-orient — we handle rotation ourselves)
 *   2. Resize to inputSize x inputSize
 *   3. Convert to RGB float32, normalize with ImageNet mean/std
 *   4. Return as [1, 3, H, W] tensor
 */
async function preprocessImage(
  buffer: Buffer,
  options: OrientationModelOptions,
): Promise<Float32Array> {
  const {
    inputSize = 224,
    mean = [0.485, 0.456, 0.406],
    std = [0.229, 0.224, 0.225],
  } = options;

  const { data, info } = await sharp(buffer, { failOn: "error" })
    .removeAlpha()
    .toColourspace("srgb")
    .resize(inputSize, inputSize, {
      fit: "fill",
      kernel: sharp.kernel.lanczos3,
    })
    .raw()
    .toBuffer({ resolveWithObject: true });

  return buildTensor(data, info, mean, std);
}

/**
 * Same as `preprocessImage`, but starts from already-decoded RGBA pixels.
 * Needed for HEIC/HEIF: sharp cannot decode HEVC, while heic-decode can.
 */
async function preprocessRawPixels(
  pixels: OrientationInputPixels,
  options: OrientationModelOptions,
): Promise<Float32Array> {
  const {
    inputSize = 224,
    mean = [0.485, 0.456, 0.406],
    std = [0.229, 0.224, 0.225],
  } = options;

  const { data, info } = await sharp(Buffer.from(pixels.data), {
    raw: {
      width: pixels.width,
      height: pixels.height,
      channels: (pixels.channels ?? 4) as 3 | 4,
    },
  })
    .removeAlpha()
    .toColourspace("srgb")
    .resize(inputSize, inputSize, {
      fit: "fill",
      kernel: sharp.kernel.lanczos3,
    })
    .raw()
    .toBuffer({ resolveWithObject: true });

  return buildTensor(data, info, mean, std);
}

/**
 * Run softmax over logits and return the predicted class index + confidence.
 */
function softmaxArgmax(logits: Float32Array): { classIndex: number; confidence: number } {
  // Numerically stable softmax
  let max = logits[0];
  for (let i = 1; i < logits.length; i++) {
    if (logits[i] > max) max = logits[i];
  }

  let sum = 0;
  const exps = new Float32Array(logits.length);
  for (let i = 0; i < logits.length; i++) {
    exps[i] = Math.exp(logits[i] - max);
    sum += exps[i];
  }

  let bestIndex = 0;
  let bestProb = exps[0] / sum;
  for (let i = 1; i < logits.length; i++) {
    const prob = exps[i] / sum;
    if (prob > bestProb) {
      bestProb = prob;
      bestIndex = i;
    }
  }

  return { classIndex: bestIndex, confidence: bestProb };
}

/**
 * Interpret the model's raw output.
 *
 * The PP-LCNet_x1_0_doc_ori export used here already includes softmax: its
 * output is a probability distribution (values in [0, 1] summing to ~1, e.g.
 * `[0.92, 0.03, 0.03, 0.03]`). Some exports emit raw logits instead.
 *
 * Applying softmax to an already-normalised distribution crushes a genuine
 * 0.92 prediction down to ~0.45, which then fails the confidence threshold and
 * makes every page fall back to EXIF. Detect the shape and skip the extra
 * softmax when the output is already a distribution.
 */
function interpretOutput(output: Float32Array): {
  classIndex: number;
  confidence: number;
} {
  if (output.length === 0) return { classIndex: 0, confidence: 0 };

  let sum = 0;
  let looksLikeProbabilities = true;
  for (let i = 0; i < output.length; i++) {
    const v = output[i];
    sum += v;
    if (!Number.isFinite(v) || v < 0 || v > 1) {
      looksLikeProbabilities = false;
      break;
    }
  }

  if (looksLikeProbabilities && Math.abs(sum - 1) <= 0.05) {
    let bestIndex = 0;
    let bestProb = output[0];
    for (let i = 1; i < output.length; i++) {
      if (output[i] > bestProb) {
        bestProb = output[i];
        bestIndex = i;
      }
    }
    return { classIndex: bestIndex, confidence: bestProb };
  }

  return softmaxArgmax(output);
}

type ModelPrediction = {
  angle: 0 | 90 | 180 | 270;
  confidence: number;
};

/**
 * Run PP-LCNet on the tensor produced by `getTensor`. Returns null when the
 * model is unavailable, inference fails, or the prediction is below the
 * confidence threshold.
 */
async function runModel(
  getTensor: (options: OrientationModelOptions) => Promise<Float32Array>,
): Promise<ModelPrediction | null> {
  const loaded = await loadOrientationModel(modelOptions);
  if (!loaded) return null;

  const { session, options } = loaded;
  try {
    const tensor = await getTensor(options);
    const { inputSize = 224 } = options;

    // ONNX Runtime expects the input shape [1, 3, H, W] as a Tensor.
    const inputName = session.inputNames[0];
    const outputName = session.outputNames[0];
    const inputTensor = new Tensor(tensor, [
      1,
      3,
      inputSize,
      inputSize,
    ]) as Tensor;

    const feeds: Record<string, Tensor> = {};
    feeds[inputName] = inputTensor;

    const results = await session.run(feeds, [outputName]);
    const output = (results[outputName] as Tensor).data as Float32Array;
    const { classIndex, confidence } = interpretOutput(output);

    if (confidence >= (options.minConfidence ?? 0.5)) {
      const angle = (CLASS_TO_ANGLE as Record<number, 0 | 90 | 180 | 270>)[
        classIndex
      ];
      return { angle, confidence };
    }
  } catch (err) {
    // Log once so a broken deployment is not silently masked behind the
    // fallback.
    if (!warnedInferenceFailure) {
      warnedInferenceFailure = true;
      console.warn(
        "[orientation] model inference failed; falling back to EXIF:",
        err,
      );
    }
  }

  return null;
}

/**
 * Minimum model confidence required to override a disagreeing EXIF tag. A tag
 * is normally reliable, so only a clearly confident model may overrule it; the
 * model's own `minConfidence` (default 0.5) is too permissive for that.
 */
const EXIF_OVERRIDE_MIN_CONFIDENCE = 0.7;

/**
 * Combine the EXIF tag and the model prediction.
 *
 * A confident model beats a disagreeing tag: phone/editor tags are often stale
 * (the pixels were rotated but the tag was not updated), and a wrong tag
 * rotates an already-upright page. Agreement still reports `source: "exif"` so
 * deterministic tags stay visible in the trace.
 */
export function decideOrientation(
  exifAngle: 0 | 90 | 180 | 270,
  model: ModelPrediction | null,
): OrientationResult {
  if (model) {
    if (
      exifAngle !== 0 &&
      exifAngle !== model.angle &&
      model.confidence >= EXIF_OVERRIDE_MIN_CONFIDENCE
    ) {
      return {
        angle: model.angle,
        confidence: model.confidence,
        source: "model",
        exifAngle,
        modelAngle: model.angle,
        modelConfidence: model.confidence,
        exifOverridden: true,
      };
    }
    if (exifAngle !== 0) {
      return {
        angle: exifAngle,
        confidence: 1,
        source: "exif",
        exifAngle,
        modelAngle: model.angle,
        modelConfidence: model.confidence,
      };
    }
    return {
      angle: model.angle,
      confidence: model.confidence,
      source: "model",
      modelAngle: model.angle,
      modelConfidence: model.confidence,
    };
  }

  if (exifAngle !== 0) {
    return { angle: exifAngle, confidence: 1, source: "exif", exifAngle };
  }
  return { angle: 0, confidence: 0, source: "fallback" };
}

/**
 * Detect the document orientation of an image buffer.
 *
 * `angle` is the clockwise rotation needed to make the text upright.
 *
 * Both signals are evaluated. A confident PP-LCNet prediction overrides a
 * disagreeing EXIF tag (stale tags are common); when they agree, or the model
 * is unavailable/uncertain, the EXIF tag is used. With neither signal the
 * result is angle 0.
 */
export async function detectOrientation(
  buffer: Buffer,
): Promise<OrientationResult> {
  const exifAngle = await detectExifOrientation(buffer);
  const model = await runModel((options) => preprocessImage(buffer, options));
  return decideOrientation(exifAngle, model);
}

/**
 * Detect orientation from already-decoded RGBA pixels.
 *
 * Used for HEIC/HEIF: sharp may not decode HEVC, but `heic-decode` can.
 * libheif has already applied the container's irot/imir, so there is no EXIF
 * tag to honour — the model reads the pixels directly.
 */
export async function detectOrientationFromPixels(
  pixels: OrientationInputPixels,
): Promise<OrientationResult> {
  const model = await runModel((options) =>
    preprocessRawPixels(pixels, options),
  );
  return decideOrientation(0, model);
}

/** Read only the EXIF Orientation tag (diagnostics/tests). */
export async function readExifAngle(
  buffer: Buffer,
): Promise<0 | 90 | 180 | 270> {
  return detectExifOrientation(buffer);
}

/**
 * Reset the cached model session (useful in tests).
 */
export function resetOrientationModel(): void {
  inferenceSession = null;
  modelOptions = { ...DEFAULT_ORIENTATION_MODEL_OPTIONS };
  warnedInferenceFailure = false;
  warnedLoadFailure = false;
}
