import { Injectable, Optional } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  IMPORT_DEFERRED_LABELS,
  IMPORT_TARGET_LABELS,
  IMPORT_UNSUPPORTED_LABELS,
} from '../classify/cascade/target-labels';
import type { FieldSpec, ImportReplacedBy, ImportRetryLink, ImportRowOutcome, ImportRunCountView, ImportTargetKey } from '../contracts/imports-contract';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { importCanReadTarget } from '../reports/import-report-permissions';
import type { StagingRunRecord } from '../staging/staging.types';
import type { QueryImportOutcomesDto } from './dto/query-import-outcomes.dto';
import { IMPORT_TALLY_NEEDS_ANALYSIS, importNotLoadedText, importOutcomeReasonText, importStockReasonText } from './import-row-outcomes.labels';
import type { ImportRunTally } from './import-row-outcomes.types';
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
}

/**
 * A retry that left nothing in the store (`failed` = not one page applied):
 * its rows are still the parent's to retry, as `retryErrors` allows.
 */
const DROPPED_RETRY_STATUSES = ['cancelled', 'expired', 'failed', 'reverted'];

const stockReasonsView = (reasons: Record<string, number> | undefined) =>
  Object.entries(reasons ?? {}).map(([code, count]) => ({ code, count, text: importStockReasonText(code) }));

const rowsText = (rows: number): string => `${rows} ${rows === 1 ? 'reintentada' : 'reintentadas'}`;

interface TableNames {
  id: bigint;
  source_id: number;
  table_key: string;
  locator: string | null;
  target_key: string | null;
  deferred_kind: string | null;
  unsupported_kind: string | null;
}

function tableLabel(table: TableNames | undefined): string {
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
          const { updated_stock_reasons, ...rest } = table;
          return {
            ...rest,
            file_name: names.files.get(table.source_id) ?? '',
            locator: named?.locator ?? '',
            label: tableLabel(named),
            stock_reasons: stockReasonsView(table.stock_reasons),
            ...(updated_stock_reasons ? { updated_stock_reasons: stockReasonsView(updated_stock_reasons) } : {}),
            ...(table.received === null ? { notice: IMPORT_TALLY_NEEDS_ANALYSIS } : {}),
          };
        }),
      },
      retry_of,
      retries,
      ...replaced,
    };
  }

  async page(
    run: Pick<StagingRunRecord, 'id'>,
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
    const reasons = await this.reasonsOf(
      run.id,
      rows.flatMap((row) => {
        const table = byKey.get(keyOf(row));
        return table && row.outcome === 'error' ? [{ table, row_number: row.row_number, code: row.failure_code }] : [];
      }),
    );
    return {
      data: rows.map((row) => {
        const table = byKey.get(keyOf(row));
        const outcome = row.outcome as ImportRowOutcome;
        return {
          table_id: table?.id.toString() ?? null,
          source_id: row.source_id,
          file_name: files.get(row.source_id) ?? '',
          locator: table?.locator ?? '',
          row_number: row.row_number,
          outcome,
          failure_code: row.failure_code,
          reason:
            outcome === 'error'
              ? reasons.get(`${table?.id}:${row.row_number}`) ?? importNotLoadedText(row.failure_code)
              : importOutcomeReasonText(outcome, row.failure_code),
          matched_by: row.matched_by,
          entity: row.entity,
          entity_id: row.entity_id,
        };
      }),
      total,
      page,
      limit,
    };
  }

  /**
   * Why each of those rows did not load, by `table:row`: its column, what the
   * file says there and what to do (QUI-1469). Read from the staging, never
   * stored, and only for whoever may read the module of the table, as in the
   * download. Empty once the staging is purged (D15): the code is left.
   */
  private async reasonsOf(
    runId: number,
    rows: readonly { table: TableNames; row_number: number; code: string | null }[],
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
    for (const { table, row_number, code } of readable) {
      const key = `${table.id}:${row_number}`;
      const row = rowOf.get(key);
      const layout = layouts.get(table.id);
      const fields = (this.registry?.get(table.target_key as ImportTargetKey)?.fields ?? []) as readonly FieldSpec[];
      const reason = row && layout ? importRowReason(row, layout, fields, code) : null;
      if (reason) out.set(key, reason);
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
