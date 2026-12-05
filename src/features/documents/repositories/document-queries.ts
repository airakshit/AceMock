import {
  documentFiles,
  documents,
  filePages,
  extractionSteps,
  type ExtractionStepRow,
  questions,
  uploadSessions,
} from "@/db/schemas";
import {
  and,
  desc,
  eq,
  inArray,
  count,
  ilike,
  or,
  sql,
  lt,
  type SQL,
  isNull,
} from "drizzle-orm";
import { DbExecutor } from "../../shared/types";
import {
  DocumentDTO,
  DocumentFileDTO,
  DocumentWithFilesDTO,
  DocumentWithPagesDTO,
  DocumentSearchCursor,
  DocumentSearchData,
  DocumentSearchProjection,
  DocumentWithQuestionCountProjection,
  documentDTOReturning,
  documentFileDTOReturning,
  filePageProjectionReturning,
  FilePageProjection,
  uploadSessionDTOReturning,
  SingleDocumentFileAndSessionProjection,
} from "../dto/projections";
import { validateDocumentSearchRows } from "../validators";
import {
  DocumentFilterProcessingStatus,
  DocumentProcessingStatus,
} from "../types";
import type { V3StepName } from "@/inngest/functions/v3";


const documentFilesAggregate = sql<unknown>`
  COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'fileId', ${documentFiles.id},
        'filename', ${documentFiles.filename},
        'size', ${documentFiles.fileSize},
        'mimeType', ${documentFiles.mimeType},
        'storagePath', ${documentFiles.storagePath},
        'uploadStatus', ${documentFiles.uploadStatus},
        'contentProbe', ${documentFiles.contentProbe}
      )
      ORDER BY ${documentFiles.createdAt} DESC
    ) FILTER (
      WHERE ${documentFiles.id} IS NOT NULL AND ${documentFiles.deletedAt} IS NULL
    ),
    '[]'::jsonb
  )
`.as("files");

export class DocumentQueries {
  private readonly applyDeletedAtIsNullForDocument = isNull(
    documents.deletedAt,
  );
  private readonly applyDeletedAtIsNullForDocumentFile = isNull(
    documentFiles.deletedAt,
  );

  async findById(
    db: DbExecutor,
    documentId: string,
    excludeDeleted: boolean = true,
  ): Promise<DocumentDTO | null> {
    const [document] = await db
      .select({
        documentId: documents.id,
        title: documents.title,
        description: documents.description,
        processingStatus: documents.processingStatus,
        createdAt: documents.createdAt,
      })
      .from(documents)
      .where(
        and(
          eq(documents.id, documentId),
          excludeDeleted ? this.applyDeletedAtIsNullForDocument : undefined,
        ),
      )
      .limit(1);

    return document || null;
  }

  async findFileById(
    db: DbExecutor,
    fileId: string,
    excludeDeleted: boolean = true,
  ) {
    const [file] = await db
      .select()
      .from(documentFiles)
      .where(
        and(
          eq(documentFiles.id, fileId),
          excludeDeleted ? this.applyDeletedAtIsNullForDocument : undefined,
        ),
      )
      .limit(1);

    return file || null;
  }

  /**
   * Full user document row or null — ownership enforced. Server flows use
   * it where columns beyond the DTO projection are required (e.g. the
   * resume decision tree reads `.id`, `.title`, `.description`, `.status`).
   */
  async findByIdForUser(
    db: DbExecutor,
    documentId: string,
    userId: string,
    excludeDeleted: boolean = true,
  ) {
    const [document] = await db
      .select()
      .from(documents)
      .where(
        and(
          eq(documents.id, documentId),
          eq(documents.userId, userId),
          excludeDeleted ? this.applyDeletedAtIsNullForDocument : undefined,
        ),
      )
      .limit(1);

    return document || null;
  }

  async findFilesByDocumentId(
    db: DbExecutor,
    documentId: string,
    excludeDeleted: boolean = true,
  ): Promise<DocumentFileDTO[]> {
    const data = await db
      .select({
        fileId: documentFiles.id,
        filename: documentFiles.filename,
        size: documentFiles.fileSize,
        mimeType: documentFiles.mimeType,
        storagePath: documentFiles.storagePath,
        uploadStatus: documentFiles.uploadStatus,
        contentProbe: documentFiles.contentProbe,
      })
      .from(documentFiles)
      .where(
        and(
          eq(documentFiles.documentId, documentId),
          excludeDeleted ? this.applyDeletedAtIsNullForDocument : undefined,
        ),
      );

    return data as DocumentFileDTO[];
  }

  /**
   * Session-scoped file reads for the recovery/verification flows. Returns
   * the full row on purpose: resume decisions and storage verification need
   * `uploadRef`, `uploadRefCreatedAt` and `fileSize`, columns deliberately
   * excluded from the public file DTOs.
   */
  async findFilesBySessionId(
    db: DbExecutor,
    sessionId: string,
    excludeDeleted: boolean = true,
  ) {
    return db
      .select()
      .from(documentFiles)
      .where(
        and(
          eq(documentFiles.sessionId, sessionId),
          excludeDeleted ? this.applyDeletedAtIsNullForDocument : undefined,
        ),
      )
      .orderBy(desc(documentFiles.createdAt));
  }

  async findDocumentsWithQuestionsCount(
    db: DbExecutor,
    excludeDeleted: boolean = true,
  ): Promise<DocumentWithQuestionCountProjection[]> {
    const records = await db
      .select({
        id: documents.id,
        title: documents.title,
        createdAt: documents.createdAt,
        questionCount: count(questions.id),
      })
      .from(documents)
      .leftJoin(documentFiles, eq(documentFiles.documentId, documents.id))
      .leftJoin(questions, eq(questions.fileId, documentFiles.id))
      .groupBy(documents.id, documents.title, documents.createdAt)
      .orderBy(desc(documents.createdAt))
      .where(excludeDeleted ? this.applyDeletedAtIsNullForDocument : undefined);

    return records.map((r) => ({
      id: r.id,
      title: r.title,
      createdAt: r.createdAt,
      questionCount: Number(r.questionCount || 0),
    }));
  }

  /**
   * Same summary as above, restricted to one user's documents.
   * Source for the mock-creation document picker (admin sees their own
   * documents, a student sees theirs).
   */
  async findDocumentsWithQuestionsCountForUser(
    db: DbExecutor,
    userId: string,
    excludeDeleted: boolean = true,
  ): Promise<DocumentWithQuestionCountProjection[]> {
    const records = await db
      .select({
        id: documents.id,
        title: documents.title,
        createdAt: documents.createdAt,
        questionCount: count(questions.id),
      })
      .from(documents)
      .leftJoin(documentFiles, eq(documentFiles.documentId, documents.id))
      .leftJoin(questions, eq(questions.fileId, documentFiles.id))
      .where(
        and(
          eq(documents.userId, userId),
          excludeDeleted ? this.applyDeletedAtIsNullForDocument : undefined,
        ),
      )
      .groupBy(documents.id, documents.title, documents.createdAt)
      .orderBy(desc(documents.createdAt));

    return records.map((r) => ({
      id: r.id,
      title: r.title,
      createdAt: r.createdAt,
      questionCount: Number(r.questionCount || 0),
    }));
  }

  /**
   * Of the given ids, the subset that exists AND belongs to `userId`.
   * Lets a caller prove ownership of a client-supplied id list without
   * leaking whether an unowned id exists at all.
   */
  async findByIdsForUser(
    db: DbExecutor,
    userId: string,
    documentIds: string[],
    excludeDeleted: boolean = true,
  ): Promise<string[]> {
    if (documentIds.length === 0) return [];

    const rows = await db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.userId, userId),
          inArray(documents.id, documentIds),
          excludeDeleted ? this.applyDeletedAtIsNullForDocument : undefined,
        ),
      );

    return rows.map((r) => r.id);
  }

  /**
   * Returns a single document file and the document session.
   */
  async getSingleDocumentFileAndSession(
    db: DbExecutor,
    userId: string,
    documentId: string,
    fileId: string,
  ): Promise<SingleDocumentFileAndSessionProjection | null> {
    const singleFile = db
      .select(documentFileDTOReturning)
      .from(documentFiles)
      .where(
        and(
          eq(documentFiles.documentId, documentId),
          eq(documentFiles.id, fileId),
          this.applyDeletedAtIsNullForDocumentFile,
        ),
      )
      .limit(1)
      .as("single_doc_file");

    const latestSession = db
      .select(uploadSessionDTOReturning)
      .from(uploadSessions)
      .where(eq(uploadSessions.documentId, documentId))
      .orderBy(desc(uploadSessions.createdAt))
      .limit(1)
      .as("doc_latest_session");

    const data = await db
      .select({
        ...documentDTOReturning,
        file: {
          fileId: singleFile.fileId,
          filename: singleFile.filename,
          size: singleFile.size,
          mimeType: singleFile.mimeType,
          uploadStatus: singleFile.uploadStatus,
          contentProbe: singleFile.contentProbe,
          storagePath: singleFile.storagePath,
        },
        session: {
          sessionId: latestSession.sessionId,
          status: latestSession.status,
          lastHeartbeatAt: latestSession.lastHeartbeatAt,
          recoveryExpiresAt: latestSession.recoveryExpiresAt,
          progress: latestSession.progress,
        },
      })
      .from(documents)
      .innerJoin(singleFile, sql`true`)
      .innerJoin(latestSession, sql`true`)
      .where(
        and(
          eq(documents.id, documentId),
          eq(documents.userId, userId),
          isNull(documents.deletedAt),
        ),
      )
      .limit(1);

    return data[0] || null;
  }

  async getDocumentWithFiles(
    db: DbExecutor,
    documentId: string,
    userId: string,
  ): Promise<DocumentWithFilesDTO | null> {
    const [record] = await db
      .select({
        documentId: documents.id,
        title: documents.title,
        description: documents.description,
        processingStatus: documents.processingStatus,
        createdAt: documents.createdAt,
        files: documentFilesAggregate,
      })
      .from(documents)
      .leftJoin(documentFiles, eq(documentFiles.documentId, documents.id))
      .where(
        and(
          eq(documents.id, documentId),
          eq(documents.userId, userId),
          this.applyDeletedAtIsNullForDocument,
        ),
      )
      .groupBy(
        documents.id,
        documents.title,
        documents.description,
        documents.processingStatus,
        documents.createdAt,
      );

    if (!record) return null;

    return { ...record, files: record.files as DocumentFileDTO[] };
  }

  async getDocumentWithPages(
    db: DbExecutor,
    userId: string,
    documentId: string,
  ): Promise<DocumentWithPagesDTO | null> {
    const doc = db.$with("doc").as(
      db
        .select(documentDTOReturning)
        .from(documents)
        .where(
          and(
            eq(documents.id, documentId),
            eq(documents.userId, userId),
            this.applyDeletedAtIsNullForDocument,
          ),
        ),
    );

    // One row per file with its pages pre-aggregated ('[]' when it has none).
    const docPages = db.$with("doc_pages").as(
      db
        .select({
          fileId: documentFiles.id,
          pages: sql<unknown>`
            COALESCE(
              jsonb_agg(
                jsonb_build_object(
                  'id', ${filePages.id},
                  'fileId', ${filePages.fileId},
                  'pageNo', ${filePages.pageNo},
                  'ocrText', ${filePages.ocrText},
                  'ocrStatus', ${filePages.ocrStatus},
                  'survivedValidation', ${filePages.survivedValidation},
                  'ocrModel', ${filePages.ocrModel},
                  'isRelevant', ${filePages.isRelevant},
                  'createdAt', ${filePages.createdAt}
                )
                ORDER BY ${filePages.pageNo} ASC
              ) FILTER (
                WHERE ${filePages.id} IS NOT NULL
              ),
              '[]'::jsonb
            )
          `.as("pages"),
        })
        .from(doc)
        .innerJoin(documentFiles, eq(documentFiles.documentId, doc.documentId))
        .leftJoin(filePages, eq(filePages.fileId, documentFiles.id))
        .groupBy(documentFiles.id),
    );

    const [record] = await db
      .with(doc, docPages)
      .select({
        documentId: doc.documentId,
        title: doc.title,
        description: doc.description,
        processingStatus: doc.processingStatus,
        createdAt: doc.createdAt,
        files: sql<unknown>`
          COALESCE(
            jsonb_agg(
              jsonb_build_object(
                'fileId', ${documentFiles.id},
                'filename', ${documentFiles.filename},
                'size', ${documentFiles.fileSize},
                'mimeType', ${documentFiles.mimeType},
                'storagePath', ${documentFiles.storagePath},
                'uploadStatus', ${documentFiles.uploadStatus},
                'contentProbe', ${documentFiles.contentProbe},
                'pages', ${docPages.pages}
              )
              ORDER BY ${documentFiles.createdAt} DESC
            ) FILTER (
              WHERE ${documentFiles.id} IS NOT NULL AND ${documentFiles.deletedAt} IS NULL
            ),
            '[]'::jsonb
          )
        `.as("files"),
      })
      .from(doc)
      .leftJoin(documentFiles, eq(documentFiles.documentId, doc.documentId))
      .leftJoin(docPages, eq(docPages.fileId, documentFiles.id))
      .groupBy(
        doc.documentId,
        doc.title,
        doc.description,
        doc.processingStatus,
        doc.createdAt,
      );

    if (!record) return null;

    return {
      documentId: record.documentId,
      title: record.title,
      description: record.description,
      processingStatus: record.processingStatus,
      createdAt: record.createdAt,
      files: record.files as DocumentWithPagesDTO["files"],
    };
  }

  async getUserDocument(
    db: DbExecutor,
    userId: string,
    documentId: string,
  ): Promise<DocumentSearchData | null> {
    const latestUploadSession = db
      .select({
        sessionId: uploadSessions.id,
        status: uploadSessions.status,
        lastHeartbeatAt: uploadSessions.lastHeartbeatAt,
        recoveryExpiresAt: uploadSessions.recoveryExpiresAt,
        progress: uploadSessions.progress,
      })
      .from(uploadSessions)
      .where(eq(uploadSessions.documentId, documents.id))
      .orderBy(desc(uploadSessions.createdAt))
      .limit(1)
      .as("latest_session");

    const docFiles = db
      .select({
        documentId: documentFiles.documentId,
        files: documentFilesAggregate,
      })
      .from(documentFiles)
      .groupBy(documentFiles.documentId)
      .as("doc_files");

    const rows = await db
      .select({
        documentId: documents.id,
        title: documents.title,
        description: documents.description,
        processingStatus: documents.processingStatus,
        createdAt: documents.createdAt,
        session: {
          sessionId: latestUploadSession.sessionId,
          status: latestUploadSession.status,
          lastHeartbeatAt: latestUploadSession.lastHeartbeatAt,
          recoveryExpiresAt: latestUploadSession.recoveryExpiresAt,
          progress: latestUploadSession.progress,
        },
        files: sql<unknown>`COALESCE(${docFiles.files}, '[]'::jsonb)`.as(
          "files",
        ),
      })
      .from(documents)
      .leftJoinLateral(latestUploadSession, sql`true`)
      .leftJoin(docFiles, eq(docFiles.documentId, documents.id))
      .where(
        and(
          eq(documents.id, documentId),
          eq(documents.userId, userId),
          isNull(documents.deletedAt),
        ),
      )
      .limit(1);

    return validateDocumentSearchRows(rows)[0] || null;
  }

  async searchUserDocuments(
    db: DbExecutor,
    userId: string,
    query: {
      searchKey?: string;
      processingStatus?: DocumentFilterProcessingStatus;
      pagination: {
        pageSize: number;
        cursor?: DocumentSearchCursor;
      };
    },
  ): Promise<DocumentSearchProjection> {
    const conditions: SQL<unknown>[] = [eq(documents.userId, userId)];
    if (query.processingStatus) {
      if (query.processingStatus === "processing") {
        conditions.push(
          inArray(documents.processingStatus, [
            "processing_files",
            "extracting_questions",
            "merging_questions",
          ]),
        );
      } else {
        conditions.push(eq(documents.processingStatus, query.processingStatus));
      }
    }
    if (query.searchKey) {
      const pattern = `%${query.searchKey}%`;
      conditions.push(
        or(
          ilike(documents.title, pattern),
          ilike(documents.description, pattern),
        )!,
      );
    }
    if (query.pagination.cursor) {
      const date = query.pagination.cursor.createdAt;
      conditions.push(
        and(
          lt(
            documents.createdAt,
            typeof date === "string" ? new Date(date) : date,
          ),
          lt(documents.id, query.pagination.cursor.id),
        )!,
      );
    }

    const latestUploadSession = db
      .select({
        sessionId: uploadSessions.id,
        status: uploadSessions.status,
        lastHeartbeatAt: uploadSessions.lastHeartbeatAt,
        recoveryExpiresAt: uploadSessions.recoveryExpiresAt,
        progress: uploadSessions.progress,
      })
      .from(uploadSessions)
      .where(eq(uploadSessions.documentId, documents.id))
      .orderBy(desc(uploadSessions.createdAt))
      .limit(1)
      .as("latest_session");

    const docFiles = db
      .select({
        documentId: documentFiles.documentId,
        files: documentFilesAggregate,
      })
      .from(documentFiles)
      .groupBy(documentFiles.documentId)
      .as("doc_files");

    const rows = await db
      .select({
        documentId: documents.id,
        title: documents.title,
        description: documents.description,
        processingStatus: documents.processingStatus,
        createdAt: documents.createdAt,
        session: {
          sessionId: latestUploadSession.sessionId,
          status: latestUploadSession.status,
          lastHeartbeatAt: latestUploadSession.lastHeartbeatAt,
          recoveryExpiresAt: latestUploadSession.recoveryExpiresAt,
          progress: latestUploadSession.progress,
        },
        files: sql<unknown>`COALESCE(${docFiles.files}, '[]'::jsonb)`.as(
          "files",
        ),
      })
      .from(documents)
      .leftJoinLateral(latestUploadSession, sql`true`)
      .leftJoin(docFiles, eq(docFiles.documentId, documents.id))
      .where(
        conditions.length
          ? and(...conditions, isNull(documents.deletedAt))
          : undefined,
      )
      .orderBy(desc(documents.createdAt), desc(documents.id))
      .limit(query.pagination.pageSize + 1);

    return { documents: validateDocumentSearchRows(rows) };
  }

  /**
   * Batch read of the page rows for several files. Used by the extraction
   * orchestrator to reconcile the existing `file_pages` rows with the page
   * count of each uploaded file before fanning out preprocessing.
   */
  async findFilePagesByFileIds(
    db: DbExecutor,
    fileIds: string[],
  ): Promise<FilePageProjection[]> {
    if (fileIds.length === 0) return [];

    return db
      .select(filePageProjectionReturning)
      .from(filePages)
      .where(inArray(filePages.fileId, fileIds));
  }

  async getPageExtractionSteps(
    db: DbExecutor,
    pageId: string,
  ): Promise<ExtractionStepRow[]> {
    return await db
      .select()
      .from(extractionSteps)
      .where(eq(extractionSteps.pageId, pageId));
  }

  async getDocumentExtractionSteps(
    db: DbExecutor,
    documentId: string,
  ): Promise<ExtractionStepRow[]> {
    return await db
      .select()
      .from(extractionSteps)
      .where(eq(extractionSteps.documentId, documentId));
  }

  async getExtractionStep(
    db: DbExecutor,
    params: {
      documentId: string;
      fileId?: string | null;
      pageId?: string | null;
      stepName: V3StepName;
    },
  ): Promise<ExtractionStepRow | null> {
    const [row] = await db
      .select()
      .from(extractionSteps)
      .where(
        and(
          eq(extractionSteps.documentId, params.documentId),
          params.fileId
            ? eq(extractionSteps.fileId, params.fileId)
            : isNull(extractionSteps.fileId),
          params.pageId
            ? eq(extractionSteps.pageId, params.pageId)
            : isNull(extractionSteps.pageId),
          eq(extractionSteps.stepName, params.stepName),
        ),
      )
      .limit(1);
    return row ?? null;
  }
}

export const documentQueries = new DocumentQueries();
