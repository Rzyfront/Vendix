import { createHash, randomUUID, type Hash } from 'node:crypto';
import { mkdtemp, open, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { JOURNAL_ENTRIES_IMPORT_FIELDS, JOURNAL_VALUES, journalLineOf } from '../adapters/accounting/journal-entries.plan';
import { ImportTableAnalysisService, type WholeTable } from '../analysis/import-table-analysis.service';
import { ImportApplyPermissionsReader } from '../apply/import-apply.ports';
import { IMPORT_ORIGINAL_COPYING } from '../archive/import-source-archive.service';
import { importScopedExecuteRaw, importScopedQueryRaw, importScopedSql, importScopedTx, tenantSql } from '../common/import-tenant-sql';
import { IMPORT_LIMITS, importCanContinueUntil } from '../contracts/import-decisions';
import { IMPORT_LARGE_MODES, IMPORT_PERMISSIONS, type ImportLargeMode, type ImportPeriodPart } from '../contracts/imports-contract';
import {
  IMPORT_LARGE_MODE_KEY,
  IMPORT_PERIODS_KEY,
  importLargeOn,
  importPeriodsOf,
  type ImportPeriodsContext,
} from '../extract/tabular/tabular-limits';
import { importRunPrefix } from '../ingest/import-ingest.service';
import type { NormalizedCell, NormalizedColumn, NormalizedRow } from '../normalize/normalize.types';
import {
  IMPORT_PERIODS_MESSAGE,
  ImportPeriodsStage,
  PeriodPlanner,
  UNDONE_PERIOD,
  currentPeriodPart,
  periodName,
  periodOrigin,
  periodOriginRef,
  type PeriodLine,
  type PeriodPlan,
  type PeriodsInput,
} from '../split/import-periods.rules';
import { ImportSplitService } from '../split/import-split.service';
import { ImportRunAccessService, STAGING_EDIT_LEASE_KEY, stagingEditLease, type StagingRequestContext } from '../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingService } from '../staging/import-staging.service';
import { compileLayout, fieldReadings, layoutRow, readColumnMap, readLayoutOps, rowData, writtenTexts, type CompiledLayout } from '../staging/staging-layout';
import {
  IMPORT_ANALYSIS_SOURCES_KEY,
  IMPORT_PENDING_ANALYSIS_KEY,
  STAGING_IGNORED_TABLE_STATUSES,
  STAGING_REPLACED_BY_KEY,
  type StagingRunRecord,
} from '../staging/staging.types';
import { stagedRow } from '../analysis/staged-cells';
import { IMPORT_PERIOD_MOVED_EVENT, type ImportPeriodMovedEvent } from './import-run-events';
import { ImportRunTransitionHooks, type ImportRunMove } from './import-run-hooks';
import { nextImportRunNumber } from './import-run-number';
import { initialImportStageProgress } from './import-run-state';
import { ImportRunsService } from './import-runs.service';

const JOURNAL_TARGET = 'journal_entries';
const HOUR_MS = 3_600_000;
/** The slices and their drafts live as long as an original does (§11.3). */
const PART_TTL_MS = 72 * HOUR_MS;
/** Text of a slice kept in memory before it goes to its file. */
const SLICE_BUFFER_CHARS = 64 * 1024;
/** Rows of a part read at once to add them up. */
const SUMS_PAGE_ROWS = 5_000;
const TX_OPTIONS = { timeout: 60_000, maxWait: 10_000 } as const;
const READINGS = fieldReadings(JOURNAL_ENTRIES_IMPORT_FIELDS);

const NOT_JOURNAL_MESSAGE = 'Solo los asientos se pueden cargar por periodos. Este archivo trae otros datos por cargar: guárdalo todo para consulta, o quítalo y súbelo por partes.';
const NO_COLUMNS_MESSAGE = 'No reconocimos las columnas de fecha, cuenta y débito o crédito, y sin ellas no se pueden separar los asientos por mes.';
const AMBIGUOUS_DATE_MESSAGE = 'No se sabe si las fechas del archivo vienen con el día o con el mes primero, y sin eso no se pueden separar por mes. Escríbelas como 2024-03-31.';
const LARGE_OFF_MESSAGE = 'Los archivos de este tamaño llegan en una próxima versión. Divide el archivo y súbelo por partes.';
const GONE_MESSAGE = 'El archivo de esta parte ya no está guardado. Vuelve a subir los asientos que faltan en otra importación: los que ya se cargaron se reconocen y no se repiten.';

const NEVER_CONFIRMED_MESSAGE = 'La parte 1 terminó sin que la confirmaras, así que no se cargó ningún asiento. Vuelve a subir el archivo.';
const TAKEN_MESSAGE = 'Ya estamos continuando esta parte.';

/** Answers that say how to read or load the whole file, not what to do with the books of some months. */
const SAME_ANSWER: readonly string[] = ['movement', 'journal_grouping', 'period'];
/** Rows left out that need nobody: totals, lines in zero and what the person chose not to load. */
const OUT_ON_PURPOSE: readonly string[] = ['total_row', 'zero_balance', 'excluded_by_decision'];
/** A part that never wrote and can be made again. */
const LOST: readonly string[] = ['failed', 'expired'];
/** Where a part can be left stopped: once it loads, nobody waits for it. */
const REVIEWED: readonly string[] = ['uploaded', 'ready', 'needs_input'];
/** Times a step is tried when Redis, S3 or the database do not answer, one a minute, before the person is told. */
const STEP_TRIES = 5;
/** `context` of the first part: who moves the group now ({@link ImportYearSplitService.takeTurn}). */
const TURN_KEY = 'periods_turn';
/** A turn older than this is of a process that died with it. */
const TURN_MAX_MINUTES = 10;
const SWEEP_GROUPS = 200;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** A service that did not answer, or a copy of the files still under way: another try may do. */
const passes = (error: unknown): boolean =>
  !(error instanceof VendixHttpException) || error.getStatus() >= 500 || record(record(error.getResponse()).details).reason === IMPORT_ORIGINAL_COPYING;

type Part = StagingRunRecord & { split_group_id: string; split_part: number };

/** A file of a part that is made again, in the folder of the new one. */
type PartCopy = {
  s3_key: string;
  source: Pick<Prisma.import_sourcesGetPayload<object>, 'sha256' | 'size_bytes' | 'mime' | 'file_name' | 'origin_ref'>;
};

/** How the lines of one table are read. */
interface TableReading {
  table: WholeTable;
  columns: { ref: string; field: string | null }[];
  layout: CompiledLayout;
  /** Column positions of the fields a slice writes one way. */
  at: { date: number; debit: number; credit: number };
}

interface Slice {
  part: number;
  table: WholeTable;
  path: string;
  rows: number;
  size: number;
  sha256: string;
}

/**
 * Entries of several years in one file (odd/tasks/importador-universal.md
 * §18.2, u6-12): sister imports by year and month, in order, each one under
 * the caps of any import and with no voucher apart.
 *
 * Como contador de una tienda que se pasa a Vendix, quiero subir el libro
 * diario de cuatro años en un solo archivo y confirmarlo una vez, para no
 * partirlo a mano ni vigilar cada mes.
 *
 * - `divide` (analysis worker): reads the file twice, writes one CSV per part
 *   and table and creates the parts 2…N. The run stays as part 1 and its
 *   analysis goes on with its own slices, as with any file.
 * - `advance`: when a part ends, the next one is analysed and, if the person
 *   would see nothing to decide, confirmed with what they answered in the
 *   first one. Anything else stops the chain there. It is asked by the moves
 *   of the parts and, if one is lost, every minute.
 * - `resume`: «Continuar». The parts already loaded are never read again.
 *
 * Writes only `import_*` rows; the entries go through the load of any import.
 */
@Injectable()
export class ImportYearSplitService extends ImportPeriodsStage {
  private readonly logger = new Logger(ImportYearSplitService.name);
  private sweeping = false;
  /** Last group the sweep looked at: many that wait for somebody never keep the rest from their turn. */
  private sweptUpTo: string | null = null;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly access: ImportRunAccessService,
    private readonly lifecycle: ImportRunLifecycleService,
    private readonly runs: ImportRunsService,
    private readonly splitter: ImportSplitService,
    private readonly tables: ImportTableAnalysisService,
    private readonly decisions: ImportStagingDecisionsService,
    private readonly staging: ImportStagingService,
    @Optional() private readonly permissions?: ImportApplyPermissionsReader,
    @Optional() private readonly hooks?: ImportRunTransitionHooks,
  ) {
    super();
  }

  // ─── POST …/large ────────────────────────────────────────────────────────

  /**
   * What to do with a file over the cap: «Guardar todo para consulta» or
   * «Cargar los asientos por periodos». Before the analysis it is kept and the
   * analysis starts; after it, keeping it all needs no second reading.
   */
  async choose(publicId: string, body: { mode: ImportLargeMode; revision: number }): Promise<{ public_id: string; status: string }> {
    if (!importLargeOn()) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, LARGE_OFF_MESSAGE, { reason: 'large_off' });
    if (!IMPORT_LARGE_MODES.includes(body.mode)) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    const run = await this.access.authored(publicId);
    this.access.assertNoEditInFlight(run);
    if (run.split_group_id) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, importPeriodsOf(run.context) ? IMPORT_PERIODS_MESSAGE : undefined);
    }
    const reviewing = run.status === 'ready' || (run.status === 'needs_input' && run.needs_input_reason === 'decisions');
    if (run.status !== 'uploaded' && !reviewing) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    const read = reviewing && body.mode === 'archive' ? await this.liveTables(run) : [];
    if (read.length) {
      await this.access.edit(run, body.revision, async (bumped) => {
        const context = { ...record(bumped.context), [IMPORT_LARGE_MODE_KEY]: body.mode };
        await this.tables.leaveOut(bumped, read);
        await this.prisma.import_staging_rows.deleteMany({ where: { run_id: run.id, table_id: { in: read.map((t) => t.id) } } });
        const { row_limit: _limit, ...detail } = record(bumped.error_detail);
        await this.prisma.import_runs.updateMany({
          where: { id: run.id, revision: bumped.revision },
          data: { context: context as Prisma.InputJsonObject, error_detail: detail as Prisma.InputJsonObject },
        });
        await this.decisions.obsolete(run.id, null, 'row_limit');
        await this.decisions.settle({ ...bumped, context, error_detail: detail });
      });
      const now = await this.access.reload(run);
      return { public_id: run.public_id, status: now.status };
    }
    const kept = await this.prisma.import_runs.updateMany({
      where: { id: run.id, revision: body.revision, status: run.status },
      data: {
        context: {
          ...record(run.context),
          [IMPORT_LARGE_MODE_KEY]: body.mode,
          // The whole file is read again: nothing of it is in the preview.
          [IMPORT_ANALYSIS_SOURCES_KEY]: [],
          [IMPORT_PENDING_ANALYSIS_KEY]: [],
        } as Prisma.InputJsonObject,
      },
    });
    if (!kept.count) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, { revision: run.revision });
    const { status } = await this.lifecycle.analyze(publicId, { revision: body.revision });
    return { public_id: run.public_id, status };
  }

  private async liveTables(run: StagingRunRecord): Promise<{ id: bigint }[]> {
    return (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, status: { notIn: [...STAGING_IGNORED_TABLE_STATUSES] } },
      select: { id: true },
    })) as { id: bigint }[];
  }

  // ─── Sharing out (analysis worker) ─────────────────────────────────────────

  async refusal(run: StagingRunRecord, tables: readonly WholeTable[]): Promise<string | null> {
    if (tables.some((t) => t.target_key !== JOURNAL_TARGET)) return NOT_JOURNAL_MESSAGE;
    const readings = await this.readings(run, tables);
    if (readings.some(({ at }) => at.date < 0 || (at.debit < 0 && at.credit < 0))) return NO_COLUMNS_MESSAGE;
    if (readings.some(({ columns }) => !columns.some((c) => c.field === 'account_code'))) return NO_COLUMNS_MESSAGE;
    if (readings.some(({ table, at }) => table.columns[at.date]?.date_ambiguous)) return AMBIGUOUS_DATE_MESSAGE;
    return null;
  }

  async divide(run: StagingRunRecord, input: PeriodsInput): Promise<string | null> {
    const tables = input.reading.loadable;
    const refused = await this.refusal(run, tables);
    if (refused) return refused;
    const readings = new Map((await this.readings(run, tables)).map((r) => [r.table.id, r]));
    const planner = new PeriodPlanner();
    for await (const { table, rows } of input.rows()) {
      await input.checkpoint();
      for (const row of rows) planner.add(this.lineOf(readings.get(table.id) as TableReading, row).line);
    }
    const planned = planner.plan();
    if (!planned.ok) return (planned as { reason: string }).reason;
    const { plan } = planned;

    const folder = await mkdtemp(join(tmpdir(), 'import-periods-'));
    const uploaded: string[] = [];
    try {
      const slices = await this.write(folder, readings, plan, input);
      const ids = plan.parts.map((_, i) => (i === 0 ? run.public_id : (randomUUID() as string)));
      const keyOf = (slice: Slice) =>
        `${importRunPrefix({ organization_id: run.organization_id, store_id: run.store_id, public_id: ids[slice.part - 1] })}${slice.sha256}`;
      for (const slice of slices) {
        await input.checkpoint();
        const key = keyOf(slice);
        await this.s3.putFileEncrypted(key, slice.path, 'text/csv');
        uploaded.push(key);
      }
      await this.create(run, plan, slices, ids, keyOf);
      return null;
    } finally {
      await rm(folder, { recursive: true, force: true });
      await this.dropUnused(run.store_id, uploaded);
    }
  }

  /**
   * The files that no part took. The first part has the same keys for every
   * worker that shares the file out, so the ones of a worker that came late
   * may be of the parts another one created. A killed worker's are swept with
   * their run, and so are these when the database does not answer.
   */
  private async dropUnused(store_id: number, keys: readonly string[]): Promise<void> {
    if (!keys.length) return;
    try {
      const taken = await this.prisma.withoutScope().import_sources.findMany({ where: { store_id, s3_key: { in: [...keys] } }, select: { s3_key: true } });
      const used = new Set(taken.map((source: { s3_key: string | null }) => source.s3_key));
      for (const key of keys) if (!used.has(key)) await this.s3.deleteFile(key);
    } catch (error) {
      this.logger.warn(`[ImportPeriods] files not used left for the sweep: ${(error as Error)?.message ?? error}`);
    }
  }

  private async readings(run: StagingRunRecord, tables: readonly WholeTable[]): Promise<TableReading[]> {
    const stored = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, id: { in: tables.map((t) => t.id) } },
      select: { id: true, column_map: true, layout_ops: true },
    })) as { id: bigint; column_map: unknown; layout_ops: unknown }[];
    return tables.map((table) => {
      const row = stored.find((t) => t.id === table.id);
      const fields = new Map(readColumnMap(row?.column_map).filter((c) => typeof c.column_index === 'number').map((c) => [c.column_index as number, c.field ?? null]));
      const columns = table.columns.map((_, i) => ({ ref: String(i), field: fields.get(i) ?? null }));
      const at = (field: string) => columns.findIndex((c) => c.field === field);
      return { table, columns, layout: compileLayout(readLayoutOps(row?.layout_ops)), at: { date: at('entry_date'), debit: at('debit'), credit: at('credit') } };
    });
  }

  /** A line as the staging would have it, so the plan says what the load will. */
  private lineOf(reading: TableReading, row: NormalizedRow): { line: PeriodLine; data: Record<string, unknown> } {
    const raw = stagedRow(row, reading.table.columns);
    const values = layoutRow('', raw, reading.layout) ?? {};
    const data = rowData(values, reading.columns, READINGS, writtenTexts(raw, reading.layout));
    const { key, date, debit, credit, total } = journalLineOf({ data });
    const cents = (amount: Prisma.Decimal) => BigInt(amount.times(100).toFixed(0));
    return { data, line: { key: `${reading.table.id}|${key}`, date, debit: cents(debit), credit: cents(credit), total } };
  }

  /** One CSV per part and table, with the lines in the order of the file; their sums are the ones of the plan. */
  private async write(folder: string, readings: ReadonlyMap<bigint, TableReading>, plan: PeriodPlan, input: PeriodsInput): Promise<Slice[]> {
    const files = new Map<string, Slice & { handle: FileHandle; hash: Hash; text: string }>();
    const flush = async (file: { handle: FileHandle; hash: Hash; text: string; size: number }) => {
      const bytes = Buffer.from(file.text, 'utf8');
      file.text = '';
      file.hash.update(bytes);
      file.size += bytes.length;
      await file.handle.write(bytes);
    };
    const sums = plan.parts.map(() => ({ rows: 0, debit: 0n, credit: 0n }));
    try {
      for await (const { table, rows } of input.rows()) {
        await input.checkpoint();
        const reading = readings.get(table.id) as TableReading;
        for (const row of rows) {
          const { line, data } = this.lineOf(reading, row);
          const part = plan.partOf(line);
          const sum = sums[part - 1];
          sum.rows += 1;
          if (!line.total) {
            sum.debit += line.debit;
            sum.credit += line.credit;
          }
          const id = `${part}-${table.id}`;
          let file = files.get(id);
          if (!file) {
            const path = join(folder, `${id}.csv`);
            file = { part, table, path, rows: 0, size: 0, sha256: '', handle: await open(path, 'w'), hash: createHash('sha256'), text: csvLine(table.columns.map((c) => c.header)) };
            files.set(id, file);
          }
          file.rows += 1;
          file.text += csvLine(table.columns.map((column, i) => this.cellOf(reading, i, column, row.cells[column.index], data)));
          if (file.text.length >= SLICE_BUFFER_CHARS) await flush(file);
        }
      }
      for (const file of files.values()) {
        await flush(file);
        file.sha256 = file.hash.digest('hex');
      }
    } finally {
      for (const file of files.values()) await file.handle.close();
    }
    plan.parts.forEach((part, i) => {
      const cents = (amount: string) => BigInt(amount.replace('.', ''));
      if (sums[i].rows !== part.rows || sums[i].debit !== cents(part.debit) || sums[i].credit !== cents(part.credit)) {
        throw new Error(`IMPORT_PERIODS_SUMS: part ${part.part} was written with other sums`);
      }
    });
    return [...files.values()]
      .sort((a, b) => a.part - b.part || (a.table.id < b.table.id ? -1 : 1))
      .map(({ part, table, path, rows, size, sha256 }) => ({ part, table, path, rows, size, sha256 }));
  }

  /** Dates in ISO and figures with a decimal comma: a few months alone must not read otherwise. The rest, as the file has it. */
  private cellOf(reading: TableReading, i: number, column: NormalizedColumn, cell: NormalizedCell | undefined, data: Record<string, unknown>): string {
    const { at } = reading;
    if (i === at.debit || i === at.credit) {
      const said = data[i === at.debit ? 'debit' : 'credit'];
      const value = said === undefined || said === '' ? null : Number(said);
      if (value !== null && Number.isFinite(value)) return figure(value);
    }
    if (i === at.date && typeof data.entry_date === 'string') {
      const { date } = journalLineOf({ data: { entry_date: data.entry_date } });
      if (date) return date;
    }
    if (!cell) return '';
    if (column.semantic === 'date' && !column.date_ambiguous && typeof cell.value === 'string' && !cell.issue) return cell.value;
    if (column.semantic === 'money' && typeof cell.value === 'number' && !cell.issue) return figure(cell.value);
    return cell.raw;
  }

  /**
   * The parts, in ONE transaction: the run takes its slices and becomes the
   * first one, and the others are born `uploaded` with theirs. `false`: a
   * killed worker had already done it, or the run is no longer in analysis.
   */
  private async create(run: StagingRunRecord, plan: PeriodPlan, slices: readonly Slice[], ids: readonly string[], keyOf: (slice: Slice) => string): Promise<boolean> {
    const scope = { store_id: run.store_id };
    const group = randomUUID();
    const now = new Date();
    const original = slices[0].table.source.row;
    return importScopedTx(this.prisma.withoutScope(), scope, async (tx) => {
      const [locked] = await importScopedQueryRaw<{ status: string; revision: number; split_group_id: string | null; context: unknown }[]>(
        tx,
        importScopedSql`SELECT "status", "revision", "split_group_id", "context" FROM "import_runs" WHERE "id" = ${run.id} AND ${tenantSql(scope)} FOR UPDATE`,
      );
      if (locked?.status !== 'analyzing' || locked.revision !== run.revision || locked.split_group_id) return false;
      const context = record(locked.context);
      const inherited = Object.fromEntries(
        Object.entries(context).filter(([key]) => ![IMPORT_ANALYSIS_SOURCES_KEY, IMPORT_PENDING_ANALYSIS_KEY, STAGING_EDIT_LEASE_KEY].includes(key)),
      );
      const expires_at = new Date(now.getTime() + PART_TTL_MS);
      for (const part of plan.parts) {
        const first = part.part === 1;
        const target = first
          ? run.id
          : ((await tx.import_runs.create({
              data: {
                ...scope,
                public_id: ids[part.part - 1],
                organization_id: run.organization_id,
                number: await nextImportRunNumber(tx, run.store_id),
                user_id: run.user_id,
                origin: run.origin,
                context: { ...inherited, [IMPORT_PERIODS_KEY]: {} } as Prisma.InputJsonObject,
                status: 'uploaded',
                revision: 0,
                stage_progress: initialImportStageProgress() as unknown as Prisma.InputJsonValue,
                expires_at,
                split_group_id: group,
                split_part: part.part,
              },
              select: { id: true },
            })) as { id: number }).id;
        const mine: number[] = [];
        for (const slice of slices.filter((s) => s.part === part.part)) {
          const created = await tx.import_sources.create({
            data: {
              ...scope,
              run_id: target,
              organization_id: run.organization_id,
              s3_key: keyOf(slice),
              sha256: slice.sha256,
              size_bytes: BigInt(slice.size),
              mime: 'text/csv',
              file_name: sliceName(original.file_name, part, plan.parts),
              storage_status: 'stored',
              origin_ref: periodOriginRef(run.id, slice.table.id),
              split_group_id: group,
            },
            select: { id: true },
          });
          mine.push(created.id);
        }
        if (!first) continue;
        const periods: ImportPeriodsContext = { plan: { parts: plan.parts, years: plan.years, total: plan.total } };
        await tx.import_runs.updateMany({
          where: { id: run.id, ...scope },
          data: {
            split_group_id: group,
            split_part: 1,
            context: { ...context, [IMPORT_ANALYSIS_SOURCES_KEY]: mine, [IMPORT_PERIODS_KEY]: periods } as unknown as Prisma.InputJsonObject,
          },
        });
      }
      // The original stays with the first part, for its other sheets; its entries are in the slices.
      await tx.import_sources.updateMany({
        where: { id: original.id, run_id: run.id, ...scope },
        data: { row_count_estimate: null, split_group_id: group },
      });
      for (const id of new Set(slices.map((s) => s.table.id))) {
        const table = await tx.import_tables.findFirst({ where: { id, run_id: run.id, ...scope }, select: { decided_by: true } });
        await tx.import_tables.updateMany({
          where: { id, run_id: run.id, ...scope },
          data: { status: 'skipped', decided_by: { ...record(table?.decided_by), [STAGING_REPLACED_BY_KEY]: 'periods' } as Prisma.InputJsonObject },
        });
      }
      // What was answered is kept for the parts (`inheritCorrected`); each one asks what is still open.
      await tx.import_decisions.updateMany({
        where: { run_id: run.id, ...scope, table_id: { in: slices.map((s) => s.table.id) }, status: 'open' },
        data: { status: 'obsolete' },
      });
      return true;
    }, TX_OPTIONS);
  }

  // ─── The chain ─────────────────────────────────────────────────────────────

  @OnEvent(IMPORT_PERIOD_MOVED_EVENT, { async: true })
  async onMoved(event: ImportPeriodMovedEvent): Promise<void> {
    await this.advance(event).catch((error: unknown) =>
      this.logger.warn(`[ImportPeriods] group=${event.split_group_id}: ${(error as Error)?.message ?? error}`),
    );
  }

  /** A move whose event was lost (a deploy) is found here. */
  @Cron(CronExpression.EVERY_MINUTE, { name: 'import-periods-advance' })
  async sweep(): Promise<void> {
    if (this.sweeping || !importLargeOn()) return;
    this.sweeping = true;
    try {
      const waiting = await this.prisma.withoutScope().import_runs.findMany({
        where: { status: { in: [...REVIEWED] }, split_group_id: this.sweptUpTo ? { gt: this.sweptUpTo } : { not: null }, split_part: { gt: 1 }, context: { path: [IMPORT_PERIODS_KEY], not: Prisma.AnyNull } },
        select: { store_id: true, split_group_id: true },
        distinct: ['split_group_id'],
        orderBy: { split_group_id: 'asc' },
        take: SWEEP_GROUPS,
      });
      this.sweptUpTo = waiting.length < SWEEP_GROUPS ? null : (waiting[waiting.length - 1].split_group_id as string);
      for (const { store_id, split_group_id } of waiting) await this.onMoved({ store_id, split_group_id: split_group_id as string });
    } catch (error) {
      this.logger.error(`[ImportPeriods] sweep failed: ${(error as Error)?.message ?? error}`);
    } finally {
      this.sweeping = false;
    }
  }

  /** Moves the group one step, if nothing waits for the person. Safe to call at any time and more than once. */
  async advance(group: { store_id: number; split_group_id: string }): Promise<void> {
    const parts = await this.partsOf(group);
    const [first] = parts;
    if (!first) return;
    if (!first.confirmed_at) {
      // Never confirmed and gone: the person confirmed nothing of this file.
      if (['cancelled', 'expired', 'failed'].includes(first.status)) {
        for (const part of parts.slice(1)) await this.as(part, () => this.runs.transition(part.id, 'cancelled', { from: ['uploaded'] }));
      }
      return;
    }
    const turn = await this.takeTurn(first);
    if (!turn) return;
    let more = false;
    try {
      // Read again: whoever had the turn may have moved it.
      more = await this.move(await this.partsOf(group));
    } finally {
      more = (await this.leaveTurn(first, turn)) || more;
    }
    if (more) await this.advance(group);
  }

  /** One step of the part whose turn it is. `true`: there is another one to take now. */
  private async move(parts: readonly Part[]): Promise<boolean> {
    const [first] = parts;
    // The person confirmed it: it stopped nothing any more.
    for (const p of parts) {
      const periods = importPeriodsOf(p.context);
      if (p.status === 'completed' && periods?.stopped) await this.setPeriods(p, { ...periods, stopped: undefined });
    }
    const part = currentPeriodPart(parts);
    if (!part || part === first) return false;
    const periods = importPeriodsOf(part.context) as ImportPeriodsContext;
    if (periods.stopped) return false;
    const { skip_invalid } = record(record(first.context).confirm);
    if (part.status === 'uploaded') {
      await this.renew(parts);
      await this.setPeriods(part, { ...periods, auto_revision: part.revision + 1 });
      await this.stepped(part, () => this.lifecycle.analyze(part.public_id, { revision: part.revision }));
      return false;
    }
    // Once the person touched it, it is theirs to confirm.
    if (part.revision !== periods.auto_revision) return false;
    // Left by a step that was cut short: it goes on when the lease ends.
    if (stagingEditLease(part)) return false;
    const before = parts.slice(0, parts.indexOf(part));
    if (part.status === 'needs_input' && part.needs_input_reason === 'decisions') {
      // Its move to «Lista» was told before its revision was noted: it goes on from here.
      return this.stepped(part, () => this.answerAsBefore(part, before));
    }
    if (part.status !== 'ready') return false;
    await this.stepped(part, async () => {
      if (skip_invalid !== true && (await this.leavesOut(part, before))) return false;
      if (!(await this.sameSums(part, first))) {
        this.logger.error(`[ImportPeriods] run=${part.public_id} part=${part.split_part}: its rows are not the ones of the file`);
        return false;
      }
      const revision = (await this.splitter.assertConfirmOrder(part.public_id, part.revision)) ?? part.revision;
      await this.lifecycle.confirm(part.public_id, { revision, skip_invalid: skip_invalid === true });
    });
    return false;
  }

  /**
   * One at a time per group: the event of a part and the sweep of each minute
   * may arrive together, and the one that lost would tell the person that a
   * part waits for them while it loads. Who does not get it leaves word, and
   * the one that has it looks again when it ends. Answers its own mark, or
   * `null` when somebody else has it.
   */
  private async takeTurn({ id, store_id }: Part): Promise<string | null> {
    const mark = randomUUID() as string;
    const taken = await importScopedQueryRaw<{ mine: boolean }[]>(
      this.prisma.withoutScope(),
      importScopedSql`UPDATE "import_runs" r
        SET "context" = jsonb_set(COALESCE(r."context", '{}'::jsonb), ARRAY[${TURN_KEY}]::text[], CASE
          WHEN (r."context" -> ${TURN_KEY}::text ->> 'until')::timestamptz > now() THEN (r."context" -> ${TURN_KEY}::text) || '{"again": true}'::jsonb
          ELSE jsonb_build_object('until', now() + ${TURN_MAX_MINUTES}::int * interval '1 minute', 'again', false, 'by', ${mark}::text) END)
        WHERE r."id" = ${id} AND ${tenantSql({ store_id }, 'r')}
        RETURNING NOT (r."context" -> ${TURN_KEY}::text ->> 'again')::boolean AS mine`,
    );
    return taken[0]?.mine === true ? mark : null;
  }

  /** `true`: somebody asked meanwhile. One that took longer than its turn leaves alone the one of who came next. */
  private async leaveTurn({ id, store_id }: Part, mark: string): Promise<boolean> {
    const left = await importScopedQueryRaw<{ again: boolean | null }[]>(
      this.prisma.withoutScope(),
      importScopedSql`WITH had AS (
          SELECT h."id", (h."context" -> ${TURN_KEY}::text ->> 'again')::boolean AS again FROM "import_runs" h
          WHERE h."id" = ${id} AND ${tenantSql({ store_id }, 'h')}
            AND h."context" -> ${TURN_KEY}::text ->> 'by' = ${mark} FOR UPDATE
        )
        UPDATE "import_runs" r SET "context" = r."context" - ${TURN_KEY}::text FROM had WHERE r."id" = had."id" RETURNING had.again`,
    );
    return left[0]?.again === true;
  }

  /**
   * The cards of a part whose answer in an earlier one was a rule for the
   * whole file ({@link SAME_ANSWER}): the last thing the person said, in
   * whichever part it was first asked. With any other card open nothing is
   * answered: the person has to look at it. `false`: it waits for them.
   */
  private async answerAsBefore(part: Part, before: readonly Part[]): Promise<boolean> {
    const said = await this.saidIn(before);
    let revision = part.revision;
    for (let i = 0; i < SAME_ANSWER.length; i += 1) {
      const open = (await this.decisions.list(part.id)).filter((d) => d.status === 'open' && d.impact === 'high');
      if (!open.length) break;
      if (open.some((d) => !SAME_ANSWER.includes(d.kind) || !said.get(d.kind))) return false;
      const [card] = open;
      await this.staging.decide(part.public_id, card.id, { revision, value: said.get(card.kind) as string });
      const now = await this.access.reload(part);
      revision = now.revision;
      if (now.status === 'ready') return true;
    }
    return false;
  }

  /** What was answered in those parts, the latest one over the ones before. */
  private async saidIn(parts: readonly Part[]): Promise<Map<string, string>> {
    const said = new Map<string, string>();
    for (const part of parts) {
      for (const card of await this.decisions.list(part.id)) {
        const value = card.status === 'resolved' ? chosenOf(card.chosen) : null;
        if (value) said.set(card.kind, value);
      }
    }
    return said;
  }

  /**
   * «Continuar»: from the part that stopped, never from the start. One that
   * did not write is made again (the first one, with its review, because its
   * answers are the ones of the rest); one the person discarded or undid, or
   * that loaded half and can no longer go on, stays as it is and the next goes.
   */
  async resume(publicId: string): Promise<{ public_id: string; part: number }> {
    const run = await this.access.authored(publicId);
    if (!run.split_group_id || !importPeriodsOf(run.context)) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    const group = { store_id: run.store_id, split_group_id: run.split_group_id };
    const parts = await this.partsOf(group);
    const part = parts[0]?.confirmed_at ? currentPeriodPart(parts) : parts[0];
    if (!part) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, 'Todas las partes ya se cargaron.');
    const answer = { public_id: part.public_id, part: part.split_part };
    const periods = importPeriodsOf(part.context) ?? {};
    const first = part === parts[0];
    const until = importCanContinueUntil(part.undo_until);
    const past = part.status === 'partial' && !(until && until.getTime() > Date.now());
    if (!first && part.status === 'uploaded') {
      await this.setPeriods(part, { ...periods, stopped: undefined, tries: undefined });
    } else if (UNDONE_PERIOD.includes(part.status) || past || (!first && part.status === 'cancelled')) {
      await this.setPeriods(part, { ...periods, left_out: true });
    } else if (LOST.includes(part.status) && (!first || part.confirmed_at)) {
      answer.public_id = await this.again(part);
      if (first) {
        await this.renew(parts);
        await this.lifecycle.analyze(answer.public_id, { revision: 0 });
        return answer;
      }
    } else if (first && !part.confirmed_at && ['failed', 'expired', 'cancelled'].includes(part.status)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, NEVER_CONFIRMED_MESSAGE, answer);
    } else {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, `La parte ${part.split_part} te está esperando: ábrela para revisarla.`, answer);
    }
    await this.advance(group);
    return answer;
  }

  /** The same slices in a new import, in the place of a part that never wrote. */
  private async again(part: Part): Promise<string> {
    // The first part also has the whole file, for its other sheets: they stay with the import that failed.
    const sources = (await this.prisma.import_sources.findMany({ where: { run_id: part.id }, orderBy: { id: 'asc' } })).filter((s) => periodOrigin(s.origin_ref));
    const public_id = randomUUID() as string;
    const copies: PartCopy[] = [];
    for (const source of sources) {
      const from = source.storage_status === 'stored' ? source.s3_key : source.archived_at && !source.archive_deleted_at ? source.archive_key : null;
      if (!from) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, GONE_MESSAGE);
      const s3_key = `${importRunPrefix({ organization_id: part.organization_id, store_id: part.store_id, public_id })}${source.sha256}`;
      await this.s3.copyObjectEncrypted(from, s3_key).catch(() => {
        throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, GONE_MESSAGE);
      });
      copies.push({ s3_key, source });
    }
    try {
      await this.replace(part, public_id, copies);
    } catch (error) {
      await this.dropUnused(part.store_id, copies.map(({ s3_key }) => s3_key));
      throw error;
    }
    return public_id;
  }

  /** The new import takes the place of the part, once: a second «Continuar» at the same time waits here and finds it taken. */
  private async replace(part: Part, public_id: string, copies: readonly PartCopy[]): Promise<void> {
    const scope = { store_id: part.store_id };
    await importScopedTx(this.prisma.withoutScope(), scope, async (tx) => {
      const free = await importScopedQueryRaw<{ id: number }[]>(
        tx,
        importScopedSql`SELECT r."id" FROM "import_runs" r WHERE r."id" = ${part.id} AND ${tenantSql(scope, 'r')}
          AND r."context" -> ${IMPORT_PERIODS_KEY}::text ->> 'made_again' IS DISTINCT FROM 'true' FOR UPDATE`,
      );
      if (!free.length) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, TAKEN_MESSAGE);
      const left = await tx.import_runs.updateMany({
        where: { id: part.id, ...scope, status: part.status, revision: part.revision },
        data: { context: { ...record(part.context), [IMPORT_PERIODS_KEY]: { ...importPeriodsOf(part.context), made_again: true } } as unknown as Prisma.InputJsonObject },
      });
      if (!left.count) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
      const { confirm: _confirm, [IMPORT_ANALYSIS_SOURCES_KEY]: _read, [IMPORT_PENDING_ANALYSIS_KEY]: _pending, [STAGING_EDIT_LEASE_KEY]: _lease, [TURN_KEY]: _turn, ...context } = record(part.context);
      const plan = importPeriodsOf(part.context)?.plan;
      const created = await tx.import_runs.create({
        data: {
          ...scope,
          public_id,
          organization_id: part.organization_id,
          number: await nextImportRunNumber(tx, part.store_id),
          user_id: part.user_id,
          origin: part.origin,
          context: { ...context, [IMPORT_PERIODS_KEY]: plan ? { plan } : {} } as unknown as Prisma.InputJsonObject,
          status: 'uploaded',
          revision: 0,
          stage_progress: initialImportStageProgress() as unknown as Prisma.InputJsonValue,
          expires_at: new Date(Date.now() + PART_TTL_MS),
          split_group_id: part.split_group_id,
          split_part: part.split_part,
        },
        select: { id: true },
      });
      for (const { s3_key, source } of copies) {
        await tx.import_sources.create({
          data: {
            ...scope,
            run_id: created.id,
            organization_id: part.organization_id,
            s3_key,
            sha256: source.sha256,
            size_bytes: source.size_bytes,
            mime: source.mime,
            file_name: source.file_name,
            storage_status: 'stored',
            origin_ref: source.origin_ref,
            split_group_id: part.split_group_id,
          },
        });
      }
    }, TX_OPTIONS);
  }

  private async partsOf(group: { store_id: number; split_group_id: string }): Promise<Part[]> {
    const parts = (await this.prisma.withoutScope().import_runs.findMany({
      where: { store_id: group.store_id, split_group_id: group.split_group_id },
      orderBy: [{ split_part: 'asc' }, { id: 'asc' }],
    })) as unknown as Part[];
    return parts.filter((p) => importPeriodsOf(p.context) && !importPeriodsOf(p.context)?.made_again);
  }

  /**
   * One step in the name of who confirmed the first part, with the permissions
   * they have now. `false`: it was not taken. What the person has to see stops
   * the group there; a service that did not answer is tried again by the sweep.
   */
  private async stepped(part: Part, step: () => Promise<unknown>): Promise<boolean> {
    let passing = false;
    const outcome = await this.as(part, step).catch((error: unknown) => {
      passing = passes(error);
      this.logger.warn(`[ImportPeriods] run=${part.public_id} part=${part.split_part} ${passing ? 'not now' : 'stopped'}: ${(error as Error)?.message ?? error}`);
      return false;
    });
    if (outcome !== false) return true;
    // It may have moved before it failed: only a part still there waits.
    const now = (await this.prisma.withoutScope().import_runs.findFirst({ where: { id: part.id, store_id: part.store_id } })) as Part | null;
    if (!now || now.status !== part.status) return false;
    const periods = importPeriodsOf(now.context) ?? {};
    const tries = (periods.tries ?? 0) + 1;
    if (passing && tries < STEP_TRIES) {
      await this.setPeriods(now, { ...periods, tries });
      return false;
    }
    await this.setPeriods(now, { ...periods, tries: undefined, stopped: true });
    // Now it is told: while it went on by itself nobody was.
    const at = { status: now.status, needs_input_reason: now.needs_input_reason } as ImportRunMove['to'];
    await this.hooks?.afterMove({ run_id: now.id, store_id: now.store_id, from: { status: 'analyzing' }, to: at, sets_completion: false });
    return false;
  }

  private async as<T>(part: Part, fn: () => Promise<T>): Promise<T | false> {
    const { id: user_id, store_id, organization_id } = { id: part.user_id, store_id: part.store_id, organization_id: part.organization_id };
    const snapshot = { run_id: part.id, public_id: part.public_id, user_id, store_id, organization_id, roles: [], permissions: [], request_id: `import-periods-${part.public_id}` };
    const granted = (await this.permissions?.current(snapshot, store_id)) ?? [];
    if (granted !== 'all' && !granted.includes(IMPORT_PERMISSIONS.use)) return false;
    const context: StagingRequestContext = {
      ...snapshot,
      is_super_admin: granted === 'all',
      is_owner: false,
      roles: granted === 'all' ? ['super_admin'] : [],
      permissions: granted === 'all' ? [] : [...granted],
      periods_step: true,
    };
    return RequestContextService.runIsolated(context, fn);
  }

  /** Writes only its key: the rest of the context may have changed since it was read. */
  private async setPeriods(part: Part, periods: ImportPeriodsContext): Promise<void> {
    const value = JSON.stringify(periods);
    const moved = await importScopedExecuteRaw(
      this.prisma.withoutScope(),
      importScopedSql`UPDATE "import_runs" SET "context" = jsonb_set(COALESCE("context", '{}'::jsonb), ARRAY[${IMPORT_PERIODS_KEY}]::text[], ${value}::jsonb), "updated_at" = now()
        WHERE "id" = ${part.id} AND ${tenantSql({ store_id: part.store_id })} AND "revision" = ${part.revision} AND "status"::text = ${part.status}`,
    );
    if (moved) part.context = { ...record(part.context), [IMPORT_PERIODS_KEY]: JSON.parse(value) };
  }

  /** The parts that wait their turn do not expire while the ones before load. */
  private async renew(parts: readonly Part[]): Promise<void> {
    const expires_at = new Date(Date.now() + IMPORT_LIMITS.unconfirmedStagingTtlHours * HOUR_MS);
    await this.prisma.withoutScope().import_runs.updateMany({
      where: { store_id: parts[0].store_id, id: { in: parts.map((p) => p.id) }, status: 'uploaded', expires_at: { lt: expires_at } },
      data: { expires_at },
    });
  }

  /**
   * Whether loading it would leave out something nobody chose to: rows with an
   * error, and vouchers the plan only warns about (an account that is not in
   * the chart, a closed period). In the first part the person saw them.
   */
  private async leavesOut(part: Part, before: readonly Part[]): Promise<boolean> {
    const chosen = [...OUT_ON_PURPOSE];
    if ((await this.saidIn(before)).get('period') === JOURNAL_VALUES.exclude) chosen.push('period_missing');
    const [found] = await importScopedQueryRaw<{ out: boolean }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT EXISTS (
        SELECT 1 FROM "import_staging_rows" r
        WHERE r."run_id" = ${part.id} AND ${tenantSql({ store_id: part.store_id }, 'r')} AND NOT r."excluded"
          AND (r."status" = 'error' OR (r."action" = 'skip' AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(r."errors") e WHERE e ->> 'code' = ANY(${chosen})
          )))
      ) AS out`,
    );
    return found?.out !== false;
  }

  /** What is about to load is what the file had for this part: rows, debits and credits. */
  private async sameSums(part: Part, first: Part): Promise<boolean> {
    const planned = importPeriodsOf(first.context)?.plan?.parts.find((p) => p.part === part.split_part);
    if (!planned) return false;
    const read = { rows: 0, debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(0) };
    let after = 0n;
    for (;;) {
      const page = (await this.prisma.import_staging_rows.findMany({
        where: { run_id: part.id, id: { gt: after } },
        select: { id: true, data: true },
        orderBy: { id: 'asc' },
        take: SUMS_PAGE_ROWS,
      })) as { id: bigint; data: Record<string, unknown> }[];
      for (const { data } of page) {
        const line = journalLineOf({ data });
        read.rows += 1;
        if (line.total) continue;
        read.debit = read.debit.plus(line.debit);
        read.credit = read.credit.plus(line.credit);
      }
      if (page.length < SUMS_PAGE_ROWS) break;
      after = page[page.length - 1].id;
    }
    return read.rows === planned.rows && read.debit.eq(planned.debit) && read.credit.eq(planned.credit);
  }
}

const chosenOf = (chosen: unknown): string | null => {
  const { value } = record(chosen);
  return typeof value === 'string' ? value : null;
};

/** `1250000`, `1234,50`: never three decimals, which would read as thousands. */
function figure(value: number): string {
  if (Number.isInteger(value)) return String(value);
  const [units, decimals] = new Prisma.Decimal(String(value)).toFixed().split('.');
  const padded = decimals.padEnd(2, '0');
  return `${units},${padded.length === 3 ? `${padded}0` : padded}`;
}

const csvLine = (cells: readonly string[]): string => `${cells.map((cell) => (/[",;\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell)).join(',')}\n`;

function sliceName(fileName: string, part: ImportPeriodPart, parts: readonly ImportPeriodPart[]): string {
  const base = fileName.replace(/\.[^.]+$/, '').slice(0, 180);
  return `${base} · parte ${part.part} de ${parts.length} · ${periodName(part)}.csv`;
}
