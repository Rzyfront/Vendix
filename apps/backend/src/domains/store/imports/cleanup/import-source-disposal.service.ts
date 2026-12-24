import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { AuditService } from '@common/audit/audit.service';
import { RequestContextService } from '@common/context/request-context.service';
import { PlatformAlertService } from '@common/platform-alerts/platform-alert.service';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VexiAttachmentsService } from '../../vexi/vexi-attachments.service';
import { IMPORT_ORIGINAL_MAX_AGE_HOURS } from '../contracts/import-decisions';
import {
  IMPORTS_S3_PREFIX,
  importRunS3Prefix,
  type ImportRunStatus,
} from '../contracts/imports-contract';
import {
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
} from '../common/import-tenant-sql';
import {
  IMPORT_RUN_FINISHED_EVENT,
  type ImportRunFinishedEvent,
} from '../runs/import-run-events';
import {
  IMPORT_CHAT_DECISION_ALERT_HOURS,
  IMPORT_LOAD_FAILURE_CODE,
  IMPORT_SOURCE_CLAIMABLE_STATUSES,
  IMPORT_SOURCE_DELETE_ALERT_ATTEMPTS,
  IMPORT_SOURCE_DELETE_BACKOFF_HOURS,
  IMPORT_SOURCE_DISPOSAL_RUN_BATCH,
  IMPORT_SOURCE_DRAFT_END_STATUSES,
  IMPORT_SOURCE_LIFECYCLE_REASON,
  IMPORT_SOURCE_LOAD_EXIT_STATUSES,
  IMPORT_SOURCE_PENDING_GRACE_MINUTES,
  IMPORT_CLEANUP_SOURCE_BATCH,
  IMPORT_VEX_ATTACHMENT_ORIGIN_PREFIX,
  importChatAttachmentDeletedText,
  importChatAttachmentKeptText,
  importChatAttachmentKeysValue,
  importSourceDeleteBackoffHours,
  parseImportChatAttachmentKeys,
  type ImportChatAttachmentFate,
  type ImportSourceDeleteReason,
} from './import-cleanup.constants';
import { purgeS3Versions } from './import-s3-purge';
import { updateImportSourcesKeepingClock } from './import-source-clock';

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/** `audit_logs.resource` / actions of the importer (§9.3, §11.3). */
const AUDIT_RESOURCE = 'import_run';
export const IMPORT_SOURCE_DELETED_ACTION = 'import.source_deleted';

/** Run facts the disposal needs (always read with an explicit `store_id`). */
interface DisposalRun {
  id: number;
  public_id: string;
  number: number;
  store_id: number;
  organization_id: number;
  user_id: number;
  /** `importer` / `vex` (§9.3 metadata of every import event). */
  origin: string | null;
  status: string;
  failure_code: string | null;
  split_group_id: string | null;
  /** First exit of `applying`; with `updated_at`, when the load ended. */
  completed_at: Date | null;
  updated_at: Date;
}

const RUN_SELECT = {
  id: true,
  public_id: true,
  number: true,
  store_id: true,
  organization_id: true,
  user_id: true,
  origin: true,
  status: true,
  failure_code: true,
  split_group_id: true,
  completed_at: true,
  updated_at: true,
} as const;

interface DisposalSource {
  id: number;
  run_id: number;
  store_id: number;
  organization_id: number;
  s3_key: string | null;
  /** Masked at upload (`import_sources.file_name`) and the hash: §9.3 metadata. */
  file_name: string;
  sha256: string;
  storage_status: string;
  delete_attempts: number;
  /** `deleted_at` / `delete_reason`: whether (and how) the imports/ copy is gone. */
  deleted_at: Date | null;
  delete_reason: string | null;
  origin_ref: string | null;
  chat_attachment_kept: string | null;
}

const SOURCE_SELECT = {
  id: true,
  run_id: true,
  store_id: true,
  organization_id: true,
  s3_key: true,
  file_name: true,
  sha256: true,
  storage_status: true,
  delete_attempts: true,
  deleted_at: true,
  delete_reason: true,
  origin_ref: true,
  chat_attachment_kept: true,
} as const;

/** What one `disposeRun` did. */
export type ImportRunDisposalOutcome =
  /** The run (and, with «Dividir», its whole group) lost its files. */
  | 'deleted'
  /** S3 failed: `delete_failed`, retried by the sweep with backoff. */
  | 'failed'
  /** A sibling of «Dividir» is still alive: the shared object stays. */
  | 'waiting'
  /** Nothing to delete (not due yet, or already deleted). */
  | 'not_due';

interface FilesDeletion {
  outcome: ImportRunDisposalOutcome;
  /** Sources marked `deleted` by this call. */
  deleted: number;
  /** Sources marked `delete_failed` by this call. */
  failed: number;
}

/** A source whose deleted chat attachment still has S3 keys to purge. */
interface ChatKeyRetry {
  id: number;
  run_id: number;
  store_id: number;
  organization_id: number;
  chat_attachment_s3_keys: unknown;
  /** Kept as it was on every write of the keys: it is the original's backoff clock. */
  updated_at: Date;
}

const NOTHING: FilesDeletion = { outcome: 'not_due', deleted: 0, failed: 0 };

export interface ImportSourceDisposalSummary {
  runs: number;
  sources_deleted: number;
  sources_failed: number;
  chat_attachments: number;
  chat_keys_purged: number;
}

/**
 * Why a run's files go now, or `null` while they must stay (§11.3 point 1):
 * the load ended (`completed`, `partial`, a load `failed`, and the undo
 * statuses that only come after them), the draft ended (`cancelled`,
 * `expired`) or the analysis failed. `applying → ready` is not an end: the
 * run is back in review and keeps its original until the 72 h cap.
 */
export function importSourceDisposalReason(run: {
  status: string;
  failure_code: string | null;
}): ImportSourceDeleteReason | null {
  const status = run.status as ImportRunStatus;
  if (IMPORT_SOURCE_LOAD_EXIT_STATUSES.includes(status)) return 'load_finished';
  if (status === 'failed') {
    // Only the failure code tells a load failure: `apply_job_id` survives a
    // `queued/applying → ready` and a later analysis may still fail. Every
    // entry to `failed` carries a code (§13.2); a legacy run without one is
    // treated as an analysis failure, which keeps the chat attachment.
    return run.failure_code === IMPORT_LOAD_FAILURE_CODE ? 'load_finished' : 'analysis_failed';
  }
  if (IMPORT_SOURCE_DRAFT_END_STATUSES.includes(status)) {
    return status === 'cancelled' ? 'cancelled' : 'expired';
  }
  return null;
}

/** Prisma filter of the runs `importSourceDisposalReason` gives a reason. */
const DISPOSABLE_RUN_FILTER = {
  status: {
    in: [
      ...IMPORT_SOURCE_LOAD_EXIT_STATUSES,
      ...IMPORT_SOURCE_DRAFT_END_STATUSES,
      'failed',
    ],
  },
};

/** Prisma filter of the runs that LEFT `applying` (the chat attachment goes, SP22). */
const LOAD_EXIT_RUN_FILTER = {
  OR: [
    { status: { in: [...IMPORT_SOURCE_LOAD_EXIT_STATUSES] } },
    { status: 'failed', failure_code: IMPORT_LOAD_FAILURE_CODE },
  ],
};

/** §9.3: files of an import event (masked name as stored, and sha256). */
function auditFiles(sources: DisposalSource[]): { file_name: string; sha256: string }[] {
  return sources.map((s) => ({ file_name: s.file_name, sha256: s.sha256 }));
}

/** Attachment id of `vex_attachment:<id>`, or null. */
export function importVexAttachmentId(originRef: string | null | undefined): number | null {
  if (!originRef?.startsWith(IMPORT_VEX_ATTACHMENT_ORIGIN_PREFIX)) return null;
  const raw = originRef.slice(IMPORT_VEX_ATTACHMENT_ORIGIN_PREFIX.length);
  if (!/^\d+$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * §11.3, §4.4, SP22 (u2-06): the WORKING copy of an import's file (the
 * original a confirmed run keeps lives in `imports-archive/`, D21, u6-01, and
 * this service never touches it), everything
 * derived from it under `imports/<org>/<store>/<public_id>/` (`pages/` of
 * u4-02 included) and, once the load is over, the Vex chat attachment it
 * came from.
 *
 * - **When:** right after the move that ends the run (`import.run.finished`,
 *   in the process that moved it) and, as the durable net, on every hourly
 *   sweep, which derives what is due from the run status itself — a lost
 *   event or a crash between the move and the delete never keeps a file. At
 *   72 h from the upload every file goes whatever the status (`queued` and
 *   `applying` included: the load reads the staging, not the file).
 * - **How:** the sources go `delete_pending`, then every version of every
 *   object under the prefix is deleted by `VersionId` (a plain delete on a
 *   versioned bucket only adds a marker), then `deleted` + `deleted_at`,
 *   `s3_key = NULL`, `delete_reason` and `import.source_deleted` in
 *   `audit_logs`. An S3 failure → `delete_failed`, `delete_attempts + 1`,
 *   retried with backoff; at 5 attempts one platform alert.
 * - **«Dividir»:** siblings share the object (it lives under the part 1
 *   prefix). Under a lock of the group's runs (`FOR UPDATE`, by id) nothing
 *   happens while a sibling is alive; when none is, every source of the
 *   group goes. The 72 h cap waits for nobody.
 * - **Tenancy:** runs in the worker without a request (next to `ai-scan`,
 *   which leaves a stale static context), so every statement goes through
 *   the unscoped client with an explicit `store_id`, and the only call into
 *   another domain (the chat attachment) runs inside `runIsolated` with the
 *   run's store, organization and user. A prefix is only ever built from the
 *   run row, and a stored key is only used under that tenant's prefix.
 */
@Injectable()
export class ImportSourceDisposalService implements OnModuleInit {
  private readonly logger = new Logger(ImportSourceDisposalService.name);
  /** Last source id read by the sweep, so waiting groups never starve the rest. */
  private sourceCursor = 0;
  /** Same for the chat attachments still undecided (one that keeps failing never blocks the rest). */
  private chatDecisionCursor = 0;
  /** Same for the chat keys whose S3 delete keeps failing. */
  private chatKeysCursor = 0;
  /**
   * Consecutive failed decisions per source (in memory: a restart starts
   * again, the sweep keeps retrying). At every 5 one platform alert, so an
   * attachment with personal data never stays undecided unnoticed.
   */
  private readonly chatDecisionFailures = new Map<number, number>();

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    @Optional() private readonly attachments?: VexiAttachmentsService,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly alerts?: PlatformAlertService,
  ) {}

  /**
   * The optional collaborators keep the unit tests light; in the app they
   * always resolve (global modules). If one ever does not, D5 must not go
   * quiet: say it once at boot.
   */
  onModuleInit(): void {
    const missing = [
      ['VexiAttachmentsService', this.attachments, 'the Vex chat attachments of ended loads are NOT deleted'],
      ['AuditService', this.audit, 'import.source_deleted is NOT recorded'],
      ['PlatformAlertService', this.alerts, 'failed deletes raise NO platform alert'],
    ].filter(([, dep]) => !dep);
    for (const [name, , effect] of missing) {
      this.logger.warn(`${name as string} is not available: ${effect as string}`);
    }
  }

  /**
   * Same job as the move (§11.3 point 3): `import.run.finished` leaves once
   * per end of a run. Never throws: the sweep is the net.
   */
  @OnEvent(IMPORT_RUN_FINISHED_EVENT, { async: true })
  async onRunFinished(event: ImportRunFinishedEvent): Promise<void> {
    try {
      await this.disposeRun(event.run_id, event.store_id);
    } catch (error) {
      this.logger.warn(
        `Import files of run ${event.run_id} not deleted after its end (the sweep retries): ${(error as Error)?.message}`,
      );
    }
  }

  /**
   * Deletes the files of one run (or of its «Dividir» group) when due, and
   * then decides the Vex chat attachment of a load that ended. `maxAge`
   * (the sweep's 72 h cap) deletes whatever the status.
   */
  async disposeRun(
    runId: number,
    storeId: number,
    now: Date = new Date(),
    opts: { maxAge?: boolean } = {},
  ): Promise<ImportRunDisposalOutcome> {
    return (await this.dispose(runId, storeId, now, opts)).outcome;
  }

  private async dispose(
    runId: number,
    storeId: number,
    now: Date,
    opts: { maxAge?: boolean },
  ): Promise<FilesDeletion> {
    const db = this.prisma.withoutScope();
    const run = (await db.import_runs.findFirst({
      where: { id: runId, store_id: storeId },
      select: RUN_SELECT,
    })) as DisposalRun | null;
    if (!run) return NOTHING;
    if (!opts.maxAge && !importSourceDisposalReason(run)) return NOTHING;

    const members = run.split_group_id
      ? await this.claimGroup(run, opts.maxAge === true)
      : await this.claimRuns([run]);
    const result: FilesDeletion = members
      ? await this.deleteFiles(members, now)
      : { outcome: 'waiting', deleted: 0, failed: 0 };
    // The chat attachment goes once its load ended and, with «Dividir»,
    // once no sibling is alive either (`decideChatAttachments` checks it).
    for (const member of members ?? [run]) {
      if (importSourceDisposalReason(member) === 'load_finished') {
        await this.decideChatAttachments(member, now);
      }
    }
    return result;
  }

  /**
   * Hourly net (`ImportCleanupCron`): runs with sources still holding a file
   * whose end or 72 h cap has come, then chat attachments of ended loads
   * still undecided, then chat keys whose S3 delete failed (with backoff).
   */
  async sweep(now: Date = new Date()): Promise<ImportSourceDisposalSummary> {
    const summary: ImportSourceDisposalSummary = {
      runs: 0,
      sources_deleted: 0,
      sources_failed: 0,
      chat_attachments: 0,
      chat_keys_purged: 0,
    };
    const db = this.prisma.withoutScope();
    const cutoff = new Date(now.getTime() - IMPORT_ORIGINAL_MAX_AGE_HOURS * HOUR_MS);
    // Read before the originals are handled: a key purge written now waits
    // for its own backoff, never retried in the same pass.
    const keyRows = await this.findChatKeyRetries(now);

    const rows = (await db.import_sources.findMany({
      where: {
        id: { gt: this.sourceCursor },
        deleted_at: null,
        AND: [
          this.retryReadyFilter(now),
          { OR: [{ created_at: { lte: cutoff } }, { run: DISPOSABLE_RUN_FILTER }] },
        ],
      },
      select: { id: true, run_id: true, store_id: true, created_at: true },
      orderBy: { id: 'asc' },
      take: IMPORT_CLEANUP_SOURCE_BATCH,
    })) as { id: number; run_id: number; store_id: number; created_at: Date }[];
    const due = new Map<string, { run_id: number; store_id: number; maxAge: boolean }>();
    let lastId: number | null = null;
    for (const r of rows) {
      const key = `${r.store_id}:${r.run_id}`;
      if (!due.has(key) && due.size >= IMPORT_SOURCE_DISPOSAL_RUN_BATCH) break;
      const entry = due.get(key) ?? { run_id: r.run_id, store_id: r.store_id, maxAge: false };
      if (r.created_at.getTime() <= cutoff.getTime()) entry.maxAge = true;
      due.set(key, entry);
      lastId = r.id;
    }
    // The next sweep starts after the last source of a run handled here; at
    // the end of the table it wraps (waiting groups never starve the rest).
    const stoppedEarly = lastId !== null && lastId !== rows[rows.length - 1]?.id;
    this.sourceCursor =
      stoppedEarly || rows.length >= IMPORT_CLEANUP_SOURCE_BATCH ? (lastId ?? 0) : 0;

    for (const entry of due.values()) {
      try {
        const result = await this.dispose(entry.run_id, entry.store_id, now, {
          maxAge: entry.maxAge,
        });
        if (result.outcome === 'deleted' || result.outcome === 'failed') summary.runs++;
        summary.sources_deleted += result.deleted;
        summary.sources_failed += result.failed;
      } catch (error) {
        this.logger.warn(
          `Import files of run ${entry.run_id} (store ${entry.store_id}) not deleted: ${(error as Error)?.message}`,
        );
      }
    }

    summary.chat_attachments = await this.sweepChatAttachments(now);
    summary.chat_keys_purged = await this.retryChatAttachmentKeys(keyRows, now);
    return summary;
  }

  // ─── Claim ────────────────────────────────────────────────────────────────

  /** Single run: its sources with a file go `delete_pending`. */
  private async claimRuns(runs: DisposalRun[]): Promise<DisposalRun[]> {
    const db = this.prisma.withoutScope();
    for (const run of runs) {
      await db.import_sources.updateMany({
        where: {
          run_id: run.id,
          store_id: run.store_id,
          storage_status: { in: [...IMPORT_SOURCE_CLAIMABLE_STATUSES] },
          // A source F0 already deleted keeps `deleted_at` (and its real time).
          deleted_at: null,
        },
        data: { storage_status: 'delete_pending' },
      });
    }
    return runs;
  }

  /**
   * «Dividir» (§11.3 point 1b): locks the group's runs in id order and, only
   * when no sibling is alive (or at the 72 h cap), moves EVERY source of the
   * group to `delete_pending` in the same transaction. `null` = wait.
   */
  private async claimGroup(run: DisposalRun, maxAge: boolean): Promise<DisposalRun[] | null> {
    const store = { store_id: run.store_id };
    const groupId = run.split_group_id as string;
    return this.prisma.withoutScope().$transaction(async (tx: Prisma.TransactionClient) => {
      await importScopedQueryRaw(
        tx,
        importScopedSql`SELECT "id" FROM "import_runs"
          WHERE "split_group_id" = ${groupId}::uuid AND ${tenantSql(store)}
          ORDER BY "id" FOR UPDATE`,
      );
      const members = (await tx.import_runs.findMany({
        where: { split_group_id: groupId, store_id: run.store_id },
        select: RUN_SELECT,
        orderBy: { id: 'asc' },
      })) as DisposalRun[];
      if (!maxAge && members.some((m) => importSourceDisposalReason(m) === null)) {
        return null;
      }
      await tx.import_sources.updateMany({
        where: {
          store_id: run.store_id,
          run_id: { in: members.map((m) => m.id) },
          storage_status: { in: [...IMPORT_SOURCE_CLAIMABLE_STATUSES] },
          deleted_at: null,
        },
        data: { storage_status: 'delete_pending' },
      });
      return members;
    });
  }

  // ─── Delete ───────────────────────────────────────────────────────────────

  /**
   * Deletes every version under the prefixes of the claimed runs and marks
   * their sources. Prefixes come ONLY from the run rows (with «Dividir» the
   * shared object lives under the part 1 prefix, a member of the group). A
   * stored key outside every member prefix is an anomaly (for example a part
   * 2 whose run lost its `split_group_id`): it is never deleted here — it may
   * belong to a run still alive — and the S3 lifecycle rule (4 days) is the net.
   * A key not even under `imports/` has no such net: it is never marked
   * deleted; it fails (`delete_failed`, backoff, alert at 5) until someone
   * looks at it.
   */
  private async deleteFiles(members: DisposalRun[], now: Date): Promise<FilesDeletion> {
    const db = this.prisma.withoutScope();
    const storeId = members[0].store_id;
    let sources = (await db.import_sources.findMany({
      where: {
        store_id: storeId,
        run_id: { in: members.map((m) => m.id) },
        storage_status: 'delete_pending',
      },
      select: SOURCE_SELECT,
      orderBy: { id: 'asc' },
    })) as DisposalSource[];
    if (sources.length === 0) return NOTHING;

    const prefixes = new Set<string>();
    for (const m of members) prefixes.add(importRunS3Prefix(m.organization_id, m.store_id, m.public_id));
    const unreachable = sources.filter(
      (s) => s.s3_key && !s.s3_key.startsWith(IMPORTS_S3_PREFIX),
    );
    if (unreachable.length > 0) {
      await this.recordFailure(
        members,
        unreachable,
        new Error(
          `stored key outside ${IMPORTS_S3_PREFIX}: no S3 lifecycle rule covers it, review it by hand`,
        ),
      );
      const unreachableIds = new Set(unreachable.map((s) => s.id));
      sources = sources.filter((s) => !unreachableIds.has(s.id));
      if (sources.length === 0) {
        return { outcome: 'failed', deleted: 0, failed: unreachable.length };
      }
    }
    const outside = sources.filter(
      (s) => s.s3_key && ![...prefixes].some((prefix) => s.s3_key!.startsWith(prefix)),
    );
    if (outside.length > 0) {
      this.logger.warn(
        `Import sources ${outside.map((s) => s.id).join(',')} (store ${storeId}) point outside their runs' prefix under ${IMPORTS_S3_PREFIX}; left to the S3 lifecycle rule`,
      );
    }
    const outsideIds = new Set(outside.map((s) => s.id));

    let complete = true;
    try {
      for (const prefix of prefixes) {
        const result = await purgeS3Versions(this.s3, prefix);
        complete = complete && result.complete;
      }
    } catch (error) {
      const failed = await this.recordFailure(members, sources, error);
      return { outcome: 'failed', deleted: 0, failed: failed + unreachable.length };
    }
    if (!complete) {
      // A huge prefix: what was listed is gone; the sources stay
      // `delete_pending` and the sweep continues after the grace. Not a failure.
      this.logger.log(
        `Import files of runs ${members.map((m) => m.id).join(',')} (store ${members[0].store_id}) continue next sweep`,
      );
      return { outcome: 'waiting', deleted: 0, failed: unreachable.length };
    }

    let deleted = 0;
    for (const m of members) {
      const reason: ImportSourceDeleteReason = importSourceDisposalReason(m) ?? 'max_age';
      const own = sources.filter((s) => s.run_id === m.id);
      const purged = own.filter((s) => !outsideIds.has(s.id));
      const kept = own.filter((s) => outsideIds.has(s.id));
      if (purged.length > 0) {
        // `delete_attempts` keeps the original's own failures (the chat keys
        // count theirs inside `chat_attachment_s3_keys`).
        const res = await db.import_sources.updateMany({
          where: {
            store_id: m.store_id,
            id: { in: purged.map((s) => s.id) },
            storage_status: 'delete_pending',
          },
          data: {
            storage_status: 'deleted',
            deleted_at: now,
            s3_key: null,
            delete_reason: reason,
          },
        });
        deleted += res.count;
        if (res.count > 0) {
          await this.auditDeleted(m, {
            scope: 'original',
            reason,
            sources: res.count,
            split_group: m.split_group_id !== null,
            files: auditFiles(purged),
          });
        }
      }
      if (kept.length > 0) {
        // The object was NOT deleted here (it may belong to a live run): the
        // row keeps its key, says why (`lifecycle_rule`) and is never claimed
        // again; the 4-day S3 rule removes it. The audit says so too.
        const res = await db.import_sources.updateMany({
          where: {
            store_id: m.store_id,
            id: { in: kept.map((s) => s.id) },
            storage_status: 'delete_pending',
          },
          data: {
            storage_status: 'deleted',
            deleted_at: now,
            delete_reason: IMPORT_SOURCE_LIFECYCLE_REASON,
          },
        });
        if (res.count > 0) {
          await this.auditDeleted(m, {
            scope: 'original',
            reason,
            sources: res.count,
            split_group: m.split_group_id !== null,
            left_to_lifecycle: true,
            files: auditFiles(kept),
          });
        }
      }
    }
    return { outcome: 'deleted', deleted, failed: unreachable.length };
  }

  private async recordFailure(
    members: DisposalRun[],
    sources: DisposalSource[],
    error: unknown,
  ): Promise<number> {
    const db = this.prisma.withoutScope();
    const message = (error as Error)?.message ?? String(error);
    const storeId = members[0].store_id;
    const res = await db.import_sources.updateMany({
      where: {
        store_id: storeId,
        id: { in: sources.map((s) => s.id) },
        storage_status: 'delete_pending',
      },
      data: { storage_status: 'delete_failed', delete_attempts: { increment: 1 } },
    });
    this.logger.warn(
      `Import original not deleted (store ${storeId}, runs ${members.map((m) => m.id).join(',')}): ${message}`,
    );
    const after = (await db.import_sources.findMany({
      where: { store_id: storeId, id: { in: sources.map((s) => s.id) } },
      select: { id: true, delete_attempts: true },
    })) as { id: number; delete_attempts: number }[];
    for (const s of after) {
      if (s.delete_attempts > 0 && s.delete_attempts % IMPORT_SOURCE_DELETE_ALERT_ATTEMPTS === 0) {
        this.raiseAlert(members[0], s.id, s.delete_attempts, message, 'original');
      }
    }
    return res.count;
  }

  // ─── Vex chat attachment (SP22) ───────────────────────────────────────────

  /**
   * Chat attachments of a run that left `applying`, still undecided. With
   * «Dividir» the siblings share the source, so — like the shared object —
   * the attachment waits until no run of the group is alive (whatever the
   * 72 h cap: the cap is about the imports/ copy, never about the chat).
   */
  private async decideChatAttachments(run: DisposalRun, now: Date): Promise<number> {
    const db = this.prisma.withoutScope();
    if (run.split_group_id && (await this.splitGroupAlive(run))) return 0;
    const sources = (await db.import_sources.findMany({
      where: {
        run_id: run.id,
        store_id: run.store_id,
        origin_ref: { startsWith: IMPORT_VEX_ATTACHMENT_ORIGIN_PREFIX },
        chat_attachment_kept: null,
      },
      select: SOURCE_SELECT,
      orderBy: { id: 'asc' },
    })) as DisposalSource[];
    let decided = 0;
    for (const source of sources) {
      if (await this.decideChatAttachment(run, source, now)) decided++;
    }
    return decided;
  }

  /** Whether a run of `run`'s «Dividir» group has not ended yet. */
  private async splitGroupAlive(run: DisposalRun): Promise<boolean> {
    const members = (await this.prisma.withoutScope().import_runs.findMany({
      where: { split_group_id: run.split_group_id, store_id: run.store_id },
      select: RUN_SELECT,
    })) as DisposalRun[];
    return members.some((m) => importSourceDisposalReason(m) === null);
  }

  /**
   * Whether a «Dividir» sibling of `run` already deleted the chat attachment
   * `source` shares with it (the attachment row is gone because of it).
   */
  private async deletedBySibling(run: DisposalRun, source: DisposalSource): Promise<boolean> {
    if (!run.split_group_id || !source.origin_ref) return false;
    const sibling = await this.prisma.withoutScope().import_sources.findFirst({
      where: {
        store_id: run.store_id,
        origin_ref: source.origin_ref,
        chat_attachment_kept: 'deleted',
        run_id: { not: run.id },
        run: { split_group_id: run.split_group_id, store_id: run.store_id },
      },
      select: { id: true },
    });
    return sibling !== null;
  }

  private async decideChatAttachment(
    run: DisposalRun,
    source: DisposalSource,
    now: Date,
  ): Promise<boolean> {
    const db = this.prisma.withoutScope();
    const attachmentId = importVexAttachmentId(source.origin_ref);
    // `updated_at` is the original's clock (backoff, grace): never moved here.
    const mark = async (fate: ImportChatAttachmentFate) => ({
      count: await updateImportSourcesKeepingClock(
        db,
        { id: source.id, store_id: run.store_id, chat_attachment_kept: null },
        { chat_attachment_kept: fate },
      ),
    });
    if (!attachmentId || !this.attachments) {
      if (!attachmentId) await mark('missing');
      return !attachmentId;
    }
    const attachments = this.attachments;
    try {
      const result = await RequestContextService.runIsolated(
        {
          store_id: run.store_id,
          organization_id: run.organization_id,
          user_id: run.user_id,
          is_super_admin: false,
          is_owner: false,
          request_id: `import-cleanup-${randomUUID()}`,
        },
        () =>
          attachments.deleteImportedAttachment({
            storeId: run.store_id,
            organizationId: run.organization_id,
            attachmentId,
            runPublicId: run.public_id,
            now,
          }),
      );
      if (result.outcome === 'kept_linked') {
        // `import.source_deleted` with `linked` says the imports/ copy is
        // gone: while it still waits (a «Dividir» sibling alive, an S3
        // failure) nothing is decided yet; the attachment is kept anyway and
        // the decision comes again once the copy is deleted.
        if (source.storage_status !== 'deleted' && source.deleted_at == null) {
          this.chatDecisionFailures.delete(source.id);
          return false;
        }
        const res = await mark('linked');
        if (res.count > 0) {
          await this.auditDeleted(run, {
            scope: 'imports_copy',
            chat_attachment_kept: 'linked',
            ...(source.delete_reason === IMPORT_SOURCE_LIFECYCLE_REASON
              ? { left_to_lifecycle: true }
              : {}),
            linked_entity_type: result.linked_entity_type,
            linked_entity_id: result.linked_entity_id,
            chat_notice: importChatAttachmentKeptText(result.linked_entity_type),
            files: auditFiles([source]),
          });
        }
      } else if (result.outcome === 'deleted') {
        // `chat_attachment_kept = 'deleted'` was set in the attachment's own
        // transaction, together with the keys still to purge.
        await this.auditDeleted(run, {
          scope: 'chat_attachment',
          chat_attachment_kept: 'deleted',
          objects_pending: result.objects_pending,
          chat_notice: importChatAttachmentDeletedText(run.number),
          files: auditFiles([source]),
        });
      } else if (result.outcome === 'not_eligible') {
        // The run moved again (e.g. a `partial` resumed to `queued`) after we
        // read it: nothing is decided, its next end (or the sweep) decides.
        this.chatDecisionFailures.delete(source.id);
        return false;
      } else {
        // A «Dividir» sibling deleted the shared attachment: same fate (its
        // own `import.source_deleted` already tells the chat).
        await mark((await this.deletedBySibling(run, source)) ? 'deleted' : 'missing');
      }
      this.chatDecisionFailures.delete(source.id);
      return true;
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      this.logger.warn(
        `Chat attachment of import ${run.public_id} not decided (the sweep retries): ${message}`,
      );
      const failures = (this.chatDecisionFailures.get(source.id) ?? 0) + 1;
      this.chatDecisionFailures.set(source.id, failures);
      // The in-memory count is lost on a restart; the age of the load end is
      // not: past it every failure alerts (an open alert groups them).
      const endedAt = run.completed_at ?? run.updated_at;
      const overdue =
        now.getTime() - endedAt.getTime() >= IMPORT_CHAT_DECISION_ALERT_HOURS * HOUR_MS;
      if (overdue || failures % IMPORT_SOURCE_DELETE_ALERT_ATTEMPTS === 0) {
        this.raiseAlert(run, source.id, failures, message, 'chat_decision');
      }
      return false;
    }
  }

  /**
   * Ended loads whose chat attachment the post-move job never got to. Walks
   * with a cursor: a batch whose decisions keep failing never starves the
   * sources after it (at the end of the table it wraps).
   */
  private async sweepChatAttachments(now: Date): Promise<number> {
    const db = this.prisma.withoutScope();
    const pending = (await db.import_sources.findMany({
      where: {
        id: { gt: this.chatDecisionCursor },
        origin_ref: { startsWith: IMPORT_VEX_ATTACHMENT_ORIGIN_PREFIX },
        chat_attachment_kept: null,
        run: LOAD_EXIT_RUN_FILTER,
      },
      select: { id: true, run_id: true, store_id: true },
      orderBy: { id: 'asc' },
      take: IMPORT_SOURCE_DISPOSAL_RUN_BATCH,
    })) as { id: number; run_id: number; store_id: number }[];
    this.chatDecisionCursor =
      pending.length < IMPORT_SOURCE_DISPOSAL_RUN_BATCH ? 0 : pending[pending.length - 1].id;
    const seen = new Set<string>();
    let decided = 0;
    for (const p of pending) {
      const key = `${p.store_id}:${p.run_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const run = (await db.import_runs.findFirst({
        where: { id: p.run_id, store_id: p.store_id },
        select: RUN_SELECT,
      })) as DisposalRun | null;
      if (run && importSourceDisposalReason(run) === 'load_finished') {
        decided += await this.decideChatAttachments(run, now);
      }
    }
    return decided;
  }

  /**
   * Keys of deleted chat attachments whose S3 delete failed (§10.2). Their
   * retries have their OWN counter and clock inside `chat_attachment_s3_keys`
   * (same 1/2/4/8/12 h backoff and alert at 5 as the original, §11.3 point 4):
   * the due check reads them here, after a bounded read with a cursor.
   */
  private async findChatKeyRetries(now: Date): Promise<ChatKeyRetry[]> {
    if (!this.attachments) return [];
    const db = this.prisma.withoutScope();
    const rows = (await db.import_sources.findMany({
      where: {
        id: { gt: this.chatKeysCursor },
        chat_attachment_s3_keys: { not: Prisma.AnyNull },
      },
      select: {
        id: true,
        run_id: true,
        store_id: true,
        organization_id: true,
        chat_attachment_s3_keys: true,
        updated_at: true,
      },
      orderBy: { id: 'asc' },
      take: IMPORT_SOURCE_DISPOSAL_RUN_BATCH,
    })) as ChatKeyRetry[];
    this.chatKeysCursor =
      rows.length < IMPORT_SOURCE_DISPOSAL_RUN_BATCH ? 0 : rows[rows.length - 1].id;
    return rows.filter((row) => {
      const pending = parseImportChatAttachmentKeys(row.chat_attachment_s3_keys);
      if (!pending) return false;
      // No sweep failure yet: the write that saved the keys (or counted the
      // first failed purge after the attachment's commit) is the reference.
      const since = pending.failed_at ? new Date(pending.failed_at) : row.updated_at;
      const wait = importSourceDeleteBackoffHours(pending.attempts) * HOUR_MS;
      return now.getTime() - since.getTime() >= wait;
    });
  }

  private async retryChatAttachmentKeys(rows: ChatKeyRetry[], now: Date): Promise<number> {
    if (!this.attachments || rows.length === 0) return 0;
    const attachments = this.attachments;
    const db = this.prisma.withoutScope();
    let purged = 0;
    for (const row of rows) {
      const pending = parseImportChatAttachmentKeys(row.chat_attachment_s3_keys);
      if (!pending) continue;
      const run = (await db.import_runs.findFirst({
        where: { id: row.run_id, store_id: row.store_id },
        select: RUN_SELECT,
      })) as DisposalRun | null;
      // `updated_at` never moves: the original's backoff (`delete_failed`)
      // reads it. It is re-read at the write, so an original that failed in
      // this same pass keeps its new clock (never set back to `row.updated_at`).
      const where = { id: row.id, store_id: row.store_id };
      try {
        const tenant = { storeId: row.store_id, organizationId: row.organization_id };
        const result = await RequestContextService.runIsolated(
          {
            store_id: row.store_id,
            organization_id: row.organization_id,
            user_id: run?.user_id,
            is_super_admin: false,
            is_owner: false,
            request_id: `import-cleanup-${randomUUID()}`,
          },
          () => attachments.purgeImportedAttachmentObjects(tenant, pending.keys),
        );
        // A key outside the store's attachments is never deleted and never
        // dropped: it fails every attempt until the alert makes someone look.
        if (result.skipped.length > 0) {
          throw new Error(
            `${result.skipped.length} key(s) outside the store's ai-attachments/, not deleted: review them by hand`,
          );
        }
        // A key with more versions than one call lists stays and counts as
        // an attempt: backoff, and an alert if it never finishes.
        if (!result.complete) {
          throw new Error('version listing incomplete, the keys stay for the next attempt');
        }
        await updateImportSourcesKeepingClock(db, where, {
          chat_attachment_s3_keys: Prisma.DbNull,
        });
        purged++;
      } catch (error) {
        const message = (error as Error)?.message ?? String(error);
        const attempts = pending.attempts + 1;
        await updateImportSourcesKeepingClock(db, where, {
          chat_attachment_s3_keys: importChatAttachmentKeysValue(pending.keys, attempts, now),
        });
        this.logger.warn(`Chat attachment objects of source ${row.id} not deleted: ${message}`);
        if (attempts % IMPORT_SOURCE_DELETE_ALERT_ATTEMPTS === 0 && run) {
          this.raiseAlert(run, row.id, attempts, message, 'chat_attachment');
        }
      }
    }
    return purged;
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  /**
   * Sources the sweep may take now: with a file and not claimed, a claim
   * older than the grace (its job died) or a failure whose backoff elapsed.
   */
  private retryReadyFilter(now: Date): Prisma.import_sourcesWhereInput {
    const ago = (ms: number) => new Date(now.getTime() - ms);
    const backoff = IMPORT_SOURCE_DELETE_BACKOFF_HOURS;
    // Attempt n waits backoff[n - 1]; the last step covers every later attempt.
    const failed: Prisma.import_sourcesWhereInput[] = backoff.map((hours, i) => ({
      storage_status: 'delete_failed',
      delete_attempts: i === backoff.length - 1 ? { gte: i + 1 } : i + 1,
      updated_at: { lte: ago(hours * HOUR_MS) },
    }));
    return {
      OR: [
        { storage_status: { in: ['pending_upload', 'stored'] } },
        {
          storage_status: 'delete_pending',
          updated_at: { lte: ago(IMPORT_SOURCE_PENDING_GRACE_MINUTES * MINUTE_MS) },
        },
        ...failed,
      ],
    };
  }

  private async auditDeleted(run: DisposalRun, metadata: Record<string, unknown>): Promise<void> {
    if (!this.audit) return;
    await this.audit.log({
      userId: run.user_id,
      storeId: run.store_id,
      organizationId: run.organization_id,
      action: IMPORT_SOURCE_DELETED_ACTION,
      resource: AUDIT_RESOURCE,
      resourceId: run.id,
      // §9.3: every import event carries `public_id` and `origin`. The
      // `entry_point` (§11.5) is not persisted on the run yet.
      metadata: { public_id: run.public_id, origin: run.origin ?? null, ...metadata },
    });
  }

  private raiseAlert(
    run: DisposalRun,
    sourceId: number,
    attempts: number,
    message: string,
    what: 'original' | 'chat_attachment' | 'chat_decision',
  ): void {
    this.alerts?.capture({
      source: 'job',
      process: 'cron import-retention-sweep · borrado de archivos del importador',
      errorType: 'IMPORT_SOURCE_DELETE_FAILED',
      severity: 'critical',
      title:
        what === 'original'
          ? 'El importador no logra borrar la copia de trabajo del archivo de una importación'
          : what === 'chat_attachment'
            ? 'El importador no logra borrar el adjunto del chat de una importación'
            : 'El importador no logra decidir qué hacer con el adjunto del chat de una importación',
      message: `Tras ${attempts} intentos sigue fallando: ${message}`.slice(0, 500),
      details: { source_id: sourceId, run_id: run.id, attempts, what },
      storeId: run.store_id,
      organizationId: run.organization_id,
      groupKey: 'import-source-delete-failed',
      context: {
        module: 'Importador',
        action: 'borrar la copia de trabajo del archivo de la importación (el original conservado no se toca, D21)',
        origin: 'cron:import-retention-sweep',
      },
    });
  }
}
