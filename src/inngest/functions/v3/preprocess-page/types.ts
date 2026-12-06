import type {
  PreprocessedPageKind,
  PageWarning,
  PreprocessDetails,
} from "./preprocessing";

export interface PreprocessPageEventData {
  userId: string;
  documentId: string;
  fileId: string;
  fileName: string;
  /** DB primary key of the `file_pages` row. */
  pageId: string;
  /** 1-based page number inside the source file. */
  pageNo: number;
  /** Storage path of the ORIGINAL uploaded file (PDF or image). */
  storagePath: string;
  /** Declared upload MIME type. The real type is sniffed again in preparePage. */
  mimeType: string;
}

export interface PreprocessPageResult {
  pageId: string;
  fileId: string;
  pageNo: number;
  /** Storage path of the prepared PNG page image. */
  storagePath: string;
  width: number;
  height: number;
  contentType: "image/png";
  kind: PreprocessedPageKind;
  isColour: boolean;
  blurScore: number | null;
  warnings: PageWarning[];
  pipelineVersion: string;
  /** Full, JSON-safe record of everything preprocessing did to this page. */
  preprocessing: PreprocessDetails;
}
