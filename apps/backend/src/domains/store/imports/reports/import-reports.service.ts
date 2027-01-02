import { Injectable, Optional } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { buildReportFilename } from '@common/reports/report-response.util';
import { resolveStoreTimezone } from '@common/utils/store-timezone.util';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { booksReader } from '../accounting/shared-books';
import { withoutBookFigures } from '../adapters/import-subledgers-answer';
import { IMPORT_TARGET_LABELS } from '../classify/cascade/target-labels';
import type { FieldSpec, ImportRowOutcome, ImportTargetKey } from '../contracts/imports-contract';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import type { StagingRunRecord } from '../staging/staging.types';
import { IMPORT_STOCK_NOT_LOADED } from '../apply/import-apply.types';
import { LOADED_NOTICES, LOADED_OUTCOMES, NOTICED_OUTCOMES, handwrittenReached, isLoadedNotice, REFERENCE_ENTITIES } from '../outcomes/import-loaded-notices';
import { IMPORT_EXCLUSION_CODES, type ImportExclusionCode } from '../outcomes/import-row-outcomes.types';
import { importRowFixText, importRowIssueText, importStockReasonText } from '../outcomes/import-row-outcomes.labels';
import {
  importRowErrorCode,
  importRowLocation,
  rowNumberOfRef,
  textCell,
  toImportReportCell,
  type ImportReportCell,
} from './import-report-cells';
import { hiddenPayrollTables, type ImportArchiveTable } from '../archive/import-archive-payroll';
import { importCanReadTarget } from './import-report-permissions';
import { buildImportReportWorkbook, type ImportReportSheet } from './import-report-workbook';

/** Rows read per query: a run has up to 50.000 rows (D6), never one big read. */
export const IMPORT_REPORT_PAGE_SIZE = 2_000;

/** Reasons a module leaves a row out that go in the errors file; a total or a line in zero has nothing to load. */
const LEFT_OUT_CODES: readonly ImportExclusionCode[] = IMPORT_EXCLUSION_CODES.filter((code) => code !== 'total_row' && code !== 'zero_balance');

/** A built download, ready for `sendXlsxReport`. */
export interface ImportReportFile {
  buffer: Buffer;
  filename: string;
  /** Target keys of the tables left out because the viewer cannot read their module (§11.1). */
  omitted_targets: string[];
}

interface ReportTable {
  id: bigint;
  source_id: number;
  table_key: string;
  locator: string | null;
  target_key: string | null;
  status: string;
  apply_cursor: unknown;
}

interface ReportScope {
  allowed: ReportTable[];
  omittedTargets: string[];
  fileNames: Map<number, string>;
}

const ACTION_LABELS: Readonly<Record<string, string>> = {
  created: 'Creado',
  updated: 'Actualizado',
  stock_set: 'Stock fijado',
  posted: 'Contabilizado',
  provisioned: 'Acceso creado',
  price_set: 'Precio fijado',
  linked: 'Vinculado',
};

/**
 * State of an imported row from the `revert_status` of its items: every item
 * reverted → «Deshecho», some → «Deshecho en parte», none → «Vigente».
 */
function revertLabel(statuses: readonly string[]): string {
  const reverted = statuses.filter((s) => s === 'reverted').length;
  if (reverted === 0) return 'Vigente';
  return reverted === statuses.length ? 'Deshecho' : 'Deshecho en parte';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Draft runs whose staging is gone or about to be swept (§13.2): no «filas con error» anymore. */
const CLOSED_DRAFT_STATUSES: readonly string[] = ['cancelled', 'expired'];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function targetLabel(targetKey: string | null): string {
  if (!targetKey) return 'Sin módulo';
  return IMPORT_TARGET_LABELS[targetKey as ImportTargetKey] ?? targetKey;
}

/**
 * The applied rows of one `import_run_items` row: `{row_ref, data}[]` after a
 * merge, one `{row_ref, data}`, or the data itself (§4, `normalized_row`).
 */
export function importItemRows(
  itemRowRef: string | null,
  normalized: unknown,
): { row_ref: string | null; data: Record<string, unknown> }[] {
  const one = (entry: unknown): { row_ref: string | null; data: Record<string, unknown> } | null => {
    if (!isRecord(entry)) return null;
    const ref = typeof entry.row_ref === 'string' ? entry.row_ref : itemRowRef;
    if (isRecord(entry.data)) return { row_ref: ref, data: entry.data };
    const data: Record<string, unknown> = { ...entry };
    delete data.row_ref;
    return { row_ref: ref, data };
  };
  const list = Array.isArray(normalized) ? normalized : [normalized];
  return list.map(one).filter((row): row is { row_ref: string | null; data: Record<string, unknown> } => row !== null);
}

/**
 * Downloads of a run (§11.1, §11.2, §13.5; u2-08):
 *
 * - «Lo importado» (`export/imported`): one sheet per table with the rows
 *   that were applied, read from `import_run_items.normalized_row`, with an
 *   «Estado» column from `revert_status` (Vigente / Deshecho / Deshecho en
 *   parte). Only while
 *   `now < undo_until`: at `undo_until` D15 clears those rows, so it answers
 *   409 `IMPORT_UNDO_WINDOW_CLOSED`.
 * - «Filas con error» (`export/errors`): one line per row error of the
 *   staging, per product saved without its stock and per row loaded with a
 *   notice to check (`LOADED_NOTICES`), with the readable place
 *   (file · locator · row), the row_ref,
 *   the column, the value, its `IMPORT_*` code and the message. Available
 *   for 7 days (`undo_until`; before the load the staging lives with the
 *   draft).
 *
 * Who: the run viewer (author with `:use` or `store:imports:read`; anyone
 * else of the store gets 403, another store or a missing run 404) AND the
 * read permission of each
 * table's module: tables the viewer cannot read are left out and named in
 * an «Aviso» sheet; when nothing is left, 403.
 *
 * Every cell goes through the neutralizer (text with `'`, numbers as numbers).
 */
@Injectable()
export class ImportReportsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly access: ImportRunAccessService,
    private readonly registry: ImportTargetRegistry,
    /** Whether the books are of the organization (absent in unit specs: the reader needs its permission). */
    @Optional() private readonly fiscalScope?: FiscalScopeService,
  ) {}

  /** Declared fields of a target by key (`type` and Spanish `label`); empty for an unknown or missing target. */
  private fieldSpecs(targetKey: string | null): ReadonlyMap<string, FieldSpec> {
    if (!targetKey) return new Map();
    const fields = (this.registry.get(targetKey as ImportTargetKey)?.fields ?? []) as readonly FieldSpec[];
    return new Map(fields.map((f) => [f.key, f]));
  }

  async imported(publicId: string, now = new Date()): Promise<ImportReportFile> {
    const run = await this.viewable(publicId);
    if (!run.undo_until) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Esta importación todavía no cargó datos.',
      );
    }
    this.assertWindow(run, now);
    const scope = await this.scope(run);

    const byTable = new Map<string, { columns: string[]; seen: Set<string>; rows: Map<string, { ref: string | null; actions: string[]; reverts: string[]; data: Record<string, unknown> }> }>();
    for (const table of scope.allowed) byTable.set(String(table.id), { columns: [], seen: new Set(), rows: new Map() });

    if (scope.allowed.length > 0) {
      let lastId: bigint | null = null;
      for (;;) {
        const page = (await this.prisma.import_run_items.findMany({
          where: {
            run_id: run.id,
            store_id: run.store_id,
            table_id: { in: scope.allowed.map((t) => t.id) },
            ...(lastId !== null ? { id: { gt: lastId } } : {}),
          },
          select: { id: true, table_id: true, row_ref: true, action: true, normalized_row: true, revert_status: true },
          orderBy: { id: 'asc' },
          take: IMPORT_REPORT_PAGE_SIZE,
        })) as { id: bigint; table_id: bigint; row_ref: string | null; action: string; normalized_row: unknown; revert_status: string }[];
        for (const item of page) {
          const bucket = byTable.get(String(item.table_id));
          if (!bucket || item.normalized_row === null || item.normalized_row === undefined) continue;
          for (const entry of importItemRows(item.row_ref, item.normalized_row)) {
            const key = entry.row_ref ?? `item:${String(item.id)}`;
            let row = bucket.rows.get(key);
            if (!row) {
              row = { ref: entry.row_ref, actions: [], reverts: [], data: {} };
              bucket.rows.set(key, row);
            }
            if (!row.actions.includes(item.action)) row.actions.push(item.action);
            row.reverts.push(item.revert_status);
            // Items of one row carry the same normalized row: the first value of a column is kept.
            for (const [column, value] of Object.entries(entry.data)) {
              // What the importer writes for itself («__measure») is of nobody else.
              if (column.startsWith('__')) continue;
              if (!(column in row.data)) row.data[column] = value;
              if (!bucket.seen.has(column)) {
                bucket.seen.add(column);
                bucket.columns.push(column);
              }
            }
          }
        }
        if (page.length < IMPORT_REPORT_PAGE_SIZE) break;
        lastId = page[page.length - 1].id;
      }
    }

    const sheets: ImportReportSheet[] = [];
    for (const table of scope.allowed) {
      const bucket = byTable.get(String(table.id))!;
      if (bucket.rows.size === 0) continue;
      const fileName = scope.fileNames.get(table.source_id);
      const specs = this.fieldSpecs(table.target_key);
      // Cells are built lazily, row by row, while the workbook streams them out.
      const rows = function* (): Iterable<ImportReportCell[]> {
        for (const row of bucket.rows.values()) {
          yield [
            textCell(importRowLocation(fileName, table.locator, rowNumberOfRef(row.ref))),
            textCell(row.ref),
            textCell(row.actions.map((a) => ACTION_LABELS[a] ?? a).join(', ')),
            textCell(revertLabel(row.reverts)),
            ...bucket.columns.map((column) => toImportReportCell(row.data[column], specs.get(column)?.type)),
          ];
        }
      };
      sheets.push({
        name: targetLabel(table.target_key),
        // The owner reads the field's Spanish label; a column the registry does not declare keeps its key.
        headers: ['Ubicación', 'Referencia de fila', 'Acción', 'Estado', ...bucket.columns.map((column) => specs.get(column)?.label || column)],
        widths: [36, 24, 16, 18],
        rows: rows(),
      });
    }
    if (sheets.length === 0) sheets.push({ name: 'Lo importado', headers: ['Ubicación', 'Referencia de fila', 'Acción', 'Estado'], rows: [] });
    this.appendNotice(sheets, scope.omittedTargets);

    return this.file(run, sheets, `importacion-${run.number}-lo-importado`, scope.omittedTargets);
  }

  async errors(publicId: string, now = new Date()): Promise<ImportReportFile> {
    const run = await this.viewable(publicId);
    this.assertWindow(run, now);
    this.assertDraftAlive(run, now);
    const scope = await this.scope(run);
    const tableById = new Map(scope.allowed.map((t) => [String(t.id), t]));
    const specsByTable = new Map(scope.allowed.map((t) => [String(t.id), this.fieldSpecs(t.target_key)]));

    const readsBooks = booksReader(this.access.context(), this.fiscalScope);
    const rows: ImportReportCell[][] = [];
    if (scope.allowed.length > 0) {
      let lastId: bigint | null = null;
      for (;;) {
        const page = (await this.prisma.import_staging_rows.findMany({
          where: {
            run_id: run.id,
            store_id: run.store_id,
            table_id: { in: scope.allowed.map((t) => t.id) },
            // Also the products saved without their stock (§18.1): created, with a notice.
            OR: [
              { status: { in: ['error', 'excluded'] } },
              { errors: { array_contains: [{ code: IMPORT_STOCK_NOT_LOADED }] } },
              // And, once loaded, the ones that kept something to check.
              ...(run.undo_until ? LOADED_NOTICES.map((notice) => ({ errors: { array_contains: [{ ...notice }] } })) : []),
              // Rows the module left out, each with its reason (D21).
              { action: 'skip', OR: LEFT_OUT_CODES.map((code) => ({ errors: { array_contains: [{ code }] } })) },
            ],
            ...(lastId !== null ? { id: { gt: lastId } } : {}),
          },
          select: { id: true, table_id: true, row_ref: true, row_number: true, data: true, errors: true, excluded: true, action: true, status: true, matched_by: true, existing_choice: true },
          orderBy: { id: 'asc' },
          take: IMPORT_REPORT_PAGE_SIZE,
        })) as { id: bigint; table_id: bigint; row_ref: string; row_number: number; data: unknown; errors: unknown; excluded: boolean; action: string | null; status: string; matched_by: string | null; existing_choice: string | null }[];
        const noticed = run.undo_until
          ? page.filter((row) => Array.isArray(row.errors) && row.errors.some((issue) => isRecord(issue) && isLoadedNotice(issue)))
          : [];
        const loaded = await this.loadedRows(run, noticed, tableById);
        for (const staged of page) {
          const table = tableById.get(String(staged.table_id));
          if (!table || !Array.isArray(staged.errors)) continue;
          const data = isRecord(staged.data) ? staged.data : {};
          const location = importRowLocation(scope.fileNames.get(table.source_id), table.locator, staged.row_number);
          for (const issue of staged.errors) {
            if (!isRecord(issue)) continue;
            const withoutStock = issue.code === IMPORT_STOCK_NOT_LOADED;
            const notice = isLoadedNotice(issue) ? loaded.get(staged.id) : undefined;
            const leftOut = staged.action === 'skip' && LEFT_OUT_CODES.includes(issue.code as ImportExclusionCode);
            if (issue.severity === 'warning' && !withoutStock && !notice && !leftOut) continue;
            const field = typeof issue.field === 'string' ? issue.field : null;
            const spec = field ? specsByTable.get(String(staged.table_id))?.get(field) : undefined;
            // «Detalle» explains the module's own code in words; a code without a text leaves it to «Mensaje».
            const detail = withoutStock
              ? importStockReasonText(typeof issue.reason === 'string' ? issue.reason : '')
              : importRowIssueText(issue.code);
            rows.push([
              textCell(targetLabel(table.target_key)),
              textCell(location),
              textCell(staged.row_ref),
              textCell(field ? spec?.label ?? field : null),
              field ? toImportReportCell(data[field], spec?.type) : { kind: 'empty' },
              textCell(importRowErrorCode(issue.code)),
              textCell(detail),
              textCell(typeof issue.message === 'string' ? ((await readsBooks(table.target_key)) ? issue.message : withoutBookFigures(issue.message)) : null),
              // What to do, as the result on screen says it (u5-54).
              textCell(typeof issue.suggestion === 'string' ? issue.suggestion : staged.status === 'error' || leftOut ? importRowFixText(String(issue.code ?? ''), !!field) || null : null),
              textCell(
                withoutStock
                  ? staged.action === 'update' ? 'Ya existía: sin su inventario' : 'Creado sin inventario'
                  : notice ? (notice === 'changed' ? 'Cargada con aviso' : 'Sin cambios, con aviso') : staged.excluded || leftOut ? 'Excluida' : 'Con error',
              ),
            ]);
          }
        }
        if (page.length < IMPORT_REPORT_PAGE_SIZE) break;
        lastId = page[page.length - 1].id;
      }
    }

    const sheets: ImportReportSheet[] = [
      {
        name: 'Filas con error',
        headers: ['Módulo', 'Ubicación', 'Referencia de fila', 'Columna', 'Valor', 'Código para soporte', 'Detalle', 'Mensaje', 'Sugerencia', 'Estado'],
        widths: [20, 36, 24, 18, 20, 28, 26, 48, 36, 22],
        rows,
      },
    ];
    this.appendNotice(sheets, scope.omittedTargets);
    return this.file(run, sheets, `importacion-${run.number}-errores`, scope.omittedTargets);
  }

  /**
   * Of `rows`, the ones this load wrote (`changed`) or reached and left as they
   * were (`same`): the ones the result counts (`loadedNotices`). What it did
   * not reach still carries the notice of «Revisar» and is not one of them. A
   * row written by hand has no result of its own (it is not of the file): its
   * item says it, or that the load went past it. The category or the brand a
   * row brought is not its record: a row that failed is not one of them for it.
   */
  private async loadedRows(
    run: StagingRunRecord,
    rows: readonly (Parameters<typeof handwrittenReached>[0] & { table_id: bigint; row_ref: string; row_number: number })[],
    tables: ReadonlyMap<string, ReportTable>,
  ): Promise<Map<bigint, 'changed' | 'same'>> {
    if (rows.length === 0) return new Map();
    const [outcomes, items] = (await Promise.all([
      this.prisma.import_row_outcomes.findMany({
        where: {
          run_id: run.id,
          store_id: run.store_id,
          row_number: { in: [...new Set(rows.map((row) => row.row_number))] },
        },
        select: { source_id: true, table_key: true, row_number: true, outcome: true },
      }),
      this.prisma.import_run_items.findMany({
        where: { run_id: run.id, store_id: run.store_id, row_ref: { in: rows.map((row) => row.row_ref) }, entity: { notIn: [...REFERENCE_ENTITIES] } },
        select: { table_id: true, row_ref: true },
      }),
    ])) as [{ source_id: number; table_key: string; row_number: number; outcome: ImportRowOutcome }[], { table_id: bigint; row_ref: string | null }[]];
    const byResult = new Map(outcomes.map((o) => [`${o.source_id}:${o.table_key}:${o.row_number}`, o.outcome]));
    const byItem = new Set(items.map((item) => `${item.table_id}:${item.row_ref}`));
    return new Map(
      rows.flatMap((row): [bigint, 'changed' | 'same'][] => {
        const table = tables.get(String(row.table_id));
        const outcome = table && byResult.get(`${table.source_id}:${table.table_key}:${row.row_number}`);
        // One written by hand may take the number of a row of the file that was discarded.
        if (outcome && outcome !== 'discarded') {
          return NOTICED_OUTCOMES.includes(outcome) ? [[row.id, LOADED_OUTCOMES.includes(outcome) ? 'changed' : 'same']] : [];
        }
        if (byItem.has(`${row.table_id}:${row.row_ref}`)) return [[row.id, 'changed']];
        return table && handwrittenReached(row, table) ? [[row.id, 'same']] : [];
      }),
    );
  }

  /**
   * The run for a download (§11.1): `ImportRunAccessService.visible` (author
   * with `:use` or `store:imports:read`). A run of THIS store that the caller
   * may not see answers 403, as the plan asks for the downloads; another
   * store, another organization or a missing run keep the uniform 404.
   */
  private async viewable(publicId: string): Promise<StagingRunRecord> {
    try {
      return await this.access.visible(publicId);
    } catch (error) {
      if (!(error instanceof VendixHttpException) || error.errorCode !== ErrorCodes.IMPORT_RUN_NOT_FOUND.code) throw error;
      if (typeof publicId !== 'string' || !UUID_RE.test(publicId)) throw error;
      const ctx = this.access.context();
      const ofThisStore = await this.prisma.import_runs.findFirst({
        where: { public_id: publicId.toLowerCase(), store_id: ctx.store_id, organization_id: ctx.organization_id },
        select: { id: true },
      });
      if (!ofThisStore) throw error;
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001, 'No tienes permiso para descargar esta importación.');
    }
  }

  /**
   * Before the load the error rows live with the draft: a cancelled or
   * expired draft, or one past `expires_at` that the sweep has not reached
   * yet, has none to give (409).
   */
  private assertDraftAlive(run: StagingRunRecord, now: Date): void {
    if (run.undo_until) return;
    const expired = !!run.expires_at && now.getTime() >= run.expires_at.getTime();
    if (expired || CLOSED_DRAFT_STATUSES.includes(run.status)) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Esta importación venció o se descartó; sus filas con error ya no están disponibles.',
      );
    }
  }

  /** D15: past `undo_until` the rows are gone; the download says so (409). */
  private assertWindow(run: StagingRunRecord, now: Date): void {
    if (run.undo_until && now.getTime() >= run.undo_until.getTime()) {
      throw new VendixHttpException(ErrorCodes.IMPORT_UNDO_WINDOW_CLOSED, 'Las descargas de esta importación ya no están disponibles.');
    }
  }

  private async scope(run: StagingRunRecord): Promise<ReportScope> {
    const ctx = this.access.context();
    const granted = ctx.permissions ?? [];
    const tables = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, store_id: run.store_id },
      select: {
        id: true, source_id: true, table_key: true, locator: true, target_key: true, status: true, apply_cursor: true,
        deferred_kind: true, unsupported_kind: true, is_payroll: true, column_map: true, decided_by: true,
      },
      orderBy: [{ apply_order: 'asc' }, { id: 'asc' }],
    })) as (ReportTable & ImportArchiveTable)[];
    // Employees moved to another module keep asking for the permission of Nómina, as on screen.
    const payroll = await hiddenPayrollTables(this.prisma, run, tables, ctx);
    const allowed: ReportTable[] = [];
    const omitted = new Set<string>();
    for (const table of tables) {
      if (payroll.has(table.id)) omitted.add('employees');
      else if (importCanReadTarget(table.target_key, granted, !!ctx.is_super_admin)) allowed.push(table);
      else omitted.add(table.target_key as string);
    }
    if (allowed.length === 0 && omitted.size > 0) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001, 'No tienes permiso para descargar estas tablas.', {
        omitted_targets: [...omitted],
      });
    }
    const sources = (await this.prisma.import_sources.findMany({
      where: { run_id: run.id, store_id: run.store_id },
      select: { id: true, file_name: true },
    })) as { id: number; file_name: string }[];
    return {
      allowed,
      omittedTargets: [...omitted],
      fileNames: new Map(sources.map((s) => [s.id, s.file_name])),
    };
  }

  /** «Aviso» sheet naming the tables left out for lack of permission (§11.1). */
  private appendNotice(sheets: ImportReportSheet[], omitted: readonly string[]): void {
    if (omitted.length === 0) return;
    sheets.push({
      name: 'Aviso',
      headers: ['Tablas omitidas por permisos'],
      widths: [60],
      rows: omitted.map((key) => [textCell(`${targetLabel(key)}: no tienes permiso para ver este módulo.`)]),
    });
  }

  private async file(run: StagingRunRecord, sheets: ImportReportSheet[], base: string, omitted: string[]): Promise<ImportReportFile> {
    const [buffer, tz] = await Promise.all([
      buildImportReportWorkbook(sheets),
      resolveStoreTimezone(this.prisma, run.store_id),
    ]);
    return { buffer, filename: buildReportFilename(base, { tz }), omitted_targets: omitted };
  }
}
