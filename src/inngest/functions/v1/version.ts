/**
 * The single version identity for the V1 document pipeline.
 *
 * Every V1 step (preprocess-page, ocr-page, merge-entities) writes the SAME
 * `fnVersion` and the same `pipelineVersion`, so `extraction_steps` and
 * `file_pages` never show a mix of numbers like 8, 10 or 14. The V1 pipeline
 * version is `"V1"` and the function version is `4`.
 *
 * Cache rows are only reused when both the step's `fnVersion` and the cached
 * `pipelineVersion` match. To invalidate every V1 cache at once, bump
 * `V1_FN_VERSION` here and `V1_PIPELINE_VERSION` only if the string identity
 * itself must change.
 */
export const V1_PIPELINE_VERSION = "v1" as const;
export const V1_FN_VERSION = 4 as const;



