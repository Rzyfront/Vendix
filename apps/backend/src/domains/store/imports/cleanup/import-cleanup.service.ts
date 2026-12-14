import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { isSafeS3Key } from '@common/helpers/s3-url.helper';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  IMPORT_LIMITS,
  IMPORT_ORIGINAL_MAX_AGE_HOURS,
  undoWindowCutoff,
} from '../contracts/import-decisions';
import { IMPORTS_S3_PREFIX } from '../contracts/imports-contract';
import {
  IMPORT_CLEANUP_BUSY_STATUSES,
  IMPORT_CLEANUP_CANCELLED_STATUSES,
  IMPORT_CLEANUP_EXPIRABLE_STATUSES,
  IMPORT_CLEANUP_RECONCILED_NEEDS_INPUT_REASONS,
  IMPORT_CLEANUP_FINISHED_STATUSES,
  IMPORT_CLEANUP_ITEM_CHUNK,
  IMPORT_CLEANUP_ITEM_MAX_CHUNKS,
  IMPORT_CLEANUP_RUN_BATCH,
  IMPORT_CLEANUP_SOURCE_BATCH,
  IMPORT_CLEANUP_STAGING_CHUNK,
  IMPORT_CLEANUP_STAGING_MAX_CHUNKS,
  LEGACY_TEMP_MAX_PAGES_PER_PREFIX,
  LEGACY_TEMP_PREFIXES,
  LEGACY_TEMP_RETENTION_DAYS,
} from './import-cleanup.constants';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * The contract anchors the undo window on `completed_at` (D15,
 * `UNDO_WINDOW_ANCHOR`), a column the u1-01 migration adds. Until then this
 * job keeps counting from `updated_at`; u2-11 switches it to the contract
 * anchor.
 */
const CLEANUP_UNDO_ANCHOR = 'updated_at' as const;

export interface ImportCleanupSummary {
  /** Unconfirmed runs moved to `expired`. */
  runs_expired: number;
  /** Runs whose staging was purged. */
  staging_runs: number;
  /** Staging rows deleted. */
  staging_rows: number;
  /** Run items whose `before`/`receipt` were cleared. */
  undo_items_cleared: number;
  /** Original files deleted from S3 and marked `deleted_at`. */
  sources_deleted: number;
  /** Original files whose S3 delete failed (retried next sweep). */
  sources_failed: number;
  /** Steps that threw (logged); the other steps still ran. */
  errors: string[];
}

export interface LegacyTempPrefixResult {
  prefix: string;
  scanned: number;
  deleted: number;
  failed: number;
  /** `true` when the listing reached the end of the prefix this sweep. */
  completed: boolean;
}

/**
 * Retention of the universal importer (ODD importador-universal T0.6, S12,
 * §7 «Vida y borrado», §9.1 «Retención»):
 *
 * - Unconfirmed runs past 24 h become `expired`; staging goes 24 h after an
 *   unconfirmed or cancelled run starts and 7 days after a load finishes.
 * - The original file goes from S3 at 72 h at most (D5); the `import_sources` row
 *   keeps `sha256`, name, size and type, and gets `deleted_at`.
 * - At the end of the undo window (Q2, 7 days) `before` and `receipt` become
 *   null; the item row stays as the audit trail.
 * - Legacy temp prefixes (`ai-scans/`, `tmp/bulk-*`) are deleted by age.
 *
 * Cross-tenant by nature (it runs in the worker without a request context),
 * so it uses `withoutScope()` like the other sweeps, and every write carries
 * the `store_id` it read. Every step is bounded per call and idempotent: the
 * next sweep continues where this one stopped.
 */
@Injectable()
export class ImportCleanupService {
  private readonly logger = new Logger(ImportCleanupService.name);
  /** Last key seen per legacy prefix, so a long prefix is walked across sweeps. */
  private readonly legacyCursor = new Map<string, string>();
  /**
   * Last `import_sources.id` handled, so sources whose delete keeps failing
   * never block the ones after them; wraps to the start at the end.
   */
  private sourceCursor = 0;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
  ) {}

  /** Database and `imports/` retention. One failing step never stops the others. */
  async sweep(now: Date = new Date()): Promise<ImportCleanupSummary> {
    const summary: ImportCleanupSummary = {
      runs_expired: 0,
      staging_runs: 0,
      staging_rows: 0,
      undo_items_cleared: 0,
      sources_deleted: 0,
      sources_failed: 0,
      errors: [],
    };

    await this.step(summary, 'expire', async () => {
      summary.runs_expired = await this.expireUnconfirmedRuns(now);
    });
    await this.step(summary, 'staging', async () => {
      const r = await this.purgeStaging(now);
      summary.staging_runs = r.runs;
      summary.staging_rows = r.rows;
    });
    await this.step(summary, 'undo-data', async () => {
      summary.undo_items_cleared = await this.clearExpiredUndoData(now);
    });
    await this.step(summary, 'original-files', async () => {
      const r = await this.purgeOriginalFiles(now);
      summary.sources_deleted = r.deleted;
      summary.sources_failed = r.failed;
    });

    const touched =
      summary.runs_expired +
      summary.staging_rows +
      summary.undo_items_cleared +
      summary.sources_deleted +
      summary.sources_failed;
    if (touched > 0) {
      this.logger.log(
        `Import retention: expired=${summary.runs_expired} ` +
          `staging_runs=${summary.staging_runs} staging_rows=${summary.staging_rows} ` +
          `undo_cleared=${summary.undo_items_cleared} ` +
          `files_deleted=${summary.sources_deleted} files_failed=${summary.sources_failed}`,
      );
    }
    return summary;
  }

  /** Runs still waiting for the user past their life become `expired`. */
  async expireUnconfirmedRuns(now: Date): Promise<number> {
    const cutoff = new Date(
      now.getTime() - IMPORT_LIMITS.unconfirmedStagingTtlHours * HOUR_MS,
    );
    const plain = IMPORT_CLEANUP_EXPIRABLE_STATUSES.filter((status) => status !== 'needs_input');
    const res = await this.prisma.withoutScope().import_runs.updateMany({
      where: {
        // Never a run that already wrote data (a continuation keeps its
        // «Deshacer», §13.2) nor one waiting for approval: both belong to
        // the load reconciler (u2-07), which moves them with the guard of
        // u0-03 and its hooks (bell, `import.run.finished`). Neither one
        // holding a Vex row reservation: only the reconciler's move emits the
        // `import.run.finished` that gives it back (u5-12a).
        completed_at: null,
        vex_row_reservation: { equals: Prisma.AnyNull },
        AND: [
          {
            OR: [
              { status: { in: plain } },
              {
                status: 'needs_input',
                OR: [
                  { needs_input_reason: null },
                  { needs_input_reason: { notIn: [...IMPORT_CLEANUP_RECONCILED_NEEDS_INPUT_REASONS] } },
                ],
              },
            ],
          },
          {
            OR: [
              // An explicit expiry wins; otherwise the run lives 24 h from creation.
              { expires_at: { lte: now } },
              { expires_at: null, created_at: { lte: cutoff } },
            ],
          },
        ],
      },
      data: { status: 'expired' },
    });
    return res.count;
  }

  /** Deletes the staging rows of runs past their staging life, in chunks. */
  async purgeStaging(now: Date): Promise<{ runs: number; rows: number }> {
    const db = this.prisma.withoutScope();
    const unconfirmedCutoff = new Date(
      now.getTime() - IMPORT_LIMITS.unconfirmedStagingTtlHours * HOUR_MS,
    );
    const finishedCutoff = new Date(
      now.getTime() - IMPORT_LIMITS.completedStagingTtlDays * DAY_MS,
    );

    const runs = await db.import_runs.findMany({
      where: {
        staging_rows: { some: {} },
        OR: [
          { status: 'expired' },
          {
            status: { in: [...IMPORT_CLEANUP_CANCELLED_STATUSES] },
            created_at: { lte: unconfirmedCutoff },
          },
          {
            status: { in: [...IMPORT_CLEANUP_FINISHED_STATUSES] },
            [CLEANUP_UNDO_ANCHOR]: { lte: finishedCutoff },
          },
        ],
      },
      select: { id: true, store_id: true },
      orderBy: { id: 'asc' },
      take: IMPORT_CLEANUP_RUN_BATCH,
    });

    // Bounded per sweep (a run holds up to 50.000 rows); the next sweep
    // continues, since a run keeps matching while it has staging rows.
    let rows = 0;
    let chunks = 0;
    for (const run of runs) {
      while (chunks < IMPORT_CLEANUP_STAGING_MAX_CHUNKS) {
        chunks++;
        const chunk = await db.import_staging_rows.findMany({
          where: { run_id: run.id, store_id: run.store_id },
          select: { id: true },
          orderBy: { id: 'asc' },
          take: IMPORT_CLEANUP_STAGING_CHUNK,
        });
        if (chunk.length === 0) break;
        const res = await db.import_staging_rows.deleteMany({
          where: {
            id: { in: chunk.map((r) => r.id) },
            run_id: run.id,
            store_id: run.store_id,
          },
        });
        rows += res.count;
        if (chunk.length < IMPORT_CLEANUP_STAGING_CHUNK) break;
      }
    }
    return { runs: runs.length, rows };
  }

  /**
   * At the end of the undo window `before` and `receipt` become null. The
   * window is counted from `CLEANUP_UNDO_ANCHOR` of the run (shared with the
   * undo service), so a run still being applied or reverted keeps its undo
   * data. Expired runs are picked first (few rows) and their items are then
   * cleared by `run_id`, which is indexed: the item table keeps growing as
   * the audit trail and is never scanned by date.
   */
  async clearExpiredUndoData(now: Date): Promise<number> {
    const db = this.prisma.withoutScope();
    const cutoff = undoWindowCutoff(now);
    const hasUndoData = {
      OR: [
        { before: { not: Prisma.AnyNull } },
        { receipt: { not: Prisma.AnyNull } },
      ],
    };

    const runs = await db.import_runs.findMany({
      where: {
        status: { notIn: [...IMPORT_CLEANUP_BUSY_STATUSES] },
        [CLEANUP_UNDO_ANCHOR]: { lte: cutoff },
        items: { some: hasUndoData },
      },
      select: { id: true, store_id: true },
      orderBy: { id: 'asc' },
      take: IMPORT_CLEANUP_RUN_BATCH,
    });

    let cleared = 0;
    let chunks = 0;
    for (const run of runs) {
      while (chunks < IMPORT_CLEANUP_ITEM_MAX_CHUNKS) {
        chunks++;
        const items = await db.import_run_items.findMany({
          where: {
            run_id: run.id,
            store_id: run.store_id,
            created_at: { lte: cutoff },
            ...hasUndoData,
          },
          select: { id: true },
          orderBy: { id: 'asc' },
          take: IMPORT_CLEANUP_ITEM_CHUNK,
        });
        if (items.length === 0) break;
        const res = await db.import_run_items.updateMany({
          where: {
            id: { in: items.map((it) => it.id) },
            run_id: run.id,
            store_id: run.store_id,
          },
          data: { before: Prisma.DbNull, receipt: Prisma.DbNull },
        });
        cleared += res.count;
        if (items.length < IMPORT_CLEANUP_ITEM_CHUNK) break;
      }
    }
    return cleared;
  }

  /**
   * Deletes original files older than the retention from S3 and marks their
   * row `deleted_at`. Only keys under `imports/` are ever deleted; a key whose
   * delete fails keeps `deleted_at` null and is retried when the id cursor
   * wraps around, so permanent failures never block the sources after them.
   * A key that is not a safe S3 key is skipped (and logged), never sent.
   */
  async purgeOriginalFiles(
    now: Date,
  ): Promise<{ deleted: number; failed: number }> {
    const db = this.prisma.withoutScope();
    const cutoff = new Date(
      now.getTime() - IMPORT_ORIGINAL_MAX_AGE_HOURS * HOUR_MS,
    );

    const rows = await db.import_sources.findMany({
      where: {
        id: { gt: this.sourceCursor },
        deleted_at: null,
        created_at: { lte: cutoff },
        s3_key: { startsWith: IMPORTS_S3_PREFIX },
        run: { status: { notIn: [...IMPORT_CLEANUP_BUSY_STATUSES] } },
      },
      select: { id: true, store_id: true, s3_key: true },
      orderBy: { id: 'asc' },
      take: IMPORT_CLEANUP_SOURCE_BATCH,
    });
    this.sourceCursor =
      rows.length < IMPORT_CLEANUP_SOURCE_BATCH ? 0 : rows[rows.length - 1].id;
    // s3_key is nullable since the v2 schema (sources without a stored
    // original); the startsWith filter already excludes NULL, this narrows it.
    const sources = rows.filter(
      (s): s is (typeof rows)[number] & { s3_key: string } => s.s3_key !== null,
    );
    if (sources.length === 0) return { deleted: 0, failed: 0 };

    const unsafe = sources.filter((s) => !isSafeS3Key(s.s3_key));
    for (const s of unsafe.slice(0, 5)) {
      this.logger.warn(`Import original skipped, unsafe key (source ${s.id})`);
    }
    const keys = [
      ...new Set(
        sources.filter((s) => isSafeS3Key(s.s3_key)).map((s) => s.s3_key),
      ),
    ];
    const { deleted, failed } =
      keys.length > 0
        ? await this.s3.deleteObjects(keys)
        : { deleted: [], failed: [] };
    for (const f of failed.slice(0, 5)) {
      this.logger.warn(`Import original not deleted (${f.key}): ${f.message}`);
    }

    const deletedKeys = new Set(deleted);
    const ids = sources.filter((s) => deletedKeys.has(s.s3_key)).map((s) => s.id);
    let marked = 0;
    if (ids.length > 0) {
      const res = await db.import_sources.updateMany({
        where: { id: { in: ids }, deleted_at: null },
        data: { deleted_at: now },
      });
      marked = res.count;
    }
    return {
      deleted: marked,
      failed: sources.length - ids.length,
    };
  }

  /**
   * Deletes, by age, the objects of the legacy temp prefixes. Each prefix is
   * read at most `LEGACY_TEMP_MAX_PAGES_PER_PREFIX` pages per sweep; a long
   * prefix continues from the last key seen on the next sweep.
   */
  async sweepLegacyTemp(now: Date = new Date()): Promise<LegacyTempPrefixResult[]> {
    const cutoff = new Date(now.getTime() - LEGACY_TEMP_RETENTION_DAYS * DAY_MS);
    const results: LegacyTempPrefixResult[] = [];

    for (const prefix of LEGACY_TEMP_PREFIXES) {
      const result: LegacyTempPrefixResult = {
        prefix,
        scanned: 0,
        deleted: 0,
        failed: 0,
        completed: false,
      };
      try {
        let token: string | undefined;
        let startAfter = this.legacyCursor.get(prefix);
        let lastKey: string | undefined;
        for (let page = 0; page < LEGACY_TEMP_MAX_PAGES_PER_PREFIX; page++) {
          const listed = await this.s3.listObjectsPage(prefix, {
            continuationToken: token,
            startAfter,
          });
          startAfter = undefined;
          result.scanned += listed.objects.length;
          if (listed.objects.length > 0) {
            lastKey = listed.objects[listed.objects.length - 1].key;
          }

          const old = listed.objects
            .filter((o) => o.last_modified !== null && o.last_modified <= cutoff)
            .map((o) => o.key);
          if (old.length > 0) {
            const res = await this.s3.deleteObjects(old);
            result.deleted += res.deleted.length;
            result.failed += res.failed.length;
            for (const f of res.failed.slice(0, 5)) {
              this.logger.warn(`Legacy temp not deleted (${f.key}): ${f.message}`);
            }
          }

          if (!listed.next_token) {
            result.completed = true;
            break;
          }
          token = listed.next_token;
        }

        if (result.completed || !lastKey) this.legacyCursor.delete(prefix);
        else this.legacyCursor.set(prefix, lastKey);
      } catch (e) {
        this.logger.error(
          `Legacy temp sweep failed for ${prefix}: ${(e as Error)?.message}`,
        );
      }

      if (result.deleted > 0 || result.failed > 0) {
        this.logger.log(
          `Legacy temp ${prefix}: scanned=${result.scanned} ` +
            `deleted=${result.deleted} failed=${result.failed}` +
            (result.completed ? '' : ' (continues next sweep)'),
        );
      }
      results.push(result);
    }
    return results;
  }

  private async step(
    summary: ImportCleanupSummary,
    name: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    try {
      await fn();
    } catch (e) {
      const message = (e as Error)?.message ?? String(e);
      summary.errors.push(`${name}: ${message}`);
      this.logger.error(`Import retention step "${name}" failed: ${message}`);
    }
  }
}
