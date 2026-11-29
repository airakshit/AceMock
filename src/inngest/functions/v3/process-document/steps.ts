export const PROCESS_DOCUMENT_STEP_NAMES = {
  PREPROCESS_FILE: "preprocess-file",
} as const;

export type ProcessDocumentStepName =
  (typeof PROCESS_DOCUMENT_STEP_NAMES)[keyof typeof PROCESS_DOCUMENT_STEP_NAMES];

export interface PreprocessFileStepMeta {
  fileId: string;
  filename: string;
  pageCount?: number;
}

export type ProcessDocumentStepMeta = PreprocessFileStepMeta;
