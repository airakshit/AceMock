import { and, asc, desc, eq, isNull, lte, lt, or } from "drizzle-orm";
import { uploadSessions } from "@/db/schemas";
import {
  ClaimLeaseCommand,
  ReleaseLeaseCommand,
  TouchUploadSessionCommand,
  UpdateUploadSessionStatusCommand,
} from "../dto/commands";
import { DbExecutor } from "../../shared/types";
import { UploadSessionStatus } from "../types";
import {
  UploadSessionDTO,
  uploadSessionDTOReturning,
} from "../dto/projections";

export type UploadSessionRow = typeof uploadSessions.$inferSelect;

export class UploadSessionsRepository {
  /**
   * Creates a session with the single-writer lease fields (leaseOwner,
   * leaseEpoch).
   */
  async createWithLease(
    db: DbExecutor,
    data: {
      id: string;
      userId: string;
      documentId: string;
      recoveryExpiresAt: Date;
      leaseOwner: string;
      leaseEpoch: number;
    },
  ): Promise<UploadSessionDTO | null> {
    const now = Date.now();
    const [session] = await db
      .insert(uploadSessions)
      .values({
        id: data.id,
        userId: data.userId,
        documentId: data.documentId,
        recoveryExpiresAt: data.recoveryExpiresAt,
        status: "active" as UploadSessionStatus,
        leaseOwner: data.leaseOwner,
        leaseEpoch: data.leaseEpoch,
        leaseExpiresAt: new Date(now + 120_000),
        lastHeartbeatAt: new Date(now),
      })
      .returning(uploadSessionDTOReturning);

    return session || null;
  }

  /**
   * Terminal transitions stamp `endedAt`; idempotent for repeat calls.
   */
  async updateStatus(
    db: DbExecutor,
    data: UpdateUploadSessionStatusCommand,
  ): Promise<UploadSessionRow | null> {
    const [session] = await db
      .update(uploadSessions)
      .set({
        status: data.status as UploadSessionStatus,
        endedAt: new Date(),
        ...(data.endReason !== undefined && { endReason: data.endReason }),
      })
      .where(eq(uploadSessions.id, data.sessionId))
      .returning();

    return session || null;
  }

  /**
   * Server-side liveness: refresh `lastHeartbeatAt` and persist the
   * optional per-file progress snapshot. Conditional on owner + epoch so a
   * superseded holder must not refresh its own lease.
   */
  async touchHeartbeat(
    db: DbExecutor,
    data: TouchUploadSessionCommand,
  ): Promise<UploadSessionRow | null> {
    const now = Date.now();
    const [session] = await db
      .update(uploadSessions)
      .set({
        leaseExpiresAt: new Date(now + 120_000),
        lastHeartbeatAt: new Date(now),
        ...(data.progress !== undefined && { progress: data.progress }),
      })
      .where(
        and(
          eq(uploadSessions.id, data.sessionId),
          eq(uploadSessions.userId, data.userId),
          eq(uploadSessions.status, "active" as UploadSessionStatus),
          eq(uploadSessions.leaseOwner, data.leaseOwner),
          eq(uploadSessions.leaseEpoch, data.leaseEpoch),
        ),
      )
      .returning();

    return session || null;
  }

  /**
   * Release the single-writer lease on pagehide. Conditional on owner +
   * epoch so a stale tab cannot clear a lease legitimately re-acquired
   * elsewhere.
   */
  async releaseLease(
    db: DbExecutor,
    data: ReleaseLeaseCommand,
  ): Promise<{ id: string } | null> {
    const now = Date.now();
    const [released] = await db
      .update(uploadSessions)
      .set({
        leaseOwner: null,
        leaseExpiresAt: null,
        lastHeartbeatAt: new Date(now),
      })
      .where(
        and(
          eq(uploadSessions.id, data.sessionId),
          eq(uploadSessions.leaseOwner, data.leaseOwner),
          eq(uploadSessions.leaseEpoch, data.leaseEpoch),
        ),
      )
      .returning({ id: uploadSessions.id });

    return released || null;
  }

  /**
   * Claim the single-writer lease for a resume attempt. Conditional on the
   * previous epoch so that only one tab can succeed.
   */
  async claimLease(
    db: DbExecutor,
    data: ClaimLeaseCommand,
  ): Promise<UploadSessionRow | null> {
    const now = Date.now();
    const [claimed] = await db
      .update(uploadSessions)
      .set({
        leaseOwner: data.leaseOwner,
        leaseEpoch: data.leaseEpoch + 1,
        leaseExpiresAt: new Date(now + 120_000),
        lastHeartbeatAt: new Date(now),
      })
      .where(
        and(
          eq(uploadSessions.id, data.sessionId),
          eq(uploadSessions.userId, data.userId),
          eq(uploadSessions.status, "active" as UploadSessionStatus),
          eq(uploadSessions.leaseEpoch, data.leaseEpoch),
          or(
            isNull(uploadSessions.leaseOwner),
            eq(uploadSessions.leaseOwner, data.leaseOwner),
            lte(uploadSessions.leaseExpiresAt, new Date(now)),
          ),
        ),
      )
      .returning();

    return claimed || null;
  }

  /**
   * Look up a session by id only, without user filtering. Callers must
   * verify document ownership separately (e.g. via documents.userId).
   * Used by upload Route Handlers where the auth context may differ from
   * the Server Action that created the session.
   */
  async findById(
    db: DbExecutor,
    sessionId: string,
  ): Promise<UploadSessionRow | null> {
    const [session] = await db
      .select()
      .from(uploadSessions)
      .where(eq(uploadSessions.id, sessionId))
      .limit(1);

    return session || null;
  }

  async findByIdForUser(
    db: DbExecutor,
    sessionId: string,
    userId: string,
  ): Promise<UploadSessionRow | null> {
    const [session] = await db
      .select()
      .from(uploadSessions)
      .where(
        and(
          eq(uploadSessions.id, sessionId),
          eq(uploadSessions.userId, userId),
        ),
      )
      .limit(1);

    return session || null;
  }

  /**
   * THE session that matters for a document: the only one allowed to be
   * active. Enforced globally by `uq_active_upload_session_per_document`,
   * so this returns at most one row.
   */
  async findActiveByDocumentIdForUser(
    db: DbExecutor,
    documentId: string,
    userId: string,
  ): Promise<UploadSessionRow | null> {
    const [session] = await db
      .select()
      .from(uploadSessions)
      .where(
        and(
          eq(uploadSessions.documentId, documentId),
          eq(uploadSessions.userId, userId),
          eq(uploadSessions.status, "active" as UploadSessionStatus),
        ),
      )
      .limit(1);

    return session || null;
  }


  async findLatestRowByDocumentIdForUser(
    db: DbExecutor,
    documentId: string,
    userId: string,
  ): Promise<UploadSessionRow | null> {
    const [session] = await db
      .select()
      .from(uploadSessions)
      .where(
        and(
          eq(uploadSessions.documentId, documentId),
          eq(uploadSessions.userId, userId),
        ),
      )
      .orderBy(desc(uploadSessions.createdAt))
      .limit(1);

    return session || null;
  }

  /**
   * Active sessions whose recovery window has elapsed — the reclamation
   * queue for the Inngest cleanup job.
   */
  async findStaleActiveSessions(
    db: DbExecutor,
    cutoff: Date,
  ): Promise<Array<{ id: string; userId: string; documentId: string }>> {
    return db
      .select({
        id: uploadSessions.id,
        userId: uploadSessions.userId,
        documentId: uploadSessions.documentId,
      })
      .from(uploadSessions)
      .where(
        and(
          eq(uploadSessions.status, "active" as UploadSessionStatus),
          lt(uploadSessions.recoveryExpiresAt, cutoff),
        ),
      )
      .orderBy(asc(uploadSessions.createdAt));
  }
}

export const uploadSessionsRepository = new UploadSessionsRepository();
