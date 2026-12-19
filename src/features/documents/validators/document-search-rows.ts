import z from "zod";
import { DocumentSearchData } from "../dto/projections";
import { DocumentSearchSchema } from "../schemas/pagination";

export function validateDocumentSearchRows(
  rows: unknown[],
): DocumentSearchData[] {
  return z.array(DocumentSearchSchema).parse(rows);
}
