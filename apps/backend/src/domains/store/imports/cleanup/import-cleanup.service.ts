import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import {
  IMPORT_CLEANUP_EXPIRABLE_STATUSES,
  IMPORT_CLEANUP_RECONCILED_NEEDS_INPUT_REASONS,
  LEGACY_TEMP_MAX_PAGES_PER_PREFIX,
  LEGACY_TEMP_PREFIXES,
  LEGACY_TEMP_RETENTION_DAYS,
} from './import-cleanup.constants';
import { ImportRetentionService } from './import-retention.service';
import { ImportSourceArchiveReleaseService } from './import-source-archive-release.service';
import { ImportSourceDisposalService } from './import-source-disposal.service';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export interface ImportCleanupSummary {
  /** Unconfirmed runs moved to `expired`. */
  runs_expired: number;
  /** Inactive `partial` runs closed at the end of their undo window (u2-11). */
  runs_closed: number;
  /** Runs left without any data that has a deadline (u2-11). */
  runs_purged: number;
  /** Staging rows deleted. */
  staging_rows: number;
  /** Run items whose data (`before`, `after`, `normalized_row`…) was cleared. */
  undo_items_cleared: number;
  /** Sources whose files (original, `pages/`, derivatives) were deleted (D5, u2-06). */
  sources_deleted: number;
  /** Sources whose S3 delete failed (`delete_failed`, retried with backoff). */
  sources_failed: number;
  /** Vex chat attachments decided (deleted, kept because linked, or missing). */
  chat_attachments: number;
  /** Kept copies deleted because their run ended without loading (D21, u6-01). */
  archives_released: number;
  /** Kept copies S3 did not let go (retried by the next sweep). */
  archives_failed: number;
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
 * - Unconfirmed runs past 24 h become `expired`.
 * - The staging and every column with a deadline: `ImportRetentionService`
 *   (u2-11), whose sweep this job runs.
 * - The working copy in `imports/` and everything under the run's S3 prefix
 *   go when the run ends and at 72 h at most: `ImportSourceDisposalService`
 *   (u2-06), whose sweep this job runs. The original a confirmed run keeps in
 *   `imports-archive/` (D21, u6-01) stays; `ImportSourceArchiveReleaseService`
 *   only deletes the ones of runs that ended without loading; the `import_sources` row keeps `sha256`,
 *   name, size and type.
 * - Legacy temp prefixes (`ai-scans/`, `tmp/bulk-*`) are deleted by age.
 *
 * Cross-tenant by nature (it runs in the worker without a request context),
 * so it uses `withoutScope()` like the other sweeps, and every write carries
 * the `store_id` it read. Every step is bounded per call and idempotent: the
 * next sweep continues where this one stopped.
 */
@Injectable()
export class ImportCleanupService implements OnModuleInit {
  private readonly logger = new Logger(ImportCleanupService.name);
  /** Last key seen per legacy prefix, so a long prefix is walked across sweeps. */
  private readonly legacyCursor = new Map<string, string>();

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    @Optional() private readonly disposal?: ImportSourceDisposalService,
    @Optional() private readonly archives?: ImportSourceArchiveReleaseService,
    @Optional() private readonly retention?: ImportRetentionService,
  ) {}

  /** Without the disposal the hourly sweep deletes no original (D5): say it once at boot. */
  onModuleInit(): void {
    if (!this.disposal) {
      this.logger.warn(
        'ImportSourceDisposalService is not available: the import originals are NOT deleted (D5)',
      );
    }
    if (!this.archives) {
      this.logger.warn(
        'ImportSourceArchiveReleaseService is not available: cancelled imports keep their copy (D21)',
      );
    }
    if (!this.retention) {
      this.logger.warn(
        'ImportRetentionService is not available: the staging and the row data of the imports are NOT deleted (D15)',
      );
    }
  }

  /** Database and `imports/` retention. One failing step never stops the others. */
  async sweep(now: Date = new Date()): Promise<ImportCleanupSummary> {
    const summary: ImportCleanupSummary = {
      runs_expired: 0,
      runs_closed: 0,
      runs_purged: 0,
      staging_rows: 0,
      undo_items_cleared: 0,
      sources_deleted: 0,
      sources_failed: 0,
      chat_attachments: 0,
      archives_released: 0,
      archives_failed: 0,
      errors: [],
    };

    await this.step(summary, 'expire', async () => {
      summary.runs_expired = await this.expireUnconfirmedRuns(now);
    });
    // After `expire`: the staging of a draft expired by this very sweep goes now.
    await this.step(summary, 'retention', async () => {
      if (!this.retention) return;
      const r = await this.retention.sweep(now);
      summary.runs_closed = r.runs_closed;
      summary.runs_purged = r.runs_purged;
      summary.staging_rows = r.staging_rows;
      summary.undo_items_cleared = r.items_cleared;
      summary.errors.push(...r.errors.map((error) => `retention: ${error}`));
    });
    // After `expire`: a draft expired by this very sweep loses its copy now.
    await this.step(summary, 'original-files', async () => {
      if (!this.disposal) return;
      const r = await this.disposal.sweep(now);
      summary.sources_deleted = r.sources_deleted;
      summary.sources_failed = r.sources_failed;
      summary.chat_attachments = r.chat_attachments;
    });
    await this.step(summary, 'archive-copies', async () => {
      if (!this.archives) return;
      const r = await this.archives.sweep(now);
      summary.archives_released = r.released;
      summary.archives_failed = r.failed;
    });

    const touched =
      summary.runs_expired +
      summary.runs_closed +
      summary.runs_purged +
      summary.staging_rows +
      summary.undo_items_cleared +
      summary.sources_deleted +
      summary.sources_failed +
      summary.chat_attachments +
      summary.archives_released +
      summary.archives_failed;
    if (touched > 0) {
      this.logger.log(
        `Import retention: expired=${summary.runs_expired} ` +
          `closed=${summary.runs_closed} purged=${summary.runs_purged} staging_rows=${summary.staging_rows} ` +
          `undo_cleared=${summary.undo_items_cleared} ` +
          `files_deleted=${summary.sources_deleted} files_failed=${summary.sources_failed} ` +
          `chat_attachments=${summary.chat_attachments} ` +
          `copies_released=${summary.archives_released} copies_failed=${summary.archives_failed}`,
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
