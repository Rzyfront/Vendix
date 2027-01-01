import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Prisma } from '@prisma/client';

import { RequestContextService } from '@common/context/request-context.service';
import { PlatformAlertService } from '@common/platform-alerts/platform-alert.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  IMPORT_ARCHIVE_PERMISSIONS_KEY,
  importArchivePayrollPermissions,
  type ImportArchiveTable,
  type ImportArchiveTargetCard,
} from '../archive/import-archive-payroll';
import { MappingCacheService } from '../classify/mapping-cache.service';
import { classifierPayloadSha256 } from '../classify/payload-builder';
import { importScopedExecuteRaw, importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import { IMPORT_LIMITS, IMPORT_ORIGINAL_MAX_AGE_HOURS, IMPORT_PERSONAL_DATA_MAX_DAYS } from '../contracts/import-decisions';
import type { ClassifierPayload } from '../contracts/import-target-handler.types';
import { RECEIVED_DOCUMENT_KEY } from '../extract/xml-ubl-derive/received-xml-delivery';
import { withoutOriginals } from '../match/import-interrupted';
import { ImportRunControlService } from '../runs/import-run-control.service';
import {
  IMPORT_AUTO_CLOSE_ALERT_FAILURES,
  IMPORT_CLEANUP_ITEM_CHUNK,
  IMPORT_CLEANUP_ITEM_MAX_CHUNKS,
  IMPORT_CLEANUP_RUN_BATCH,
  IMPORT_CLEANUP_STAGING_CHUNK,
  IMPORT_CLEANUP_STAGING_MAX_CHUNKS,
  IMPORT_LOAD_FAILURE_CODE,
} from './import-cleanup.constants';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Pages of runs walked per rule and sweep; the next sweep continues. */
const MAX_RUN_PAGES = 20;
const PURGE_TX = { maxWait: 5_000, timeout: 60_000 } as const;

/**
 * How far the purge of a run went, in `import_tables.decided_by.retention`:
 * - `headers`: 7 days after it was created, while it can still be undone: no
 *   sample, document header, column header nor sheet name.
 * - `purged`: nothing with a deadline is left. Written LAST, once the items
 *   and the staging are clean, so a run without it is taken up again and one
 *   with it is never scanned again.
 */
export type ImportRetentionStage = 'headers' | 'purged';

export interface ImportRetentionSummary {
  /** Inactive `partial` runs closed at `undo_until` (`auto_closed`). */
  runs_closed: number;
  /** Runs whose data with a deadline is all gone. */
  runs_purged: number;
  staging_rows: number;
  items_cleared: number;
  tables_anonymized: number;
  cache_deleted: number;
  /** What failed (logged); the other runs still went through. */
  errors: string[];
}

interface RunRef {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  user_id: number;
}

interface RetentionTable extends ImportArchiveTable {
  id: bigint;
  table_key: string;
  locator: string | null;
  is_manual: boolean;
  is_payroll: boolean;
  decided_by: unknown;
  classifier_payload: unknown;
  page_mark: unknown;
  status: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const json = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;

const TABLE_KEY = /^(?:z(\d+)-)?(?:ai-)?([a-z]+)(\d+)(?:-?t(\d+))?$/;
const MANUAL_LOCATOR = /^(?:pág\. \d+ · )?a mano$/;

/**
 * Where a table was, without the name of its sheet or file (§4.4): «Hoja 2»,
 * «pág. 3», from its opaque `table_key`. The second table of a sheet and the
 * files of a ZIP keep their number, so two tables never read the same.
 */
export function anonymousImportLocator(tableKey: string, locator: string | null, isManual = false): string {
  if (isManual && locator && MANUAL_LOCATOR.test(locator)) return locator;
  const [, file, kind, number, part] = TABLE_KEY.exec(tableKey) ?? [];
  const place = kind === 'p' ? `pág. ${number}` : `Hoja ${number ?? 1}`;
  return `${file ? `Archivo ${file} · ` : ''}${place}${part ? ` · tabla ${part}` : ''}`;
}

/**
 * `column_map` without the headers of the file. While the run can still be
 * continued (`headers`) it keeps what the load reads of each column.
 */
export function anonymousImportColumnMap(columnMap: unknown, stage: ImportRetentionStage): Record<string, unknown>[] {
  return (Array.isArray(columnMap) ? columnMap : []).filter(isRecord).map((entry) => {
    if (stage === 'headers') {
      const { header: _header, confidence: _confidence, ...rest } = entry;
      return rest;
    }
    return {
      column_index: entry.column_index ?? null,
      field: entry.field ?? null,
      decided_by: entry.decided_by ?? null,
    };
  });
}

/**
 * `decided_by` without why a received XML was refused (u3-18): the reason may
 * name the issuer or the number of the document. That it failed stays.
 */
function withoutRefusal(decidedBy: unknown): Record<string, unknown> {
  if (!isRecord(decidedBy)) return {};
  const delivery = decidedBy[RECEIVED_DOCUMENT_KEY];
  if (!isRecord(delivery)) return decidedBy;
  const { message: _message, ...rest } = delivery;
  return { ...decidedBy, [RECEIVED_DOCUMENT_KEY]: rest };
}

/** Drops every `message`: the error of a file names the sheet or the file; its code and ids stay. */
export function withoutImportMessages(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutImportMessages);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'message')
      .map(([key, inner]) => [key, withoutImportMessages(inner)]),
  );
}

/**
 * When a load ended. A failed one has no `completed_at`, and `applied_at` is
 * when it STARTED: a load of hours counts from its last heartbeat (only the
 * running load writes it; `GREATEST` ignores a null one).
 */
const END_SQL = Prisma.sql`COALESCE(r."completed_at", GREATEST(r."applied_at", r."heartbeat_at"), r."confirmed_at", r."created_at")`;

/**
 * Retention of the staging and of the trace of an import (u2-11;
 * odd/tasks/importador-universal.md §4.4, §9.2, §18.2; D2, D8, D15, D21).
 *
 * Como dueño de una tienda, quiero que a los 7 días de cargar un archivo se
 * borren los datos de las filas y quede solo qué se creó, cuándo, quién y
 * desde qué archivo, para no guardar datos personales de más.
 *
 * - `undo_until` reached: an inactive `partial` is closed (`auto_closed`) and
 *   every run loses its staging rows and the data of its items (`before`,
 *   `after`, `after_hash`, `normalized_row`, `receipt`). The close recognises
 *   first what a page cut in the middle left in the store (u6-32); it reads
 *   the staging, so a run it fails on stays `partial`, keeps its rows and is
 *   tried again by the next sweep.
 * - `classifier_payload`, `document_header`, the headers of `column_map` and
 *   the name in `locator` go at `min(undo_until, created_at + 7 d)`. Only the
 *   sha256 of the payload stays, in `audit_logs.metadata`.
 * - `page_mark` of a cut page nobody continued: what its records said goes
 *   with the data of the items, after the close recognised the page (u6-34).
 * - A run that never loaded: at once when `cancelled` or `expired`, at
 *   `expires_at` (72 h at most) when its analysis failed, and 7 days later
 *   when its load wrote nothing or handed its lines to an assistant.
 * - Mapping cache entries unused for 180 days.
 *
 * A run waiting for or running a load or an undo is skipped whole. Nothing
 * here touches `imports-archive/`, `import_row_outcomes`,
 * `import_runs.tally` nor `import_tables.row_ledger` (D21), and no row of
 * `import_tables` or `import_sources` is deleted: the count reads them.
 *
 * Cross-store job without a request: it lists unscoped, and every write pins
 * the store of its run and holds the run row, with the rule checked again.
 */
@Injectable()
export class ImportRetentionService {
  private readonly logger = new Logger(ImportRetentionService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    /** `ImportsModule` imports the module of this service: what it owns is looked up when used. */
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly alerts?: PlatformAlertService,
  ) {}

  async sweep(now: Date = new Date()): Promise<ImportRetentionSummary> {
    const summary: ImportRetentionSummary = {
      runs_closed: 0,
      runs_purged: 0,
      staging_rows: 0,
      items_cleared: 0,
      tables_anonymized: 0,
      cache_deleted: 0,
      errors: [],
    };
    // Closed first: this same pass purges them, and closing needs their staging.
    await this.eachRun(this.closableSql(now), 'close', summary, (run) => this.close(run, now, summary));

    // In rows, so many small runs do not spend it; the next sweep continues.
    const budget = {
      staging: IMPORT_CLEANUP_STAGING_MAX_CHUNKS * IMPORT_CLEANUP_STAGING_CHUNK,
      items: IMPORT_CLEANUP_ITEM_MAX_CHUNKS * IMPORT_CLEANUP_ITEM_CHUNK,
    };
    await this.eachRun(this.pendingSql('purged', now), 'purge', summary, (run) => this.purge(run, now, budget, summary));
    await this.eachRun(this.pendingSql('headers', now), 'headers', summary, async (run) => {
      summary.tables_anonymized += (await this.anonymize(run, 'headers', now)) ?? 0;
    });

    try {
      summary.cache_deleted = await this.moduleRef.get(MappingCacheService, { strict: false }).purgeUnused(now);
    } catch (error) {
      this.failed(summary, 'mapping-cache', error);
    }
    return summary;
  }

  // ─── Which runs ───────────────────────────────────────────────────────────

  /** No load nor undo waiting or running (§4.4). Alias `r` = `import_runs`. */
  private idleSql(): Prisma.Sql {
    return Prisma.sql`r."status" NOT IN ('queued', 'applying', 'reverting')
      AND NOT (r."status" = 'needs_input' AND r."needs_input_reason" IS NOT DISTINCT FROM 'approval')
      AND NOT EXISTS (SELECT 1 FROM "import_reverts" v
        WHERE v."run_id" = r."id" AND v."store_id" = r."store_id" AND v."status" IN ('queued', 'running'))`;
  }

  private closableSql(now: Date): Prisma.Sql {
    return Prisma.sql`r."status" = 'partial' AND r."undo_until" <= ${this.at(now)} AND ${this.idleSql()}`;
  }

  /** The deadline of `stage` passed. */
  private dueSql(stage: ImportRetentionStage, now: Date): Prisma.Sql {
    const week = this.at(new Date(now.getTime() - IMPORT_PERSONAL_DATA_MAX_DAYS * DAY_MS));
    if (stage === 'headers') {
      return Prisma.sql`${this.idleSql()} AND r."created_at" <= ${week}
        AND r."status" IN ('completed', 'partial', 'failed', 'reverted', 'partially_reverted', 'cancelled', 'expired')`;
    }
    const draft = this.at(new Date(now.getTime() - IMPORT_LIMITS.unconfirmedStagingTtlHours * HOUR_MS));
    const draftMax = this.at(new Date(now.getTime() - IMPORT_ORIGINAL_MAX_AGE_HOURS * HOUR_MS));
    const finished = this.at(new Date(now.getTime() - IMPORT_LIMITS.completedStagingTtlDays * DAY_MS));
    const loadFailed = Prisma.sql`r."failure_code" IS NOT DISTINCT FROM ${IMPORT_LOAD_FAILURE_CODE}`;
    return Prisma.sql`${this.idleSql()} AND (
      (r."status" IN ('cancelled', 'expired') AND r."undo_until" IS NULL)
      OR (r."status" IN ('completed', 'reverted', 'partially_reverted', 'cancelled', 'expired') AND r."undo_until" <= ${this.at(now)})
      OR (r."status" = 'failed' AND NOT (${loadFailed})
        AND (r."expires_at" <= ${this.at(now)} OR r."created_at" <= ${draftMax}
          OR (r."expires_at" IS NULL AND r."created_at" <= ${draft})))
      OR (r."undo_until" IS NULL AND (r."status" = 'completed' OR (r."status" = 'failed' AND ${loadFailed}))
        AND ${END_SQL} <= ${finished})
    )`;
  }

  /**
   * Due and not done yet. A run without tables may still name its file in its error.
   *
   * It reads every finished run (`jsonb_path_exists` has no index). Measured
   * for u6-02 with 50.000 finished runs: 54 ms a pass with 150.000 tables and
   * 76 ms, in a second measurement, with 100.000; it runs once an hour. A mark
   * of «purged» with its index is not worth it: measure again if it grows.
   */
  private pendingSql(stage: ImportRetentionStage, now: Date): Prisma.Sql {
    const table = Prisma.sql`EXISTS (SELECT 1 FROM "import_tables" t
      WHERE t."run_id" = r."id" AND t."store_id" = r."store_id"
        AND COALESCE(t."decided_by" ->> 'retention', '') NOT IN (${stage}, 'purged'))`;
    const left =
      stage === 'headers'
        ? table
        : Prisma.sql`(${table}
          OR EXISTS (SELECT 1 FROM "import_tables" m
            WHERE m."run_id" = r."id" AND m."store_id" = r."store_id" AND COALESCE(m."page_mark" -> 'originals', m."page_mark" -> 'evidence') IS NOT NULL)
          OR jsonb_path_exists(r."error_detail", '$.**.message')
          OR jsonb_path_exists(r."stage_progress", '$.**.message'))`;
    return Prisma.sql`${this.dueSql(stage, now)} AND ${left}`;
  }

  /** Text with its zone: the comparison never depends on the `TimeZone` of the session. */
  private at(date: Date): Prisma.Sql {
    return Prisma.sql`${date.toISOString()}::timestamptz`;
  }

  /** Walks the runs of a rule by id, so one that fails never holds back the rest. */
  private async eachRun(
    where: Prisma.Sql,
    step: string,
    summary: ImportRetentionSummary,
    fn: (run: RunRef) => Promise<void>,
  ): Promise<void> {
    let after = 0;
    for (let page = 0; page < MAX_RUN_PAGES; page++) {
      let runs: RunRef[];
      try {
        runs = await this.prisma.withoutScope().$queryRaw<RunRef[]>(Prisma.sql`
          SELECT r."id", r."public_id"::text AS "public_id", r."store_id", r."organization_id", r."user_id"
          FROM "import_runs" r WHERE r."id" > ${after} AND ${where}
          ORDER BY r."id" LIMIT ${IMPORT_CLEANUP_RUN_BATCH}`);
      } catch (error) {
        this.failed(summary, step, error);
        return;
      }
      for (const run of runs) {
        try {
          await fn(run);
        } catch (error) {
          this.failed(summary, `${step} run=${run.public_id}`, error);
        }
      }
      if (runs.length < IMPORT_CLEANUP_RUN_BATCH) return;
      after = runs[runs.length - 1].id;
    }
  }

  private failed(summary: ImportRetentionSummary, step: string, error: unknown): void {
    const message = `${step}: ${(error as Error)?.message ?? String(error)}`;
    summary.errors.push(message);
    this.logger.error(`[ImportRetention] ${message}`);
  }

  // ─── What each run loses ──────────────────────────────────────────────────

  /** Through the transition of u2-07 (with its cut pages) and its hooks, with the tenant of the run (§4.5). */
  private async close(run: RunRef, now: Date, summary: ImportRetentionSummary): Promise<void> {
    const control = this.moduleRef.get(ImportRunControlService, { strict: false });
    const closed = await this.closing(run, () => RequestContextService.runIsolated(
      {
        is_super_admin: false,
        is_owner: false,
        store_id: run.store_id,
        organization_id: run.organization_id,
        user_id: run.user_id,
        roles: [],
        permissions: [],
        request_id: `import-retention-${run.public_id}`,
      },
      () => control.closePartial({ id: run.id, store_id: run.store_id }, 'auto_closed', now),
    ));
    if (closed) summary.runs_closed += 1;
  }

  /**
   * A close that always fails (a cut page nobody can recognise) is tried again
   * every hour and nobody would know: at the third failure in a row the
   * platform team is told, once. The import stays `partial` with its rows; it
   * is never closed nor emptied blindly.
   */
  private async closing<T>(run: RunRef, close: () => Promise<T>): Promise<T> {
    try {
      return await close();
    } catch (error) {
      const failures = await this.countCloseFailure(run).catch(() => 0);
      if (failures === IMPORT_AUTO_CLOSE_ALERT_FAILURES) this.tellPlatform(run, failures, error);
      throw error;
    }
  }

  /**
   * Failures in a row, in the import itself (`context.auto_close_failures`):
   * the count outlives a deploy, and the close that works is the last one. It
   * belongs to the load that left it `partial`: «Continuar» is another job, so
   * what fails after it is counted from the start.
   * Raw: `updated_at` stays, this is not a change of the import.
   */
  private async countCloseFailure(run: RunRef): Promise<number> {
    const [counted] = await importScopedQueryRaw<{ failures: number }[]>(
      this.prisma.withoutScope() as unknown as Prisma.TransactionClient,
      importScopedSql`UPDATE "import_runs" SET "context" =
          CASE WHEN jsonb_typeof("context") = 'object' THEN "context" ELSE '{}'::jsonb END
          || jsonb_build_object('auto_close_failures', jsonb_build_object('job', "apply_job_id", 'count', 1 + CASE
            WHEN ("context" -> 'auto_close_failures' ->> 'job') IS NOT DISTINCT FROM "apply_job_id"
            THEN COALESCE(("context" -> 'auto_close_failures' ->> 'count')::int, 0) ELSE 0 END))
        WHERE "id" = ${run.id} AND "status" = 'partial' AND ${tenantSql({ store_id: run.store_id })}
        RETURNING ("context" -> 'auto_close_failures' ->> 'count')::int AS "failures"`,
    );
    return counted?.failures ?? 0;
  }

  /** Ids and figures: the error may quote a value of a record, so only its class goes. */
  private tellPlatform(run: RunRef, failures: number, error: unknown): void {
    this.alerts?.capture({
      source: 'job',
      process: 'cron import-retention-sweep · cierre de cargas parciales',
      errorType: 'IMPORT_AUTO_CLOSE_FAILED',
      severity: 'critical',
      title: 'El importador no logra cerrar una carga parcial vencida',
      message: `Falló ${failures} veces seguidas. La importación sigue abierta con sus filas y se sigue intentando.`,
      details: { run_id: run.id, failures, error: (error as Error)?.name ?? 'Error' },
      storeId: run.store_id,
      organizationId: run.organization_id,
      groupKey: `import-auto-close-failed-${run.id}`,
      context: {
        module: 'Importador',
        action: 'cerrar una importación parcial al vencer su plazo',
        origin: 'cron:import-retention-sweep',
      },
    });
  }

  private async purge(
    run: RunRef,
    now: Date,
    budget: { staging: number; items: number },
    summary: ImportRetentionSummary,
  ): Promise<void> {
    const store = { store_id: run.store_id };
    // Each chunk is cut at the id of its last row, read once. As `IN (… LIMIT n)`, a
    // table without fresh statistics made Postgres run the list again for every row.
    const withData = Prisma.sql`(i."normalized_row" IS NOT NULL OR i."before" IS NOT NULL OR i."after" IS NOT NULL
      OR i."after_hash" IS NOT NULL OR i."receipt" IS NOT NULL)`;
    const items = await this.inChunks(run, now, budget, 'items', IMPORT_CLEANUP_ITEM_CHUNK, (tx) =>
      importScopedExecuteRaw(
        tx,
        importScopedSql`UPDATE "import_run_items" i
          SET "normalized_row" = NULL, "before" = NULL, "after" = NULL, "after_hash" = NULL, "receipt" = NULL
          WHERE i."run_id" = ${run.id} AND ${tenantSql(store, 'i')} AND ${withData} AND i."id" <= (
            SELECT max(c."id") FROM (
              SELECT i."id" FROM "import_run_items" i
              WHERE i."run_id" = ${run.id} AND ${tenantSql(store, 'i')} AND ${withData}
              ORDER BY i."id" LIMIT ${IMPORT_CLEANUP_ITEM_CHUNK}) c)`,
      ),
    );
    summary.items_cleared += items.rows;
    const staging = await this.inChunks(run, now, budget, 'staging', IMPORT_CLEANUP_STAGING_CHUNK, (tx) =>
      importScopedExecuteRaw(
        tx,
        importScopedSql`DELETE FROM "import_staging_rows"
          WHERE "run_id" = ${run.id} AND ${tenantSql(store)} AND "id" <= (
            SELECT max(c."id") FROM (
              SELECT s."id" FROM "import_staging_rows" s
              WHERE s."run_id" = ${run.id} AND ${tenantSql(store, 's')}
              ORDER BY s."id" LIMIT ${IMPORT_CLEANUP_STAGING_CHUNK}) c)`,
      ),
    );
    summary.staging_rows += staging.rows;
    // Only a run with nothing left gets its mark; the next sweep continues.
    if (!items.done || !staging.done) return;
    const tables = await this.anonymize(run, 'purged', now);
    if (tables === null) return;
    summary.tables_anonymized += tables;
    summary.runs_purged += 1;
  }

  /** `done` = the last chunk found nothing more. */
  private async inChunks(
    run: RunRef,
    now: Date,
    budget: { staging: number; items: number },
    kind: 'staging' | 'items',
    size: number,
    write: (tx: Prisma.TransactionClient) => Promise<number>,
  ): Promise<{ rows: number; done: boolean }> {
    let rows = 0;
    while (budget[kind] > 0) {
      const count = await this.holding(run, 'purged', now, write);
      if (count === null) return { rows, done: false };
      rows += count;
      budget[kind] -= count;
      if (count < size) return { rows, done: true };
    }
    return { rows, done: false };
  }

  /**
   * One transaction that holds the run row and checks its deadline again: a
   * run another actor holds or moved since the listing is left alone (`null`).
   */
  private holding<T>(
    run: RunRef,
    stage: ImportRetentionStage,
    now: Date,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T | null> {
    return this.prisma.withoutScope().$transaction(async (tx: Prisma.TransactionClient) => {
      const held = await importScopedQueryRaw<{ id: number }[]>(
        tx,
        importScopedSql`SELECT r."id" FROM "import_runs" r
          WHERE r."id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'r')} AND ${this.dueSql(stage, now)}
          FOR UPDATE OF r SKIP LOCKED`,
      );
      return held.length === 0 ? null : fn(tx);
    }, PURGE_TX);
  }

  /** The columns of the tables (and, at the end, the messages of the run); how many tables, or `null`. */
  private anonymize(run: RunRef, stage: ImportRetentionStage, now: Date): Promise<number | null> {
    return this.holding(run, stage, now, async (tx) => {
      const where = { run_id: run.id, store_id: run.store_id };
      const tables = (await tx.import_tables.findMany({
        where,
        select: {
          id: true,
          table_key: true,
          locator: true,
          is_manual: true,
          is_payroll: true,
          target_key: true,
          deferred_kind: true,
          unsupported_kind: true,
          column_map: true,
          decided_by: true,
          classifier_payload: true,
          page_mark: true,
          status: true,
        },
        orderBy: { id: 'asc' },
      })) as RetentionTable[];
      const cards = (await tx.import_decisions.findMany({
        where: { ...where, kind: 'target' },
        select: { table_id: true, suggested: true, chosen: true },
      })) as (ImportArchiveTargetCard & { table_id: bigint | null })[];

      for (const table of tables) {
        if (table.classifier_payload) await this.keepPayloadHash(tx, run, table);
        const column_map = anonymousImportColumnMap(table.column_map, stage);
        const own = cards.filter((card) => card.table_id === table.id);
        const asks = this.lostPermissions(table, column_map, own);
        await tx.import_tables.updateMany({
          where: { ...where, id: table.id },
          data: {
            classifier_payload: Prisma.DbNull,
            document_header: Prisma.DbNull,
            locator: anonymousImportLocator(table.table_key, table.locator, table.is_manual),
            column_map: json(column_map),
            decided_by: json({
              ...withoutRefusal(table.decided_by),
              ...(asks ? { [IMPORT_ARCHIVE_PERMISSIONS_KEY]: asks } : {}),
              retention: stage,
            }),
            ...(this.losesOriginals(table, stage) ? { page_mark: json(withoutOriginals(table.page_mark)) } : {}),
            ...(asks ? { is_payroll: true } : {}),
          },
        });
      }
      if (stage === 'purged') await this.dropMessages(tx, run);
      return tables.length;
    });
  }

  /**
   * The mark of a cut page keeps what its records said (NIT, email, phone,
   * bank account…). Like the `before` of the items, it stays while the run can
   * still be continued, closed or undone, and goes at the end; at once in a
   * table that failed, which nobody recognises any more. The ids stay.
   */
  private losesOriginals({ page_mark, status }: RetentionTable, stage: ImportRetentionStage): boolean {
    return isRecord(page_mark) && ('originals' in page_mark || 'evidence' in page_mark) && (stage === 'purged' || status === 'failed');
  }

  /**
   * The kept original outlives the headers (D21), and its download asks for
   * the payroll permission by them (§18.2): a table that would stop asking
   * keeps the flag instead, with the permissions it asked for: neither one
   * less nor one more. `null` = it still asks for the same.
   */
  private lostPermissions(table: RetentionTable, column_map: unknown, cards: readonly ImportArchiveTargetCard[]): string[] | null {
    const before = importArchivePayrollPermissions([table], cards);
    const after = importArchivePayrollPermissions([{ ...table, column_map }], cards);
    return before.some((permission) => !after.includes(permission)) ? before : null;
  }

  /** The analysis audits the sha256 on a best effort: here it is written if it is missing (D15). */
  private async keepPayloadHash(tx: Prisma.TransactionClient, run: RunRef, table: RetentionTable): Promise<void> {
    const stored = isRecord(table.decided_by) ? table.decided_by.classifier_payload_sha256 : null;
    const sha256 = typeof stored === 'string' ? stored : classifierPayloadSha256(table.classifier_payload as ClassifierPayload);
    const audited = await tx.audit_logs.findFirst({
      where: {
        resource: 'import_tables',
        resource_id: Number(table.id),
        store_id: run.store_id,
        metadata: { path: ['classifierPayloadSha256'], equals: sha256 },
      },
      select: { id: true },
    });
    if (audited) return;
    await tx.audit_logs.create({
      data: {
        user_id: run.user_id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        action: 'import_classifier_call',
        resource: 'import_tables',
        resource_id: Number(table.id),
        metadata: { run_public_id: run.public_id, table_key: table.table_key, classifierPayloadSha256: sha256 },
      },
    });
  }

  private async dropMessages(tx: Prisma.TransactionClient, run: RunRef): Promise<void> {
    const where = { id: run.id, store_id: run.store_id };
    const found = await tx.import_runs.findFirst({ where, select: { error_detail: true, stage_progress: true } });
    if (!found) return;
    const detail = found.error_detail === null ? null : JSON.stringify(withoutImportMessages(found.error_detail));
    const progress = JSON.stringify(withoutImportMessages(found.stage_progress));
    // Raw: `updated_at` stays, this is not a change of the import.
    await importScopedExecuteRaw(
      tx,
      importScopedSql`UPDATE "import_runs" SET "error_detail" = ${detail}::jsonb, "stage_progress" = ${progress}::jsonb
        WHERE "id" = ${run.id} AND ${tenantSql({ store_id: run.store_id })}`,
    );
  }
}
