export interface ExtractDocumentEventData {
  userId: string;
  documentId: string;
}

/**
 * Entry event for the whole V1 extraction pipeline. Everything downstream is
 * orchestrated by `extractDocument`; no other function should be triggered
 * directly by the UI for a normal document run.
 */
export const EXTRACT_DOCUMENT_EVENT = "v1/document/extract" as const;



