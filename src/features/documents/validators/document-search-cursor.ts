import { DocumentSearchCursor } from "../dto/projections";
import { DocumentSearchCursorSchema } from "../schemas/pagination";

export function validateDocumentSearchCursor(
  cursor: unknown,
): DocumentSearchCursor {
  return DocumentSearchCursorSchema.parse(cursor);
}
