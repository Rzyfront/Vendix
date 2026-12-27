import { Injectable, Logger, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { Prisma } from '@prisma/client';

import { PlatformAlertService } from '@common/platform-alerts/platform-alert.service';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import { IMPORT_RUN_FINISHED_EVENT, type ImportRunFinishedEvent } from '../runs/import-run-events';
import { ownsImportArchiveKey, purgeImportArchiveKey } from './import-archive-key';
import {
  IMPORT_ARCHIVE_RELEASE_ALERT_HOURS,
  IMPORT_ARCHIVE_RELEASE_BATCH,
  IMPORT_ARCHIVE_UNVERIFIED_GRACE_MINUTES,
  IMPORT_LOAD_FAILURE_CODE,
  IMPORT_SOURCE_DRAFT_END_STATUSES,
} from './import-cleanup.constants';
import { updateImportSourcesKeepingClock } from './import-source-clock';
import { importSourceDisposalReason } from './import-source-disposal.service';

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

interface ReleaseRun {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  status: string;
  failure_code: string | null;
  split_group_id: string | null;
  updated_at: Date;
}

const RUN_SELECT = {
  id: true,
  public_id: true,
  store_id: true,
  organization_id: true,
  status: true,
  failure_code: true,
  split_group_id: true,
  updated_at: true,
} as const;

export interface ImportArchiveReleaseSummary {
  /** Copies whose every version was deleted. */
  released: number;
  /** Copies S3 did not let go (retried by the next sweep). */
  failed: number;
}

/**
 * Whether a run ended without loading anything on purpose (§18.2): it keeps
 * no copy of its files. `cancelled`, `expired` and a failed analysis; never a
 * load that wrote nothing because it failed (`apply_nothing_applied`), whose
 * original stays so the person can start again from it.
 */
export function importRunKeepsNoArchive(run: { status: string; failure_code: string | null }): boolean {
  const reason = importSourceDisposalReason(run);
  return reason !== null && reason !== 'load_finished';
}

/** Prisma filter of the runs `importRunKeepsNoArchive` accepts. */
const NO_ARCHIVE_RUN_FILTER: Prisma.import_runsWhereInput = {
  OR: [
    { status: { in: [...IMPORT_SOURCE_DRAFT_END_STATUSES] } },
    { status: 'failed', failure_code: null },
    { status: 'failed', failure_code: { not: IMPORT_LOAD_FAILURE_CODE } },
  ],
};

/**
 * D21 (§18.2, u6-01): deletes the copies in `imports-archive/` of the runs
 * that ended without being loaded. Right after the end of the run
 * (`import.run.finished`) and, as the durable net, on every hourly sweep.
 *
 * - Only the run that made a copy lets it go: a «Reintentar filas con error»
 *   child holds its parent's and never touches it.
 * - «Dividir» shares one copy: it stays while a sibling is alive or loaded.
 * - An unverified copy (`archive_key` without `archived_at`) may still be
 *   being written by a confirmation that is about to lose: what is there goes
 *   now, but the row keeps the key until the grace is over, so the next sweep
 *   deletes what arrived late.
 * - Cross-tenant (worker and event, without a request): unscoped client with
 *   the `store_id` of the run on every statement.
 */
@Injectable()
export class ImportSourceArchiveReleaseService {
  private readonly logger = new Logger(ImportSourceArchiveReleaseService.name);
  /** Last source id read, so a copy that keeps failing never blocks the rest. */
  private cursor = 0;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    @Optional() private readonly alerts?: PlatformAlertService,
  ) {}

  /** Never throws: the sweep is the net. */
  @OnEvent(IMPORT_RUN_FINISHED_EVENT, { async: true })
  async onRunFinished(event: ImportRunFinishedEvent): Promise<void> {
    await this.releaseSafely(event.run_id, event.store_id, new Date());
  }

  async sweep(now: Date = new Date()): Promise<ImportArchiveReleaseSummary> {
    const rows = (await this.prisma.withoutScope().import_sources.findMany({
      where: {
        id: { gt: this.cursor },
        archive_deleted_at: null,
        run: NO_ARCHIVE_RUN_FILTER,
        AND: [
          { OR: [{ archive_key: { not: null } }, { archive_rows_key: { not: null } }] },
          // What a retry child inherited (never a file of its own) stays put. It
          // may have rows of its own (a table written by hand in it), and only
          // `releaseRows` can tell them from the ones of its parent.
          {
            OR: [
              { run: { parent_run_id: null } },
              { s3_key: { not: null } },
              { delete_reason: { not: null } },
              { archive_rows_key: { not: null } },
            ],
          },
        ],
      },
      select: { id: true, run_id: true, store_id: true },
      orderBy: { id: 'asc' },
      take: IMPORT_ARCHIVE_RELEASE_BATCH,
    })) as { id: number; run_id: number; store_id: number }[];
    this.cursor = rows.length < IMPORT_ARCHIVE_RELEASE_BATCH ? 0 : rows[rows.length - 1].id;

    const summary: ImportArchiveReleaseSummary = { released: 0, failed: 0 };
    const seen = new Set<number>();
    for (const row of rows) {
      if (seen.has(row.run_id)) continue;
      seen.add(row.run_id);
      const result = await this.releaseSafely(row.run_id, row.store_id, now);
      summary.released += result.released;
      summary.failed += result.failed;
    }
    return summary;
  }

  private async releaseSafely(runId: number, storeId: number, now: Date): Promise<ImportArchiveReleaseSummary> {
    try {
      return await this.releaseRun(runId, storeId, now);
    } catch (error) {
      this.logger.warn(
        `Kept copies of import run ${runId} (store ${storeId}) not released (the sweep retries): ${(error as Error)?.message}`,
      );
      return { released: 0, failed: 1 };
    }
  }

  /** Lets go of the copies `runId` made, if it ended without loading. */
  async releaseRun(runId: number, storeId: number, now: Date = new Date()): Promise<ImportArchiveReleaseSummary> {
    const summary: ImportArchiveReleaseSummary = { released: 0, failed: 0 };
    const db = this.prisma.withoutScope();
    const run = (await db.import_runs.findFirst({
      where: { id: runId, store_id: storeId },
      select: RUN_SELECT,
    })) as ReleaseRun | null;
    if (!run || !importRunKeepsNoArchive(run)) return summary;
    await this.releaseRows(run, summary, now);
    const own = (await db.import_sources.findMany({
      where: { run_id: run.id, store_id: run.store_id, archive_key: { not: null }, archive_deleted_at: null },
      select: { archive_key: true },
    })) as { archive_key: string | null }[];
    const keys = [...new Set(own.map((s) => s.archive_key as string))].filter(
      (key) => ownsImportArchiveKey(run, key) || run.split_group_id !== null,
    );
    for (const key of keys) {
      if (await this.inUse(run, key)) {
        // A sibling of «Dividir» loaded (or may still load) this file: only
        // this run forgets it.
        await updateImportSourcesKeepingClock(
          db,
          { run_id: run.id, store_id: run.store_id, archive_key: key },
          { archive_key: null, archive_version_id: null, archived_at: null },
        );
        continue;
      }
      try {
        const purged = await purgeImportArchiveKey(this.s3, run, key);
        if (!purged.complete) continue;
      } catch (error) {
        summary.failed++;
        this.reportFailure(run, key, error, now);
        continue;
      }
      summary.released++;
      const settled = now.getTime() - run.updated_at.getTime() >= IMPORT_ARCHIVE_UNVERIFIED_GRACE_MINUTES * MINUTE_MS;
      await updateImportSourcesKeepingClock(
        db,
        {
          store_id: run.store_id,
          archive_key: key,
          archive_deleted_at: null,
          ...(settled ? {} : { archived_at: { not: null } }),
        },
        { archive_key: null, archive_version_id: null, archived_at: null },
      );
    }
    return summary;
  }

  /**
   * The rows as read (u6-23) go with the copy of their file. Each part of
   * «Dividir» has its own, so no sibling is asked; a retry never deletes its
   * parent's, it only forgets them (or every sweep would find it again).
   */
  private async releaseRows(run: ReleaseRun, summary: ImportArchiveReleaseSummary, now: Date): Promise<void> {
    const db = this.prisma.withoutScope();
    const mine = { run_id: run.id, store_id: run.store_id, archive_deleted_at: null };
    const sources = (await db.import_sources.findMany({
      where: { ...mine, archive_rows_key: { not: null } },
      select: { archive_rows_key: true },
    })) as { archive_rows_key: string | null }[];
    for (const key of new Set(sources.map((s) => s.archive_rows_key as string))) {
      try {
        if (ownsImportArchiveKey(run, key) && !(await purgeImportArchiveKey(this.s3, run, key)).complete) continue;
      } catch (error) {
        summary.failed++;
        this.reportFailure(run, key, error, now);
        continue;
      }
      // A confirmation still writing it finds the key gone and deletes what it wrote.
      await updateImportSourcesKeepingClock(db, { ...mine, archive_rows_key: key }, { archive_rows_key: null });
    }
  }

  /**
   * Whether a run that loaded, or still may, holds this copy. With «Dividir»
   * under the lock of the group's runs, the same one a confirmation takes to
   * reuse a sibling's copy.
   */
  private async inUse(run: ReleaseRun, key: string): Promise<boolean> {
    const read = async (db: Pick<Prisma.TransactionClient, 'import_sources' | 'import_runs'>): Promise<boolean> => {
      const holders = await db.import_sources.findMany({
        where: { store_id: run.store_id, archive_key: key, archive_deleted_at: null, run_id: { not: run.id } },
        select: { run_id: true },
      });
      if (holders.length === 0) return false;
      const runs = await db.import_runs.findMany({
        where: { store_id: run.store_id, id: { in: holders.map((h) => h.run_id) } },
        select: { status: true, failure_code: true },
      });
      return runs.some((r) => !importRunKeepsNoArchive(r));
    };
    const db = this.prisma.withoutScope();
    if (!run.split_group_id) return read(db);
    const group = run.split_group_id;
    return db.$transaction(async (tx: Prisma.TransactionClient) => {
      await importScopedQueryRaw(
        tx,
        importScopedSql`SELECT "id" FROM "import_runs"
          WHERE "split_group_id" = ${group}::uuid AND ${tenantSql({ store_id: run.store_id })}
          ORDER BY "id" FOR UPDATE`,
      );
      return read(tx);
    });
  }

  private reportFailure(run: ReleaseRun, key: string, error: unknown, now: Date): void {
    const message = (error as Error)?.message ?? String(error);
    this.logger.warn(`Kept copy ${key} of import run ${run.id} not deleted (the sweep retries): ${message}`);
    if (now.getTime() - run.updated_at.getTime() < IMPORT_ARCHIVE_RELEASE_ALERT_HOURS * HOUR_MS) return;
    this.alerts?.capture({
      source: 'job',
      process: 'cron import-retention-sweep · borrado de copias del importador',
      errorType: 'IMPORT_SOURCE_ARCHIVE_DELETE_FAILED',
      severity: 'critical',
      title: 'El importador no logra borrar la copia de una importación que no se cargó',
      message: `Sigue fallando: ${message}`.slice(0, 500),
      details: { run_id: run.id },
      storeId: run.store_id,
      organizationId: run.organization_id,
      groupKey: 'import-source-archive-delete-failed',
      context: {
        module: 'Importador',
        action: 'borrar la copia del archivo de una importación cancelada o vencida (D21)',
        origin: 'cron:import-retention-sweep',
      },
    });
  }
}
