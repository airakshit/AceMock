import {
  pgTable,
  uuid,
  integer,
  text,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { filePages } from "./file-pages";
import { documentFiles } from "./document-files";
import { documents } from "./documents";

export const extractionSteps = pgTable(
  "extraction_steps",
  {
    id: uuid("id").primaryKey().notNull(),

    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),

    // Nullable for document-level steps (e.g., merge-questions, resolver-pass)
    fileId: uuid("file_id").references(() => documentFiles.id, {
      onDelete: "cascade",
    }),

    pageId: uuid("page_id").references(() => filePages.id, {
      onDelete: "cascade",
    }),

    stepName: text("step_name").notNull(),
    fnVersion: integer("fn_version").notNull().default(3),

    stepInput: jsonb("step_input").$type<Record<string, unknown> | null>(),
    stepOutput: jsonb("step_output").$type<Record<string, unknown> | null>(),
    stepMeta: jsonb("step_meta").$type<Record<string, unknown> | null>(),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),

    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("extraction_steps_page_step_idx")
      .on(table.documentId, table.fileId, table.pageId, table.stepName)
      .where(sql`${table.pageId} IS NOT NULL`),
    uniqueIndex("extraction_steps_doc_step_idx")
      .on(table.documentId, table.stepName)
      .where(sql`${table.pageId} IS NULL`),
    index("extraction_steps_document_id_idx").on(table.documentId),
    index("extraction_steps_page_id_idx").on(table.pageId),
  ],
);

export type ExtractionStepRow = typeof extractionSteps.$inferSelect;
export type NewExtractionStepRow = typeof extractionSteps.$inferInsert;
