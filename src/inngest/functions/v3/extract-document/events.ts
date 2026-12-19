export interface ExtractDocumentEventData {
  userId: string;
  documentId: string;
}

/**
 * Entry event for the whole v3 extraction pipeline. Everything downstream is
 * orchestrated by `extractDocument`; no other function should be triggered
 * directly by the UI for a normal document run.
 */
export const EXTRACT_DOCUMENT_EVENT = "v3/document/extract" as const;
