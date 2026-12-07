/**
 * Document orientation detection result.
 *
 * `angle` is the clockwise rotation (in degrees) that must be applied to the
 * image to make the text upright. It is one of 0, 90, 180, 270.
 *
 * `confidence` is the model's softmax probability for the predicted class.
 *
 * `source` tells the caller where the result came from: 'model' when the
 * PP-LCNet ONNX model was used, and 'fallback' when the model is unavailable.
 */
export interface OrientationResult {
  angle: 0 | 90 | 180 | 270;
  confidence: number;
  source: "model" | "fallback";
}

/**
 * Already-decoded RGBA pixels. Used for HEIC/HEIF, where the local
 * sharp/libvips build may not decode HEVC but `heic-decode` (libheif) can.
 */
export interface OrientationInputPixels {
  data: Uint8ClampedArray | Buffer;
  width: number;
  height: number;
  /** Defaults to 4 (RGBA, what libheif returns). */
  channels?: number;
}

/**
 * Class index -> correction angle mapping for PP-LCNet_x1_0_doc_ori.
 *
 * The model predicts the orientation of the text as printed on the page.
 * Class 0 means the text is already upright; class 1 means it is rotated 90°
 * clockwise, etc. The correction angle is what we must rotate the image by to
 * undo that rotation.
 */
export const CLASS_TO_ANGLE: Record<number, 0 | 90 | 180 | 270> = {
  0: 0,
  1: 270, // text is 90° CW -> rotate 270° CW (or 90° CCW) to fix
  2: 180,
  3: 90, // text is 270° CW -> rotate 90° CW to fix
};

export const ORIENTATION_CLASSES = [0, 90, 180, 270];

export interface OrientationModelOptions {
  /** Path to the PP-LCNet ONNX model file. */
  modelPath?: string;
  /** Input size the model expects (square). Default 224. */
  inputSize?: number;
  /** ImageNet-style mean for normalization. */
  mean?: [number, number, number];
  /** ImageNet-style std for normalization. */
  std?: [number, number, number];
}

export const DEFAULT_ORIENTATION_MODEL_OPTIONS: OrientationModelOptions = {
  inputSize: 224,
  mean: [0.485, 0.456, 0.406],
  std: [0.229, 0.224, 0.225],
};
