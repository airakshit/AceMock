/**
 * The single version identity for the v3 document pipeline.
 *
 * Every v3 step (preprocess-page, ocr-page, merge-entities) writes the SAME
 * `fnVersion` and the same `pipelineVersion`, so `extraction_steps` and
 * `file_pages` never show a mix of numbers like 8, 10 or 14. The v3 pipeline
 * version is `"v3"` and the function version is `4`.
 *
 * Cache rows are only reused when both the step's `fnVersion` and the cached
 * `pipelineVersion` match. To invalidate every v3 cache at once, bump
 * `V3_FN_VERSION` here and `V3_PIPELINE_VERSION` only if the string identity
 * itself must change.
 */
export const V3_PIPELINE_VERSION = "v3" as const;
export const V3_FN_VERSION = 4 as const;
