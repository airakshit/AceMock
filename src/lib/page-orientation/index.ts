/**
 * Document orientation detection for OCR preprocessing.
 *
 * Uses the PP-LCNet_x1_0_doc_ori model (via ONNX Runtime) to predict the
 * rotation of printed text on a page, then returns the correction angle.
 *
 * Falls back to angle 0 when the ONNX model file is not deployed.
 *
 * The model file should be placed at (configurable via `ORIENTATION_MODEL_PATH`):
 *   <project_root>/models/orientation/pp-lcnet_x1_0_doc_ori.onnx
 */
export {
  detectOrientation,
  detectOrientationFromPixels,
  readExifAngle,
  loadOrientationModel,
  resetOrientationModel,
} from "./model";

export {
  type OrientationResult,
  type OrientationInputPixels,
  type OrientationModelOptions,
  DEFAULT_ORIENTATION_MODEL_OPTIONS,
  ORIENTATION_CLASSES,
  CLASS_TO_ANGLE,
} from "./types";
