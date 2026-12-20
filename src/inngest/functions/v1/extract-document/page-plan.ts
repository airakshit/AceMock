import { generateUUIDv7 } from "@/features/shared/utils";

export interface PlannedPage {
  id: string;
  fileId: string;
  pageNo: number;
}

export interface FilePagePlanInput {
  fileId: string;
  pageCount: number;
  /**
   * Existing `file_pages` rows for this file. The orchestrator reads them once
   * so a re-triggered document reuses page ids (and therefore OCR caches)
   * instead of inserting duplicate page numbers.
   */
  existingPages: Array<{ id: string; pageNo: number }>;
}

export interface FilePagePlanResult {
  /** Every page that should exist for these files, in read order. */
  pages: PlannedPage[];
  /** Rows that are not in the DB yet and must be inserted. */
  rowsToCreate: PlannedPage[];
  /** Duplicate / out-of-range rows left over from an older file version. */
  stalePageIds: string[];
}

/**
 * Pure reconciliation between "how many pages does this file have" and the
 * page rows already in the database.
 *
 * Rules:
 * - one row per `(fileId, pageNo)` in `1..pageCount`;
 * - an existing row wins, preserving its id and all cached OCR data;
 * - duplicate rows for the same page, rows beyond the new page count and rows
 *   with invalid page numbers are reported as stale.
 */
export function planFilePages(
  inputs: FilePagePlanInput[],
): FilePagePlanResult {
  const pages: PlannedPage[] = [];
  const rowsToCreate: PlannedPage[] = [];
  const stalePageIds: string[] = [];

  for (const input of inputs) {
    const existingByPageNo = new Map<number, { id: string; pageNo: number }>();

    for (const page of input.existingPages) {
      const isValid =
        Number.isInteger(page.pageNo) &&
        page.pageNo >= 1 &&
        page.pageNo <= input.pageCount;

      if (isValid && !existingByPageNo.has(page.pageNo)) {
        existingByPageNo.set(page.pageNo, page);
      } else {
        stalePageIds.push(page.id);
      }
    }

    for (let pageNo = 1; pageNo <= input.pageCount; pageNo += 1) {
      const existing = existingByPageNo.get(pageNo);

      if (existing) {
        pages.push({
          id: existing.id,
          fileId: input.fileId,
          pageNo,
        });
        continue;
      }

      const planned: PlannedPage = {
        id: generateUUIDv7(),
        fileId: input.fileId,
        pageNo,
      };

      pages.push(planned);
      rowsToCreate.push(planned);
    }
  }

  return { pages, rowsToCreate, stalePageIds };
}



