import { Injectable, Optional } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { IMPORT_STOCK_NOT_LOADED } from '../apply/import-apply.types';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  IMPORT_DEFERRED_LABELS,
  IMPORT_TARGET_LABELS,
  IMPORT_UNSUPPORTED_LABELS,
} from '../classify/cascade/target-labels';
import type { FieldSpec, ImportReplacedBy, ImportRetryLink, ImportRowOutcome, ImportRunCountView, ImportTargetKey } from '../contracts/imports-contract';
import { hiddenPayrollTables, type ImportArchiveTable } from '../archive/import-archive-payroll';
import { booksReader } from '../accounting/shared-books';
import { withoutBookFigures } from '../adapters/import-subledgers-answer';
import { isReceivedXmlRegistered } from '../extract/xml-ubl-derive/received-xml-delivery';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { importCanReadTarget } from '../reports/import-report-permissions';
import type { StagingRunRecord } from '../staging/staging.types';
import type { QueryImportOutcomesDto } from './dto/query-import-outcomes.dto';
import { IMPORT_TALLY_NEEDS_ANALYSIS, importNotLoadedText, importOutcomeReasonText, importStockReasonText } from './import-row-outcomes.labels';
import { IMPORT_EXCLUSION_CODES, IMPORT_OUTCOME_CODES, type ImportRunTally } from './import-row-outcomes.types';
import { importRowReason, type StagedRowOfReason, type TableOfReason } from './import-row-reason';

export interface ImportRowOutcomeView {
  table_id: string | null;
  source_id: number;
  file_name: string;
  locator: string;
  row_number: number;
  outcome: ImportRowOutcome;
  failure_code: string | null;
  reason: string | null;
  matched_by: string | null;
  entity: string | null;
  entity_id: number | null;
  /** Only with `without_stock`: the product as the file calls it; absent once the rows are purged. */
  name?: string;
}

/**
 * A retry that left nothing in the store (`failed` = not one page applied):
 * its rows are still the parent's to retry, as `retryErrors` allows.
 */
const DROPPED_RETRY_STATUSES = ['cancelled', 'expired', 'failed', 'reverted'];

const stockReasonsView = (reasons: Record<string, number> | undefined) =>
  Object.entries(reasons ?? {}).map(([code, count]) => ({ code, count, text: importStockReasonText(code) }));

const rowsText = (rows: number): string => `${rows} ${rows === 1 ? 'reintentada' : 'reintentadas'}`;

/** Nobody has to fix these: the person left the row out, or there is nothing in it to load. */
const NOTHING_TO_FIX: readonly string[] = ['excluded_by_decision', 'total_row', 'zero_balance'];
const LEFT_OUT_BY_MODULE: ReadonlySet<string> = new Set(IMPORT_EXCLUSION_CODES.filter((code) => !NOTHING_TO_FIX.includes(code)));

/** The row did not load and somebody has to fix it: with an error, or left out by its module (an entry that does not balance). */
const notLoaded = (outcome: string, code: string | null): outcome is 'error' | 'excluded' =>
  outcome === 'error' || (outcome === 'excluded' && code !== null && LEFT_OUT_BY_MODULE.has(code));

interface TableNames extends ImportArchiveTable {
  id: bigint;
  source_id: number;
  table_key: string;
  locator: string | null;
  target_key: string | null;
  deferred_kind: string | null;
  unsupported_kind: string | null;
  decided_by: unknown;
}

export function tableLabel(table: Pick<TableNames, 'unsupported_kind' | 'deferred_kind' | 'target_key'> | undefined): string {
  const labels: [string | null | undefined, Readonly<Record<string, string>>][] = [
    [table?.unsupported_kind, IMPORT_UNSUPPORTED_LABELS],
    [table?.deferred_kind, IMPORT_DEFERRED_LABELS],
    [table?.target_key, IMPORT_TARGET_LABELS],
  ];
  for (const [key, names] of labels) if (key && names[key]) return names[key];
  return 'Sin módulo';
}

/**
 * Reads the count of a run and the result of its rows (§18.1). Both live in
 * `import_runs.tally` and `import_row_outcomes`, which no purge of the staging
 * touches, so they say the same a month later.
 */
@Injectable()
export class ImportRowOutcomesService {
  constructor(
    private readonly prisma: StorePrismaService,
    @Optional() private readonly registry?: ImportTargetRegistry,
    /** Whether the books are of the organization (absent in unit specs: the reader needs its permission). */
    @Optional() private readonly fiscalScope?: FiscalScopeService,
  ) {}

  async count(run: Pick<StagingRunRecord, 'id' | 'tally' | 'parent_run_id' | 'row_count'> & { status?: string }): Promise<ImportRunCountView> {
    const tally = this.stored(run.tally);
    const [names, retry_of, retries, replaced] = await Promise.all([
      tally ? this.names(run.id) : null,
      this.parentOf(run, tally),
      this.retriesOf(run.id),
      this.replacedBy(run),
    ]);
    if (!tally || !names) return { tally: null, retry_of, retries, ...replaced };
    const byId = new Map(names.tables.map((t) => [t.id.toString(), t]));
    return {
      tally: {
        ...tally,
        tables: tally.tables.map((table) => {
          const named = byId.get(table.table_id);
          const { updated_stock_reasons, unchanged_stock_reasons, ...rest } = table;
          return {
            ...rest,
            file_name: names.files.get(table.source_id) ?? '',
            locator: named?.locator ?? '',
            label: tableLabel(named),
            stock_reasons: stockReasonsView(table.stock_reasons),
            ...(updated_stock_reasons ? { updated_stock_reasons: stockReasonsView(updated_stock_reasons) } : {}),
            ...(unchanged_stock_reasons ? { unchanged_stock_reasons: stockReasonsView(unchanged_stock_reasons) } : {}),
            ...(table.received === null
              ? { notice: IMPORT_TALLY_NEEDS_ANALYSIS }
              : named?.target_key === 'received_documents_xml' && isReceivedXmlRegistered(named)
                ? { notice: importOutcomeReasonText('excluded', IMPORT_OUTCOME_CODES.registered) as string }
                : {}),
          };
        }),
      },
      retry_of,
      retries,
      ...replaced,
    };
  }

  async page(
    run: Pick<StagingRunRecord, 'id'> & { user_id?: number },
    query: QueryImportOutcomesDto,
  ): Promise<{ data: ImportRowOutcomeView[]; total: number; page: number; limit: number }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { tables, files } = await this.names(run.id);
    const keyOf = (t: { source_id: number; table_key: string }) => `${t.source_id}:${t.table_key}`;
    const byKey = new Map(tables.map((t) => [keyOf(t), t]));
    const only = query.table_id ? tables.find((t) => t.id.toString() === query.table_id) : undefined;
    if (query.table_id && !only) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    const where = {
      run_id: run.id,
      ...(only ? { source_id: only.source_id, table_key: only.table_key } : {}),
      ...(query.outcome ? { outcome: query.outcome } : {}),
      ...(query.without_stock ? { failure_code: IMPORT_STOCK_NOT_LOADED } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.import_row_outcomes.findMany({
        where,
        orderBy: [{ source_id: 'asc' }, { table_key: 'asc' }, { row_number: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.import_row_outcomes.count({ where }),
    ]);
    const shown = [...new Set(rows.map(keyOf))].flatMap((key) => byKey.get(key as string) ?? []);
    // What a cell of Nómina says stays with who may see it, also once its sheet moved to another module.
    const payroll = await hiddenPayrollTables(this.prisma, run, shown, RequestContextService.getContext() ?? {});
    const staged = query.without_stock
      ? await this.withoutStockOf(run.id, rows.filter((row) => !payroll.has(byKey.get(keyOf(row))?.id as bigint)).map((row) => ({ table_id: byKey.get(keyOf(row))?.id, row_number: row.row_number })))
      : null;
    const reasons = await this.reasonsOf(
      run.id,
      rows.flatMap((row) => {
        const table = byKey.get(keyOf(row));
        return table && !payroll.has(table.id) && notLoaded(row.outcome, row.failure_code)
          ? [{ table, row_number: row.row_number, outcome: row.outcome, code: row.failure_code }]
          : [];
      }),
    );
    return {
      data: rows.map((row) => {
        const table = byKey.get(keyOf(row));
        const outcome = row.outcome as ImportRowOutcome;
        const own = staged?.get(`${table?.id}:${row.row_number}`);
        return {
          table_id: table?.id.toString() ?? null,
          source_id: row.source_id,
          file_name: files.get(row.source_id) ?? '',
          locator: table?.locator ?? '',
          row_number: row.row_number,
          outcome,
          failure_code: row.failure_code,
          reason:
            own?.reason ??
            reasons.get(`${table?.id}:${row.row_number}`) ??
            (notLoaded(outcome, row.failure_code) ? importNotLoadedText(outcome, row.failure_code) : importOutcomeReasonText(outcome, row.failure_code)),
          matched_by: row.matched_by,
          entity: row.entity,
          entity_id: row.entity_id,
          ...(own?.name ? { name: own.name } : {}),
        };
      }),
      total,
      page,
      limit,
    };
  }

  /**
   * Product of each of those rows and why it has no stock, by `table:row`: its
   * cells and the last notice the load left in the staging, which whoever opens
   * the import already reads there. Empty once the staging is purged (D15).
   */
  private async withoutStockOf(
    runId: number,
    rows: readonly { table_id: bigint | undefined; row_number: number }[],
  ): Promise<Map<string, { name: string | null; reason: string | null }>> {
    const out = new Map<string, { name: string | null; reason: string | null }>();
    const tables = [...new Set(rows.flatMap((row) => (row.table_id === undefined ? [] : [row.table_id])))];
    if (tables.length === 0) return out;
    const staged = await this.prisma.import_staging_rows.findMany({
      where: { run_id: runId, table_id: { in: tables }, row_number: { in: rows.map((row) => row.row_number) } },
      select: { table_id: true, row_number: true, errors: true, data: true },
    });
    for (const row of staged) {
      const notices = (Array.isArray(row.errors) ? row.errors : []) as { code?: unknown; reason?: unknown }[];
      const reason = notices.filter(({ code, reason }) => code === IMPORT_STOCK_NOT_LOADED && typeof reason === 'string').at(-1)?.reason;
      const { name, sku } = (row.data ?? {}) as { name?: unknown; sku?: unknown };
      const called = [name, sku].find((value): value is string => typeof value === 'string' && value.trim() !== '');
      out.set(`${row.table_id}:${row.row_number}`, {
        name: called?.trim() ?? null,
        reason: typeof reason === 'string' ? importStockReasonText(reason) : null,
      });
    }
    return out;
  }

  /**
   * Why each of those rows did not load, by `table:row`: its column, what the
   * file says there and what to do (u5-54). Read from the staging, never
   * stored, and only for whoever may read the module of the table, as in the
   * download. Empty once the staging is purged (D15): the code is left.
   */
  private async reasonsOf(
    runId: number,
    rows: readonly { table: TableNames; row_number: number; outcome: 'error' | 'excluded'; code: string | null }[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const viewer = RequestContextService.getContext();
    const readable = rows.filter(({ table }) => viewer && importCanReadTarget(table.target_key, viewer.permissions ?? [], !!viewer.is_super_admin));
    if (readable.length === 0) return out;
    const ids = [...new Set(readable.map(({ table }) => table.id))];
    const [tables, staged] = await Promise.all([
      this.prisma.import_tables.findMany({ where: { run_id: runId, id: { in: ids } }, select: { id: true, column_map: true, layout_ops: true } }),
      this.prisma.import_staging_rows.findMany({
        where: {
          run_id: runId,
          OR: ids.map((id) => ({ table_id: id, row_number: { in: readable.filter(({ table }) => table.id === id).map((row) => row.row_number) } })),
        },
        select: { table_id: true, row_number: true, row_ref: true, raw: true, data: true, errors: true },
      }),
    ]);
    const layouts = new Map<bigint, TableOfReason>(tables.map((table) => [table.id, table]));
    const rowOf = new Map<string, StagedRowOfReason>(staged.map((row) => [`${row.table_id}:${row.row_number}`, row]));
    const readsBooks = booksReader(viewer!, this.fiscalScope);
    for (const { table, row_number, outcome, code } of readable) {
      const key = `${table.id}:${row_number}`;
      const row = rowOf.get(key);
      const layout = layouts.get(table.id);
      const fields = (this.registry?.get(table.target_key as ImportTargetKey)?.fields ?? []) as readonly FieldSpec[];
      const reason = row && layout ? importRowReason(row, layout, fields, { outcome, code }) : null;
      if (reason) out.set(key, (await readsBooks(table.target_key)) ? reason : withoutBookFigures(reason));
    }
    return out;
  }

  private stored(value: unknown): ImportRunTally | null {
    return value && typeof value === 'object' && Array.isArray((value as ImportRunTally).tables) ? (value as ImportRunTally) : null;
  }

  private async names(runId: number): Promise<{ tables: TableNames[]; files: Map<number, string> }> {
    const [tables, sources] = await Promise.all([
      this.prisma.import_tables.findMany({
        where: { run_id: runId },
        select: {
          id: true,
          source_id: true,
          table_key: true,
          locator: true,
          target_key: true,
          deferred_kind: true,
          unsupported_kind: true,
          decided_by: true,
          is_payroll: true,
          column_map: true,
        },
      }) as Promise<TableNames[]>,
      this.prisma.import_sources.findMany({ where: { run_id: runId }, select: { id: true, file_name: true } }),
    ]);
    return { tables, files: new Map(sources.map((s) => [s.id, s.file_name])) };
  }

  private async parentOf(
    run: Pick<StagingRunRecord, 'parent_run_id' | 'row_count'>,
    tally: ImportRunTally | null,
  ): Promise<ImportRetryLink | null> {
    if (!run.parent_run_id) return null;
    const parent = await this.prisma.import_runs.findFirst({
      where: { id: run.parent_run_id },
      select: { public_id: true, number: true },
    });
    if (!parent) return null;
    const rows = tally?.total.received ?? run.row_count ?? 0;
    return { ...parent, rows, text: `${rowsText(rows)} de la importación #${parent.number}` };
  }

  /** The last undo that took something out was the «Reemplazar» of another import. */
  private async replacedBy(run: { id: number; status?: string }): Promise<Pick<ImportRunCountView, 'replaced_by'>> {
    if (run.status !== 'reverted' && run.status !== 'partially_reverted') return {};
    const reverts = await this.prisma.import_reverts.findMany({
      where: { run_id: run.id, status: { in: ['completed', 'partial'] } },
      select: { scope_detail: true, counts: true },
      orderBy: { id: 'desc' },
    });
    const last = reverts.find((r) => Number((r.counts as { reverted?: unknown } | null)?.reverted ?? 0) > 0);
    const by = (last?.scope_detail as { replaced_by?: Partial<ImportReplacedBy> } | null)?.replaced_by;
    return by?.public_id && by.number ? { replaced_by: { public_id: by.public_id, number: by.number } } : {};
  }

  private async retriesOf(runId: number): Promise<ImportRetryLink[]> {
    const children = await this.prisma.import_runs.findMany({
      where: { parent_run_id: runId, status: { notIn: DROPPED_RETRY_STATUSES } },
      select: { public_id: true, number: true, row_count: true, tally: true },
      orderBy: { id: 'asc' },
    });
    return children.map(({ public_id, number, row_count, tally }) => {
      const rows = this.stored(tally)?.total.received ?? row_count ?? 0;
      return { public_id, number, rows, text: `${rowsText(rows)} en la importación #${number}` };
    });
  }
}
