import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { isProductTarget } from '../classify/cascade/rule-level';
import { isPastStock, isSupplierDataHeader } from '../classify/cascade/signatures';
import { IMPORT_CASCADE_NOTICES, IMPORT_IGNORE_COLUMN, IMPORT_IGNORE_COLUMN_LABEL, IMPORT_MOVEMENT_LABELS, IMPORT_STOCK_FIELDS } from '../classify/cascade/target-labels';
import { aiTableGroups, aiTablePeers, isAiTable, isUndecided } from '../analysis/ai-table-groups';
import { dropUnfinishedPages, isEmptiedTable, withUnsolvedPages } from '../analysis/import-half-read';
import { isPayrollArchiveKind, keepEmployeesPermission } from '../archive/import-archive-payroll';
import { assertImportMovementOn, assertImportTargetOn } from '../common/import-scope';
import { importScopedTx } from '../common/import-tenant-sql';
import { IMPORT_ALL_OR_NOTHING_TARGETS, IMPORT_ENABLED_SCOPE, IMPORT_LIMITS, importMovementEnabled } from '../contracts/import-decisions';
import {
  IMPORT_LOOKUP_ENTITIES,
  IMPORT_MOVEMENT_CATALOG,
  IMPORT_TARGET_MOVEMENTS,
  importCanLoad,
  importAiBatchDedupId,
  isImportMovementKind,
  isImportTargetKey,
  isImportUnsupportedKind,
  type FieldSpec,
  type ImportDecisionKind,
  type ImportDecisionOption,
  type ImportDecisionView,
  type ImportRelationTarget,
  type ImportTargetKey,
  type MovementKind,
  type ImportRowChoice,
  type ImportSetExistingChoiceRequest,
  type ImportSetExistingChoiceResult,
  type ImportSetExistingChoicesRequest,
  type RelationSpec,
  importTargetEnabled,
} from '../contracts/imports-contract';
import { NEW_LOCATION_COLUMN } from '../adapters/locations/run-locations';
import { nameKey } from '../match/import-existing.core';
import { closeSolvedNotice } from '../split/import-split-notice';
import { IMPORT_MISSED_TURN_CODES } from '../apply/import-chosen-rows';
import { IMPORT_TARGET_LABELS } from '../classify/cascade/target-labels';
import { IMPORT_CHOICE_TARGETS, IMPORT_CHOSEN_MOVEMENT, choicesFor, importDefaultMovement, isChangingChoice, isSharedRow } from '../match/import-existing-choice';
import { IMPORT_MATCHED_OTHER_STORE, importKeepsExisting, importMatchedByFilter } from '../match/import-existing.types';
import { DOCUMENT_HEADER_LABELS } from '../extract/document/pdf-text-table.extractor';
import { documentTablePage, isDocumentTable, manualPageLocator } from '../extract/document/document-extraction.validator';
import { separatorUsesOf } from '../normalize/semantic-types';
import { isUnitTitle } from '../normalize/unit-columns';
import { parseDateCell, parseNumberCell } from '../normalize/value-parsers';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { ImportRunAccessService, stagingEditLease } from './import-run-access.service';
import { ImportRunViewService, failedPagesOf, type StagingRowView, type StagingSourceRecord } from './import-run-view.service';
import { ASK_WHO_READS_BOOKS, isSubledgersYes } from '../adapters/import-subledgers-answer';
import { IMPORT_SUBLEDGERS_KIND, ImportStagingDecisionsService, OPENING_EXPENSES_KIND, decisionColumn, isDecisionAnswer, type StagingDecisionRecord } from './import-staging-decisions.service';
import { ImportStagingValidationService, type StagingEditBatch } from './import-staging-validation.service';
import { ImportStagingRepository } from './import-staging.repository';
import { ImportStagingWriterService, stagingRowRef } from './import-staging-writer.service';
import {
  addDecimals,
  answerFormat,
  autoMapColumns,
  columnEntry,
  columnRef,
  compileLayout,
  entryRef,
  fieldReadings,
  figureRefs,
  fileCells,
  isStructuralOp,
  layoutRow,
  openDecimals,
  readColumnMap,
  readLayoutOps,
  readRaw,
  splitPartsOf,
  typedFigure,
  validateLayoutOps,
  type CompiledLayout,
  type StagingColumn,
} from './staging-layout';
import {
  BATCHES_CARD,
  ADVANCES_KIND,
  IMPORT_PENDING_ANALYSIS_KEY,
  MEASURE_CARD,
  STAGING_IGNORED_TABLE_STATUSES,
  STOCK_HISTORY_KEY,
  importPendingAnalysis,
  isTargetNotice,
  type StagingColumnMapEntry,
  type StagingLayoutOp,
  type StagingRaw,
  type StagingRowRecord,
  isAdvancesTable,
  type StagingRunRecord,
  type StagingTableRecord,
} from './staging.types';
import { BOOKINGS_TARGET, BOOKING_ADVANCES_TARGET } from './import-booking-advances';

const json = (value: unknown) => value as Prisma.InputJsonValue;
const PAGE = IMPORT_LIMITS.validatePageSize;

/** Cards closed by their own action (§12.1, §14.5), never by `PATCH …/decisions/:id`. */
const ACTION_CLOSED_DECISION_KINDS: readonly string[] = ['row_limit', 'staging_capacity', 'fiscal_not_ready'];

/** Movements a stock column inside a non-inventory table offers (`column_movement`, §5.3.2 b). */
const STOCK_COLUMN_MOVEMENTS: readonly MovementKind[] = ['initial_stock', 'stock_count', 'stock_adjustment'];

/** «Agregar fila»: at most this many per call. */
export const STAGING_ADD_ROWS_MAX = 100;

const invalid = (message: string, details?: Record<string, unknown>) =>
  new VendixHttpException(ErrorCodes.IMPORT_ROW_INVALID, message, details);

/** «12.900» → write «12900» or «12,9»: both are read in one way only. */
function twoReadingsMessage(typed: string): string {
  const [whole, decimals] = (/\d+[.,]\d{3}/.exec(typed)?.[0] ?? '').split(/[.,]/);
  const rest = decimals.replace(/0+$/, '');
  // Three decimals would be read in two ways again.
  const small = rest ? `${whole},${rest.length === 3 ? `${rest}0` : rest}` : whole;
  return `«${typed.trim()}» se puede leer de dos maneras y no se guardó. Escríbelo sin punto de miles: «${whole}${decimals}», o «${small}» si es con decimales.`;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** The columns of a table of history without the ones that would load its quantities as stock (§18.3). */
const withoutStock = (columns: StagingColumn[], history: boolean): StagingColumn[] =>
  history ? columns.map((c) => (c.field && IMPORT_STOCK_FIELDS.has(c.field) ? { ...c, field: null, movement: undefined } : c)) : columns;

/** Questions of the cascade: one card asks them for every page of a document (u4-09). */
const GROUP_DECISION_KINDS: readonly ImportDecisionKind[] = ['target', 'movement', 'column', 'column_movement', 'format'];

/** Tables that change with one answer: they are validated once, all together. */
interface TableBatch {
  ids: bigint[];
  regrouped: Set<bigint>;
}

/** A question that another page of the document asks when its own one stops asking it. */
interface CardHeir {
  card: StagingDecisionRecord;
  from: bigint;
  to: bigint;
}

/** The card of the AI is what it waits for: nobody reviews its rows yet. */
const isWaitingForAi = (run: Pick<StagingRunRecord, 'status' | 'needs_input_reason'>): boolean =>
  run.status === 'needs_input' && !!run.needs_input_reason?.startsWith('ai_');

/** Page of a document row (`<source>:p<n>:…`); `null` for sheet rows. */
export function rowPage(rowRef: string): number | null {
  const m = /^\d+:p(\d+):/.exec(rowRef);
  return m ? Number(m[1]) : null;
}

export interface StagingEditResult {
  revision: number;
}

/**
 * The editable preview of §3.1 etapa 7 and §7.6 (D20: every operation works
 * without AI; none calls it). Every mutation:
 *
 * 1. loads the run as its AUTHOR (others: 403, other stores: 404) in an
 *    editable status (`ready` / `needs_input(decisions | ai_*)`);
 * 2. checks the client's `revision` and bumps it with a compare-and-set
 *    (409 `IMPORT_RUN_REVISION_CONFLICT`);
 * 3. writes the change, revalidates what it touches and settles the run in
 *    «revisión» (`ready` or `needs_input(decisions)`, §13.2).
 */
@Injectable()
export class ImportStagingService {
  private readonly logger = new Logger(ImportStagingService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly repo: ImportStagingRepository,
    private readonly registry: ImportTargetRegistry,
    private readonly access: ImportRunAccessService,
    private readonly view: ImportRunViewService,
    private readonly validation: ImportStagingValidationService,
    private readonly decisions: ImportStagingDecisionsService,
    /** u4-09: the pages of a document that an edit leaves without a module ask for it. */
    @Optional() private readonly writer?: ImportStagingWriterService,
  ) {}

  /**
   * The run as whoever opens it sees it. The warehouses of the store can
   * change after the review, with nobody touching the import: when its author
   * comes back, the cards `location` (§5.3.2) follow the ones there are now.
   * Nothing is written unless they changed, and a failure here leaves the
   * preview as it was, still without «Cargar».
   */
  async open(run: StagingRunRecord): ReturnType<ImportRunViewService['view']> {
    const seen = await this.view.view(run);
    if (!this.access.isAuthor(run) || !this.access.isEditable(run) || stagingEditLease(run)) return seen;
    try {
      if (!(await this.locationsChanged(run, seen))) return seen;
      await this.access.edit(run, run.revision, async (bumped) => {
        await this.validation.refreshLocations(bumped);
        await this.decisions.settle(bumped);
      });
    } catch (error) {
      this.logger.warn(`Import run ${run.public_id}: warehouses not asked again: ${(error as Error)?.message}`);
    }
    return this.view.view(await this.access.reload(run));
  }

  /** Stock without a warehouse that no open card asks about, or an open card that offers other ones. */
  private async locationsChanged(run: StagingRunRecord, seen: Pick<Awaited<ReturnType<ImportRunViewService['view']>>, 'stock_entry'> & { decisions: ImportDecisionView[] }): Promise<boolean> {
    const open = (seen.decisions ?? []).filter((d) => d.kind === 'location' && d.status === 'open');
    // «Crear esta bodega» offers no warehouse: it changes when somebody created one of its names.
    const cards = open.filter((d) => d.column !== NEW_LOCATION_COLUMN);
    const missing = new Set(open.filter((d) => d.column === NEW_LOCATION_COLUMN).flatMap((d) => (d.details?.names as string[] | undefined) ?? []).map(nameKey));
    if (cards.length === 0 && missing.size === 0 && !seen.stock_entry?.without_location) return false;
    const active = await this.prisma.inventory_locations.findMany({
      where: { store_id: run.store_id, is_active: true },
      select: { id: true, name: true, code: true },
    });
    if (missing.size > 0 && active.some((l) => missing.has(nameKey(l.name)) || missing.has(nameKey(l.code)))) return true;
    if (cards.length === 0 && !seen.stock_entry?.without_location) return false;
    if (cards.length === 0) return active.length > 0;
    const ids = new Set(active.map((l) => String(l.id)));
    return cards.some((card) => card.options.length !== ids.size || card.options.some((o) => !ids.has(o.value)));
  }

  /**
   * «Corregir ahora»: the rows that were fine and only missed their turn
   * (another operation had the record, the time ran out, the opening balances
   * changed after the review, or the rest of a sheet that loads whole or not at
   * all failed) are read again, so they are ready to load, with the choice they
   * had and what they change TODAY. The other ones keep their error until the person corrects
   * them. A failure here leaves the retry as it was; asking again repeats it.
   */
  async reviewRetried(publicId: string): Promise<void> {
    try {
      const run = await this.access.authored(publicId);
      if (!this.access.isEditable(run) || stagingEditLease(run)) return;
      const whole = (await this.view.tables(run.id)).filter((t) => IMPORT_ALL_OR_NOTHING_TARGETS.includes(t.target_key ?? '') || this.validation.loadsWhole(t));
      const rows = (await this.prisma.import_staging_rows.findMany({
        where: {
          run_id: run.id,
          status: 'error',
          excluded: false,
          OR: [
            ...IMPORT_MISSED_TURN_CODES.map((code) => ({ errors: { array_contains: [{ code }] } })),
            // Every row of such a sheet has the reason of the sheet: nothing in them has to be corrected.
            { table_id: { in: whole.map((t) => t.id) } },
          ],
        },
        select: { id: true, table_id: true },
        orderBy: { id: 'asc' },
      })) as Pick<StagingRowRecord, 'id' | 'table_id'>[];
      if (rows.length === 0) return;
      await this.access.edit(run, run.revision, async (bumped) => {
        for (const tableId of new Set(rows.map((row) => row.table_id))) {
          await this.validation.revalidateRows(bumped, tableId, rows.filter((row) => row.table_id === tableId).map((row) => row.id));
        }
        await this.decisions.settle(bumped);
      });
    } catch (error) {
      this.logger.warn(`Import run ${publicId}: retried rows not read again: ${(error as Error)?.message}`);
    }
  }

  // ─── Rows ───────────────────────────────────────────────────────────────

  /** Edits cells of one row; the row and its siblings are revalidated. */
  async editRow(
    publicId: string,
    tableId: bigint,
    rowRef: string,
    body: { revision: number; row_version?: number; cells: Record<string, string | null> },
  ): Promise<StagingEditResult & { row: StagingRowView | null }> {
    const { run, table } = await this.start(publicId, tableId, body.revision);
    const row = await this.row(run.id, tableId, rowRef);
    if (body.row_version !== undefined && body.row_version !== row.row_version) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, {
        revision: run.revision,
        row_version: row.row_version,
      });
    }
    const columns = [...(await this.view.columnsOf(run, table)), ...this.view.derivedColumnsOf(table)];
    const refs = new Set(columns.map((c) => c.ref));
    const entries = Object.entries(body.cells ?? {});
    if (entries.length === 0) throw invalid('No hay celdas para editar.');
    // A cell is text (or `null` to drop the edit): never an object stored as "[object Object]".
    if (entries.some(([, value]) => value !== null && typeof value !== 'string' && typeof value !== 'number')) {
      throw invalid('El valor de una celda debe ser texto.');
    }
    const unknown = entries.filter(([ref]) => !refs.has(ref)).map(([ref]) => ref);
    if (unknown.length) throw invalid('Alguna columna no existe en esta tabla.', { columns: unknown });
    const typed = await this.typedCells(run, table, columns, Object.fromEntries(entries));

    return this.access.edit(run, body.revision, async (bumped) => {
      const raw = readRaw(row.raw);
      const edits = { ...(raw.edits ?? {}) };
      for (const [ref, value] of entries) {
        if (value === null) delete edits[ref];
        else edits[ref] = typed[ref];
      }
      const nextRaw: StagingRaw = { ...raw, edits };
      const moved = await this.prisma.import_staging_rows.updateMany({
        where: { id: row.id, run_id: run.id, row_version: row.row_version },
        data: { raw: json(nextRaw), edited: Object.keys(edits).length > 0, row_version: row.row_version + 1 },
      });
      if ((moved?.count ?? 0) === 0) {
        throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, { revision: bumped.revision });
      }
      await this.validation.revalidateRows(bumped, tableId, [row.id]);
      await this.decisions.settle(bumped);
      const [view] = await this.rowViews(bumped, tableId, [rowRef]);
      return { revision: bumped.revision, row: view ?? null };
    });
  }

  /** «Excluir» / «Incluir» one row (it stays in the table, never loads). */
  async setRowExcluded(publicId: string, tableId: bigint, rowRef: string, revision: number, excluded: boolean): Promise<StagingEditResult> {
    const { run } = await this.start(publicId, tableId, revision);
    const row = await this.row(run.id, tableId, rowRef);
    if (!excluded && readRaw(row.raw).layout_dropped) {
      // The table's layout (`drop_rows`, a header row) leaves it out: an
      // include would be undone by the next projection. Change the layout.
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Esta fila la quitó un ajuste de la tabla: cambia ese ajuste para incluirla.',
      );
    }
    return this.access.edit(run, revision, async (bumped) => {
      await this.prisma.import_staging_rows.updateMany({
        where: { id: row.id, run_id: run.id },
        data: {
          excluded,
          status: excluded ? 'excluded' : 'valid',
          row_version: row.row_version + 1,
        },
      });
      await this.validation.revalidateRows(bumped, tableId, [row.id]);
      await this.settle(bumped);
      return { revision: bumped.revision };
    });
  }

  /** «Excluir estas N filas»: every row with an error code (and column). */
  async excludeByError(publicId: string, tableId: bigint, body: { revision: number; error_code: string; column?: string }): Promise<StagingEditResult & { updated: number }> {
    return this.bulk(publicId, tableId, {
      revision: body.revision,
      filter: { error_code: body.error_code, column: body.column },
      exclude: true,
    });
  }

  /**
   * «Poner el mismo valor a las N» / «Excluir estas N filas» (§14.12): the
   * rows of the table with `error_code` (on `column`, when given) get the
   * same cell value and are revalidated, or are excluded. With `message`, only
   * the ones with that very reason: each missing account is solved on its own.
   * A reason without a column says its `field` (`null`: it is about the whole
   * row), so the rows with the same code in another data are not touched.
   */
  async bulk(
    publicId: string,
    tableId: bigint,
    body: {
      revision: number;
      filter: { error_code: string; column?: string; message?: string; field?: string | null };
      set?: { column: string; value: string };
      exclude?: boolean;
    },
  ): Promise<StagingEditResult & { updated: number }> {
    const { run, table } = await this.start(publicId, tableId, body.revision);
    if (!body.filter?.error_code) throw invalid('Falta el motivo de las filas.');
    if (!!body.set === !!body.exclude) throw invalid('Elige poner un valor o excluir las filas.');
    const columns = [...(await this.view.columnsOf(run, table)), ...this.view.derivedColumnsOf(table)];
    const byRef = new Map(columns.map((c) => [c.ref, c]));
    const filterColumn = body.filter.column ? byRef.get(body.filter.column) : undefined;
    if (body.filter.column && !filterColumn) throw invalid('La columna no existe en esta tabla.');
    // Its reasons are of a field: without one, the rows would be the ones of any column with that code.
    if (filterColumn && !filterColumn.field) throw invalid('Esa columna no tiene un dato asignado. Asígnalo antes de cambiar sus filas.');
    if (body.set && !byRef.has(body.set.column)) throw invalid('La columna no existe en esta tabla.');
    const typed = body.set ? await this.typedCells(run, table, columns, { [body.set.column]: body.set.value }) : {};

    // The rows the screen counts for the reason: a notice with the same code
    // in the same data is not one of them (u5-31).
    const reasonField = filterColumn ? (filterColumn.field as string) : body.filter.field;
    const ids =
      reasonField !== undefined
        ? await this.repo.rowsWithReason(this.access.tenantOf(run), run.id, tableId, {
            code: body.filter.error_code,
            field: reasonField,
            message: body.filter.message,
          })
        : null;
    const where = {
      run_id: run.id,
      table_id: tableId,
      excluded: false,
      ...(ids
        ? { id: { in: ids } }
        : {
            errors: {
              array_contains: [
                {
                  code: body.filter.error_code,
                  ...(body.filter.message ? { message: body.filter.message } : {}),
                },
              ],
            },
          }),
    };
    // Validated once at the end, when every row has its value: validating a
    // page before would take out of the filter the rows of the next ones.
    const whole = this.validation.decidesWholeTable(table) || this.validation.comparesWholeTable(table);
    return this.access.edit(run, body.revision, async (bumped) => {
      let updated = 0;
      if (body.exclude) {
        // Known ids go by pages: all of them do not fit in one query.
        for (let from = 0; ids ? from < ids.length : from === 0; from += PAGE) {
          const res = await this.prisma.import_staging_rows.updateMany({
            where: ids ? { ...where, id: { in: ids.slice(from, from + PAGE) } } : where,
            data: { excluded: true, status: 'excluded', row_version: { increment: 1 } },
          });
          updated += res?.count ?? 0;
        }
      } else if (body.set) {
        const set = body.set;
        const batch: StagingEditBatch = {};
        let validated = false;
        let cursor: bigint | null = null;
        let from = 0;
        try {
          for (;;) {
            // Keyset cursor by id: a row whose error survives the value is not
            // read twice, and no query carries the ids already touched.
            const rows = (await this.prisma.import_staging_rows.findMany({
              // Known ids go by pages too: all of them do not fit in one query.
              where: ids ? { ...where, id: { in: ids.slice(from, from + PAGE) } } : { ...where, ...(cursor !== null ? { id: { gt: cursor } } : {}) },
              orderBy: { id: 'asc' },
              take: PAGE,
            })) as StagingRowRecord[];
            if (rows.length === 0) break;
            // One statement for the page's cells and one for its flags (no per-row round trip).
            const value = typed[set.column];
            await this.repo.updateRows(
              this.access.tenantOf(run),
              run.id,
              rows.map((row) => {
                const raw = readRaw(row.raw);
                return { id: row.id, raw: { ...raw, edits: { ...(raw.edits ?? {}), [set.column]: value } } };
              }),
            );
            const touched = rows.map((r) => r.id);
            await this.prisma.import_staging_rows.updateMany({
              where: { run_id: run.id, table_id: tableId, id: { in: touched } },
              data: { edited: true, row_version: { increment: 1 } },
            });
            cursor = touched[touched.length - 1];
            from += PAGE;
            updated += rows.length;
            if (!whole) {
              await this.validation.revalidateRows(bumped, tableId, touched, { documents: false, batch });
              validated = true;
            }
            if (ids ? from >= ids.length : rows.length < PAGE) break;
          }
        } catch (error) {
          // The pages before it are stored: their repeated rows are counted too.
          // The person sees why the page failed, whatever happens here.
          if (validated) {
            await this.validation
              .closeBatch(bumped, tableId, batch)
              .catch((failed: unknown) => this.logger.error(`Import run ${run.public_id}: repeated rows not counted: ${(failed as Error)?.message ?? failed}`));
          }
          throw error;
        }
        await this.validation.closeBatch(bumped, tableId, batch);
      }
      if (updated > 0 && (body.exclude || whole)) await this.validation.revalidateTable(bumped, tableId);
      else if (updated > 0 && isDocumentTable(table)) await this.validation.validateDocuments(bumped, table.source_id);
      await this.settle(bumped);
      return { updated, revision: bumped.revision };
    });
  }

  /**
   * What to do with a repeated row (§18.4.3); in Products, with its whole
   * product. The rows are validated again: what each one changes is worked
   * out, and stored, with the choice.
   */
  async setExistingChoice(
    publicId: string,
    tableId: bigint,
    rowRef: string,
    body: ImportSetExistingChoiceRequest,
  ): Promise<ImportSetExistingChoiceResult & { row: StagingRowView | null }> {
    const { run, table } = await this.start(publicId, tableId, body.revision);
    this.assertChoice(table, body.choice);
    const row = await this.row(run.id, tableId, rowRef);
    if (row.excluded || !row.matched_by) throw invalid('Esta fila no repite nada de tu tienda: no hay qué elegir.', { reason: 'not_repeated' });
    if (!choicesFor(row).includes(body.choice)) throw this.choiceRefusal(row);
    return this.access.edit(run, body.revision, async (bumped) => {
      const ids = await this.validation.choiceGroup(bumped, tableId, [row]);
      const updated = await this.storeChoice(run.id, tableId, body.choice, { id: { in: ids } });
      await this.validation.revalidateRows(bumped, tableId, ids);
      await this.decisions.settle(bumped);
      const [view] = await this.rowViews(bumped, tableId, [rowRef]);
      return { revision: bumped.revision, updated, left: 0, row: view ?? null };
    });
  }

  /** The same for every repeated row of the table, or only the ones of a `match`. */
  async setExistingChoices(publicId: string, tableId: bigint, body: ImportSetExistingChoicesRequest): Promise<ImportSetExistingChoiceResult> {
    const { run, table } = await this.start(publicId, tableId, body.revision);
    this.assertChoice(table, body.choice);
    if (body.match === 'other_store' && !choicesFor({ matched_by: IMPORT_MATCHED_OTHER_STORE }).includes(body.choice)) {
      throw this.choiceRefusal({ matched_by: IMPORT_MATCHED_OTHER_STORE });
    }
    const where: Prisma.import_staging_rowsWhereInput = { matched_by: importMatchedByFilter(body.match) };
    const repeated = await this.prisma.import_staging_rows.count({ where: { ...where, run_id: run.id, table_id: tableId, excluded: false } });
    if (repeated === 0) throw invalid('Ninguna fila de esta tabla repite algo de tu tienda.', { reason: 'not_repeated' });
    return this.access.edit(run, body.revision, async (bumped) => {
      // A supplier of the whole organization does not take it: it stays in `left`.
      const own: Prisma.import_staging_rowsWhereInput =
        table.target_key === 'suppliers' && isChangingChoice(body.choice) ? { AND: [where, { NOT: { errors: { array_contains: [{ match: { shared: true } }] } } }] } : where;
      const updated = await this.storeChoice(run.id, tableId, body.choice, own);
      if (updated > 0) await this.validation.revalidateTable(bumped, tableId);
      await this.decisions.settle(bumped);
      return { revision: bumped.revision, updated, left: repeated - updated };
    });
  }

  /** Stores the choice in the repeated rows of `where` that accept it. */
  private async storeChoice(
    runId: number,
    tableId: bigint,
    choice: ImportRowChoice,
    where: Prisma.import_staging_rowsWhereInput,
  ): Promise<number> {
    const accepts: Prisma.import_staging_rowsWhereInput =
      choice === 'replace'
        ? { existing_id: { not: null } }
        : choice === 'update'
          ? { OR: [{ existing_id: { not: null } }, { matched_by: IMPORT_MATCHED_OTHER_STORE }] }
          : {};
    const done = await this.prisma.import_staging_rows.updateMany({
      where: { AND: [where, accepts], run_id: runId, table_id: tableId, excluded: false, matched_by: { not: null } },
      data: { existing_choice: choice, row_version: { increment: 1 } },
    });
    return done?.count ?? 0;
  }

  /** 422 while the phase does not offer the answer; 403 without the permission to update the module. */
  private assertChoice(table: StagingTableRecord, choice: ImportRowChoice): void {
    const target = table.target_key ?? '';
    if (!IMPORT_CHOICE_TARGETS.includes(target) || !isImportTargetKey(target) || !importKeepsExisting(table.movement)) {
      throw invalid('En esta tabla no se elige qué hacer con los repetidos.', { reason: 'choice_not_offered' });
    }
    if (!IMPORT_ENABLED_SCOPE.existing_choices.includes(choice)) {
      throw invalid('Por ahora los registros que ya existen se dejan como están; cambiarlos llega en una próxima versión.', { reason: 'choice_off', choice });
    }
    if (isChangingChoice(choice) && !importCanLoad(target, IMPORT_CHOSEN_MOVEMENT, this.access.context().permissions ?? [])) {
      throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001, `No tienes permiso para actualizar ${IMPORT_TARGET_LABELS[target] ?? target}.`, {
        target,
        movement: IMPORT_CHOSEN_MOVEMENT,
      });
    }
  }

  private choiceRefusal(row: Pick<StagingRowRecord, 'matched_by'> & Partial<Pick<StagingRowRecord, 'errors'>>): VendixHttpException {
    if (isSharedRow(row.errors)) {
      return invalid('Este proveedor no se puede cambiar desde esta tienda: déjalo como está o crea otro aparte.', { reason: 'shared_record' });
    }
    return row.matched_by === IMPORT_MATCHED_OTHER_STORE
      ? invalid('Es un cliente de otra tienda de tu organización: solo puedes agregarlo a esta tienda, crear otro o dejarlo como está.', { reason: 'other_store' })
      : invalid('Esta fila repite otra del mismo archivo: no hay un registro que cambiar.', { reason: 'same_file' });
  }

  /** «Agregar fila» (any table): `count` empty rows at the end. */
  async addRows(publicId: string, tableId: bigint, body: { revision: number; count?: number }): Promise<StagingEditResult & { row_refs: string[] }> {
    const { run, table } = await this.start(publicId, tableId, body.revision);
    const count = body.count ?? 1;
    if (!Number.isInteger(count) || count < 1 || count > STAGING_ADD_ROWS_MAX) {
      throw invalid(`Puedes agregar entre 1 y ${STAGING_ADD_ROWS_MAX} filas a la vez.`);
    }
    // Each row is the advance of a booking: one of nobody would go away with the next change.
    if (isAdvancesTable(table)) {
      throw invalid('Esta tabla sale de los anticipos de tus reservas: agrega otros saldos en una tabla de «Saldos a favor» escrita a mano.');
    }
    // It loads nothing and nobody can bring it back: the row would be lost there.
    if (isEmptiedTable(table)) {
      throw invalid('Lo que se leyó de esta página quedó por fuera: esta tabla no se carga. Agrega tus filas en una tabla escrita a mano.');
    }
    // The analysis resumes after the last row number: a row added before those of
    // the file would take their place.
    if (!table.is_manual && !table.table_key.startsWith('ai-') && (await this.repo.maxRowNumber(this.access.tenantOf(run), run.id, tableId)) === 0) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Esta tabla todavía no tiene las filas del archivo: vuelve a analizar y después agrega las tuyas.',
      );
    }
    const columns = await this.view.columnsOf(run, table);
    const width = Math.max(1, columns.filter((c) => c.column_index !== null).length + compileLayout(readLayoutOps(table.layout_ops)).merges.length);
    return this.access.edit(run, body.revision, async (bumped) => {
      const tenant = this.access.tenantOf(run);
      const last = Math.max(await this.repo.maxRowNumber(tenant, run.id, tableId), await this.lastReadNumber(run, table));
      const rows = Array.from({ length: count }, (_, i) => {
        const row_number = last + i + 1;
        const row_ref = stagingRowRef(table.source_id, table.table_key, row_number);
        return { row_ref, row_number, group_key: row_ref, raw: { cells: Array<string>(width).fill('') } };
      });
      await this.repo.insertChunk(tenant, run.id, tableId, rows, this.editableStatuses(bumped));
      const inserted = (await this.prisma.import_staging_rows.findMany({
        where: { run_id: run.id, table_id: tableId, row_ref: { in: rows.map((r) => r.row_ref) } },
        select: { id: true },
      })) as { id: bigint }[];
      await this.validation.revalidateRows(bumped, tableId, inserted.map((r) => r.id));
      await this.touchRowCount(run.id, tableId);
      // A page that was left out has rows again: without a module, it asks for it.
      await this.settle(bumped);
      return { revision: bumped.revision, row_refs: rows.map((r) => r.row_ref) };
    });
  }

  /**
   * Last number already taken by a row that is not in the staging: one read
   * from a page that was left out, or one of the import a retry comes from
   * (its staging only has the rows that failed). A row added with that number
   * would be taken for it in the kept copy and in the count.
   */
  private async lastReadNumber(run: StagingRunRecord, table: StagingTableRecord): Promise<number> {
    const lastOf = (value: unknown): number => {
      const last = record(value).last_row;
      return typeof last === 'number' ? last : 0;
    };
    if (!table.is_manual && documentTablePage(table) === null) return 0;
    const own = (await this.prisma.import_tables.findFirst({
      where: { id: table.id, run_id: run.id },
      select: { row_ledger: true },
    })) as { row_ledger: unknown } | null;
    let last = table.is_manual ? 0 : lastOf(own?.row_ledger);
    // A page of a retry read again starts its own count, and its copy still has the rows of the parent.
    if (record(own?.row_ledger).retry !== true && table.is_manual) return last;
    last = lastOf(own?.row_ledger);
    const seen = new Set<number>([run.id]);
    for (let parent = run.parent_run_id ?? null; parent !== null && !seen.has(parent); ) {
      seen.add(parent);
      const where = { run_id: parent, store_id: run.store_id, table_key: table.table_key, is_manual: table.is_manual };
      const tables = (await this.prisma.import_tables.findMany({ where, select: { row_ledger: true } })) as { row_ledger: unknown }[];
      last = Math.max(last, ...tables.map((t) => lastOf(t.row_ledger)));
      const next = (await this.prisma.import_runs.findFirst({
        where: { id: parent, store_id: run.store_id },
        select: { parent_run_id: true },
      })) as { parent_run_id: number | null } | null;
      parent = next?.parent_run_id ?? null;
    }
    return last;
  }

  /** Removes a row of a MANUAL table; any other table excludes instead (409). */
  async deleteRow(publicId: string, tableId: bigint, rowRef: string, revision: number): Promise<StagingEditResult> {
    const { run, table } = await this.start(publicId, tableId, revision);
    if (!table.is_manual || isAdvancesTable(table)) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, 'Solo se quitan filas de una tabla escrita a mano; en las demás, exclúyelas.');
    const row = await this.row(run.id, tableId, rowRef);
    return this.access.edit(run, revision, async (bumped) => {
      await this.prisma.import_staging_rows.deleteMany({ where: { id: row.id, run_id: run.id, table_id: tableId } });
      await this.validation.revalidateTable(bumped, tableId);
      await this.settle(bumped);
      return { revision: bumped.revision };
    });
  }

  // ─── Columns, target, movement, relations ───────────────────────────────

  /** Maps (or unmaps) a column; the table is revalidated. */
  async setColumn(publicId: string, tableId: bigint, column: string, body: { revision: number; field: string | null }): Promise<StagingEditResult> {
    const { run, table } = await this.start(publicId, tableId, body.revision);
    const fields = this.fields(table);
    const field = body.field === IMPORT_IGNORE_COLUMN ? null : body.field;
    if (field !== null && !fields.some((f) => f.key === field)) throw invalid('Ese campo no existe en el módulo de esta tabla.');
    await this.assertStockColumn(run, table, field);
    const columns = await this.view.columnsOf(run, table);
    const target = columns.find((c) => c.ref === column);
    if (!target) throw invalid('La columna no existe en esta tabla.');
    return this.access.edit(run, body.revision, async (bumped) => {
      const card = await this.decisions.find(run.id, tableId, 'column', column);
      // It answers the question the page asked for all of its document.
      const answer = (each: StagingTableRecord, batch?: TableBatch) => this.applyColumn(bumped, each, column, 'column', field ?? IMPORT_IGNORE_COLUMN, batch);
      await this.answerGroup(bumped, table, card?.status === 'open' ? card : null, answer);
      if (card) await this.decisions.choose(run.id, card.id, field ?? IMPORT_IGNORE_COLUMN);
      await this.decisions.settle(bumped);
      return { revision: bumped.revision };
    });
  }

  /**
   * Moves a table to another module («No hay mover fila: se mueve la
   * tabla»), or leaves it out with `target_key: null` («No importar esta
   * hoja»). An ignored table that gets a target goes back to analysis
   * («Importar esta hoja»).
   */
  async moveTable(publicId: string, tableId: bigint, body: { revision: number; target_key: string | null; movement?: string | null }): Promise<StagingEditResult> {
    const { run, table } = await this.start(publicId, tableId, body.revision);
    const plan = await this.planMove(run, table, body.target_key, body.movement ?? null);
    return this.access.edit(run, body.revision, async (bumped) => {
      const asked = plan.target !== null && isUndecided(table) ? await this.questionOf(run.id, table) : null;
      if (asked) {
        // «Cambiar» in any page of the document answers the question of all of them.
        await this.answerGroup(bumped, table, asked, (each, batch) => this.applyMove(bumped, each, plan, undefined, batch, each.id !== tableId));
      } else {
        const heirs = await this.heirsOf(run.id, table);
        await this.applyMove(bumped, table, plan);
        await this.handOver(bumped, heirs);
      }
      await this.settle(bumped);
      return { revision: bumped.revision };
    });
  }

  /** «Qué hacer» of a table (create, update, initial stock…). */
  async setMovement(publicId: string, tableId: bigint, body: { revision: number; movement: string }): Promise<StagingEditResult> {
    const { run, table } = await this.start(publicId, tableId, body.revision);
    const movement = this.assertMovement(table.target_key, body.movement);
    return this.access.edit(run, body.revision, async (bumped) => {
      const card = await this.decisions.find(run.id, tableId, 'movement');
      await this.answerGroup(bumped, table, card?.status === 'open' ? card : null, (each, batch) => this.applyMovement(bumped, each, movement, batch));
      await this.decisions.settle(bumped);
      return { revision: bumped.revision };
    });
  }

  /**
   * Fixes (or removes, `to_target: null`) the relation of a column: the
   * column's values point to `to_field` of `to_target` (another table of
   * the run or the store's records, §7.6). An unmapped column takes the
   * field of the target's declared relation to `to_target`.
   */
  async setRelation(
    publicId: string,
    tableId: bigint,
    body: { revision: number; column: string; to_target: string | null; to_field?: string | null },
  ): Promise<StagingEditResult> {
    const { run, table } = await this.start(publicId, tableId, body.revision);
    const columns = await this.view.columnsOf(run, table);
    const column = columns.find((c) => c.ref === body.column);
    if (!column) throw invalid('La columna no existe en esta tabla.');
    let next: StagingColumn;
    if (body.to_target === null) {
      next = { ...column, relation: undefined };
    } else {
      const target = body.to_target as ImportRelationTarget;
      const known = isImportTargetKey(target) || (IMPORT_LOOKUP_ENTITIES as readonly string[]).includes(target);
      if (!known) throw invalid('Ese módulo no existe.');
      const toField = body.to_field ?? '';
      if (isImportTargetKey(target) && this.registry.has(target)) {
        const targetFields = this.registry.require(target).fields as readonly FieldSpec[];
        if (!targetFields.some((f) => f.key === toField)) throw invalid('Ese campo no existe en el módulo elegido.');
      } else if (!toField) {
        throw invalid('Elige el campo con el que se relaciona.');
      }
      let field = column.field;
      if (!field) {
        const declared = ((this.registry.get(table.target_key as ImportTargetKey)?.relations ?? []) as readonly RelationSpec[]).find(
          (r) => r.target === target,
        );
        if (!declared || columns.some((c) => c.field === declared.field)) {
          throw invalid('Asigna primero la columna a un campo de esta tabla.');
        }
        field = declared.field;
      }
      next = { ...column, field, decided_by: 'user', relation: { to_target: target, to_field: toField } };
    }
    return this.access.edit(run, body.revision, async (bumped) => {
      await this.saveColumns(run.id, tableId, columns.map((c) => (c.ref === column.ref ? next : c)));
      const card = await this.decisions.find(run.id, tableId, 'relation', column.ref);
      if (card) await this.decisions.choose(run.id, card.id, body.to_target === null ? 'none' : 'link');
      if (next.field !== column.field) await this.validation.revalidateTable(bumped, tableId);
      await this.decisions.settle(bumped);
      return { revision: bumped.revision };
    });
  }

  // ─── Layout and document header (§7.6) ──────────────────────────────────

  /**
   * `PATCH …/layout`: the table's ops are replaced by `ops` (structural ones
   * only on raw tables and free text; `split` / `parse` on any). Structural
   * changes rebuild the columns from the header row and map them by name.
   */
  async setLayout(publicId: string, tableId: bigint, body: { revision: number; ops: unknown[] }): Promise<StagingEditResult & { edits_lost: number }> {
    const { run, table } = await this.start(publicId, tableId, body.revision);
    if (!Array.isArray(body.ops)) throw this.layoutInvalid([{ index: 0, reason: 'invalid_op' }]);
    const tenant = this.access.tenantOf(run);
    const structural = await this.view.isStructural(run.id, table);
    const width = await this.repo.maxWidth(tenant, run.id, tableId);
    const refs = new Set<string>();
    for (const op of body.ops as Record<string, unknown>[]) {
      if (op?.op === 'header_row' && typeof op.row_ref === 'string') refs.add(op.row_ref);
      if (op?.op === 'drop_rows' && Array.isArray(op.row_refs)) op.row_refs.forEach((r) => typeof r === 'string' && refs.add(r));
    }
    const existing = refs.size
      ? new Set(
          ((await this.prisma.import_staging_rows.findMany({
            where: { run_id: run.id, table_id: tableId, row_ref: { in: [...refs] } },
            select: { row_ref: true },
          })) as { row_ref: string }[]).map((r) => r.row_ref),
        )
      : new Set<string>();
    const { ops, errors } = validateLayoutOps(body.ops, { structural, width, hasRow: (r) => existing.has(r) });
    if (errors.length) throw this.layoutInvalid(errors);

    const previous = readLayoutOps(table.layout_ops);
    const signature = (list: StagingLayoutOp[]) => JSON.stringify(list.filter(isStructuralOp).map((o) => ({ ...o, suggested_by: undefined })));
    const structuralChanged = signature(previous) !== signature(ops);

    return this.access.edit(run, body.revision, async (bumped) => {
      const heirs = structuralChanged ? await this.heirsOf(run.id, table) : [];
      // Parts of each split: the widest row decides.
      const layout = compileLayout(ops);
      await this.countSplitParts(run.id, tableId, layout);

      let edits_lost = 0;
      if (structuralChanged) {
        await this.forEachRow(run.id, tableId, async (rows) => {
          for (const row of rows.filter((r) => r.edited)) {
            const raw = readRaw(row.raw);
            edits_lost += Object.keys(raw.edits ?? {}).length;
            await this.prisma.import_staging_rows.updateMany({
              where: { id: row.id, run_id: run.id },
              data: { raw: json({ ...raw, edits: {} }), edited: false, row_version: row.row_version + 1 },
            });
          }
        });
      }
      await this.prisma.import_tables.updateMany({
        where: { id: tableId, run_id: run.id },
        data: { layout_ops: ops.length ? json(ops) : Prisma.DbNull },
      });
      const before = structuralChanged ? await this.view.columnsOf(bumped, table) : [];
      const fresh = { ...table, layout_ops: ops, column_map: structuralChanged ? [] : table.column_map };
      let columns = await this.view.columnsOf(bumped, fresh);
      let history = false;
      if (structuralChanged) {
        // The columns are rebuilt: their cards point to old refs. A relation
        // follows its field; a stock movement (§5.3.2 b, high impact) is never
        // carried in silence — its card opens again on the new column.
        const relationOf = new Map(before.filter((c) => c.field && c.relation).map((c) => [c.field as string, c.relation]));
        const stockFields = new Set(before.filter((c) => c.field && c.movement).map((c) => c.field as string));
        history = await this.view.readsAsHistory(bumped, fresh);
        columns = withoutStock(autoMapColumns(columns, this.fields(table), await this.unitCells(bumped, fresh, columns)), history).map((c) =>
          c.field && relationOf.has(c.field) ? { ...c, relation: relationOf.get(c.field) } : c,
        );
        await this.decisions.obsoleteColumns(run.id, tableId);
        for (const column of columns.filter((c) => c.field && stockFields.has(c.field))) {
          await this.decisions.ensure(bumped, {
            kind: 'column_movement',
            table_id: tableId,
            column: column.ref,
            impact: 'high',
            options: [
              ...STOCK_COLUMN_MOVEMENTS.filter((m) => importMovementEnabled(m)).map((m) => ({ value: m, label: IMPORT_MOVEMENT_LABELS[m] })),
              { value: IMPORT_IGNORE_COLUMN, label: IMPORT_IGNORE_COLUMN_LABEL },
            ],
          });
        }
      }
      await this.saveColumns(run.id, tableId, columns);
      if (structuralChanged) {
        const notices = await this.noticesOf(run.id, table, table.target_key, columns, layout);
        await this.prisma.import_tables.updateMany({
          where: { id: tableId, run_id: run.id },
          data: { decided_by: json({ ...record(table.decided_by), [STOCK_HISTORY_KEY]: history, notices }) },
        });
        await this.handOver(bumped, heirs);
      }
      await this.validation.revalidateTable(bumped, tableId);
      await this.settle(bumped);
      return { revision: bumped.revision, edits_lost };
    });
  }

  /**
   * `PATCH …/header`: each document header field takes a detected pair
   * (`header_key`) or a typed value, validated as a cell (§7.6).
   */
  async setHeader(
    publicId: string,
    tableId: bigint,
    body: { revision: number; fields: Record<string, { value?: string; header_key?: string }> },
  ): Promise<StagingEditResult> {
    const { run, table } = await this.start(publicId, tableId, body.revision);
    const stored = record(table.document_header);
    const detected = Array.isArray(table.document_header)
      ? (table.document_header as Record<string, unknown>[])
      : Array.isArray(stored.detected)
        ? (stored.detected as Record<string, unknown>[])
        : Array.isArray(stored.fields)
          ? (stored.fields as Record<string, unknown>[])
          : [];
    const assigned: Record<string, unknown> = { ...record(stored.assigned) };
    const problems: { field: string; code: string }[] = [];
    const entries = Object.entries(body.fields ?? {});
    if (entries.length === 0) throw invalid('No hay datos del documento para guardar.');
    for (const [key, choice] of entries) {
      if (!(key in DOCUMENT_HEADER_LABELS)) {
        problems.push({ field: key, code: 'unknown_field' });
        continue;
      }
      if (choice === null) {
        delete assigned[key];
        continue;
      }
      if (typeof choice?.header_key === 'string') {
        if (!detected.some((d) => d.key === choice.header_key)) problems.push({ field: key, code: 'unknown_header_key' });
        else assigned[key] = { header_key: choice.header_key };
        continue;
      }
      if (typeof choice?.value !== 'string') {
        problems.push({ field: key, code: 'invalid_value' });
        continue;
      }
      const normalized = this.headerValue(key, choice.value);
      if (normalized === null) problems.push({ field: key, code: `invalid_${key === 'date' ? 'date' : key === 'total' ? 'number' : 'value'}` });
      else assigned[key] = { value: normalized };
    }
    if (problems.length) throw invalid('Algún dato del documento no es válido.', { problems });
    return this.access.edit(run, body.revision, async (bumped) => {
      const regrouped = await this.validation.documentTables(run, table);
      const asking = await this.questionsOfDocument(run.id, table);
      await this.prisma.import_tables.updateMany({
        where: { id: tableId, run_id: run.id },
        data: { document_header: json({ detected, assigned }) },
      });
      await this.askInNewDocuments(bumped, asking);
      // A handler that folds the document (header + lines) validates its rows
      // with the header: a date or total assigned here must reach them. Only
      // those handlers (`headerCoveredFields`), and only when the table is a
      // document before or after this edit (entering or leaving document
      // mode changes the rule): for the rest the header is data, not a rule,
      // and a large table is not revalidated for nothing.
      const documentBefore = this.view.headerCovered(table).size > 0;
      const documentAfter = this.view.headerCovered({ ...table, document_header: { detected, assigned } }).size > 0;
      if (documentBefore || documentAfter) {
        await this.validation.revalidateTable(bumped, tableId, undefined, { regrouped });
      } else if (isDocumentTable(table)) {
        // The total of the header is compared with the lines (§7.5).
        await this.validation.validateDocuments(bumped, table.source_id);
      }
      await this.settle(bumped);
      return { revision: bumped.revision };
    });
  }

  // ─── «Escribir a mano» and pages (§7.6, D20) ────────────────────────────

  /**
   * `POST …/tables`: a manual table of `target_key` with the required columns
   * of its FieldSpec and no rows. With `source_id` + `page` it is tied to that
   * page («pág. N · a mano») and the page leaves the AI lane.
   */
  async createManualTable(
    publicId: string,
    body: { revision: number; target_key?: string; movement?: string | null; source_id?: number; page?: number },
  ): Promise<StagingEditResult & { table_id: string }> {
    const run = await this.authoredEditable(publicId, body.revision);
    if (!body.target_key || !isImportTargetKey(body.target_key) || !this.registry.has(body.target_key)) {
      throw invalid('Elige el módulo de la tabla.');
    }
    const target = body.target_key;
    assertImportTargetOn(target);
    const handler = this.registry.require(target);
    const movement = body.movement ? this.assertMovement(target, body.movement) : this.defaultMovement(target);
    const sources = await this.view.sources(run.id);
    const source = body.source_id !== undefined ? sources.find((s) => s.id === body.source_id) : sources[0];
    if (!source) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND);
    if (body.page !== undefined) {
      const max = source.pages_total ?? 1;
      if (!Number.isInteger(body.page) || body.page < 1 || body.page > max) {
        throw new VendixHttpException(ErrorCodes.IMPORT_AI_RANGE_INVALID, undefined, { reason: 'out_of_bounds' });
      }
    }
    const fields = handler.fields as readonly FieldSpec[];
    const chosen = fields.filter((f) => f.required);
    const columns: StagingColumnMapEntry[] = (chosen.length ? chosen : fields.slice(0, 3)).map((f, i) => ({
      column_index: i,
      header: f.label,
      field: f.key,
      decided_by: 'user',
    }));
    return this.access.edit(run, body.revision, async (bumped) => {
      const tables = await this.view.tables(run.id);
      // After the last one, not how many there are: a retry brings only some of its parent's.
      const lastManual = Math.max(
        0,
        ...tables.filter((t) => t.is_manual && t.source_id === source.id).map((t) => Number(/^m(\d+)$/.exec(t.table_key)?.[1] ?? 0)),
      );
      const id = await this.repo.ensureTable(
        this.access.tenantOf(run),
        run.id,
        {
          source_id: source.id,
          table_key: `m${lastManual + 1}`,
          locator: body.page !== undefined ? manualPageLocator(body.page) : 'a mano',
          layout: 'grid',
          is_manual: true,
          target_key: target,
          movement,
          column_map: columns,
        },
        this.editableStatuses(bumped),
      );
      if (id === null) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
      await this.prisma.import_tables.updateMany({
        where: { id, run_id: run.id },
        data: { atomicity: (handler as { atomicity?: string }).atomicity ?? 'page', decided_by: json({ target: { key: target, decided_by: 'user' }, movement: { kind: movement, decided_by: 'user' } }) },
      });
      if (IMPORT_MOVEMENT_CATALOG[movement].vex_handoff && !body.movement) {
        await this.openMovementCard(bumped, id, target, movement);
      }
      let leaveAiWait = false;
      if (body.page !== undefined) {
        const heirs = await this.heirsOfPages(run.id, source.id, new Set([body.page]));
        await this.replaceUnfinishedPage(run, source, body.page);
        leaveAiWait = await this.noAiPagesLeft(run.id);
        await this.handOver(bumped, heirs);
      }
      await this.settle(bumped, { leaveAiWait });
      return { revision: bumped.revision, table_id: id.toString() };
    });
  }

  /**
   * The page now written by hand leaves the AI lane. If the AI had read only a
   * part of it (a long photo or text), those rows leave the preview: they would
   * load next to the ones the person writes. The page stays unsolved behind the
   * table: leaving that table out brings it back (`failedAiPages`).
   */
  private async replaceUnfinishedPage(run: StagingRunRecord, source: StagingSourceRecord, page: number): Promise<void> {
    const mine = { run_id: run.id, store_id: run.store_id };
    const pending = source.pages_pending ?? [];
    const unfinished = pending.includes(page) || failedPagesOf(source.pages_failed_ai).some((p) => p.page === page);
    await importScopedTx(this.prisma, { store_id: run.store_id }, async (tx) => {
      if (unfinished) await dropUnfinishedPages(tx, mine, source, [page]);
      await tx.import_sources.updateMany({
        where: { ...mine, id: source.id },
        data: {
          pages_pending: pending.filter((p) => p !== page),
          ...(pending.includes(page) ? { pages_failed_ai: json(withUnsolvedPages(source.pages_failed_ai, [page])) } : {}),
        },
      });
    });
  }

  /**
   * `exclude_pages`: the rows read from those pages leave their tables (the
   * ones the person added stay), the failed AI batches of the pages become
   * `excluded` and the pages stop counting for `can_confirm` (§7.6, §13.4). A table written by hand for one
   * of them is left out whole, like «No importar esta hoja»: what the person
   * wrote stays and can come back.
   */
  async excludePages(publicId: string, sourceId: number, body: { revision: number; pages: number[] }): Promise<StagingEditResult & { rows_removed: number }> {
    const run = await this.authoredEditable(publicId, body.revision);
    const source = (await this.prisma.import_sources.findFirst({
      where: { id: sourceId, run_id: run.id },
    })) as StagingSourceRecord | null;
    if (!source) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND);
    const pages = [...new Set(body.pages ?? [])];
    const failed = failedPagesOf(source.pages_failed_ai);
    const manualPages = (await this.view.tables(run.id))
      .filter((t) => t.is_manual && t.source_id === sourceId)
      .map((t) => documentTablePage(t) ?? 0);
    const known = Math.max(
      source.pages_total ?? 0,
      ...manualPages,
      ...failed.map((p) => p.page),
      ...(source.pages_pending ?? []),
    );
    if (pages.length === 0 || pages.some((p) => !Number.isInteger(p) || p < 1 || p > known)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_AI_RANGE_INVALID, undefined, { reason: 'out_of_bounds' });
    }
    return this.access.edit(run, body.revision, async (bumped) => {
      const set = new Set(pages);
      const heirs = await this.heirsOfPages(run.id, sourceId, set);
      const tables = (await this.view.tables(run.id)).filter((t) => t.source_id === sourceId);
      let rows_removed = 0;
      for (const table of tables) {
        if (table.is_manual) {
          const page = documentTablePage(table);
          if (page === null || !set.has(page) || STAGING_IGNORED_TABLE_STATUSES.includes(table.status)) continue;
          rows_removed += await this.prisma.import_staging_rows.count({ where: { run_id: run.id, table_id: table.id, edited: true } });
          await this.applyMove(bumped, table, { target: null, movement: null });
          continue;
        }
        const doomed: bigint[] = [];
        await this.forEachRow(run.id, table.id, async (rows) => {
          for (const row of rows) {
            // A row added by hand has no page: nobody read it.
            const page = rowPage(row.row_ref);
            if (page !== null && set.has(page)) doomed.push(row.id);
          }
        });
        try {
          for (let i = 0; i < doomed.length; i += PAGE) {
            const res = await this.prisma.import_staging_rows.deleteMany({
              where: { run_id: run.id, table_id: table.id, id: { in: doomed.slice(i, i + PAGE) } },
            });
            rows_removed += res?.count ?? 0;
          }
        } finally {
          // `row_count` follows the rows even when a delete fails half way.
          if (doomed.length) await this.touchRowCount(run.id, table.id);
        }
        if (doomed.length) await this.validation.revalidateTable(bumped, table.id, undefined, { documents: false });
      }
      const unfinished = pages.filter((p) => source.pages_pending?.includes(p) || failed.some((f) => f.page === p));
      // Half read, it ends like with «Seguir sin IA»: same copy, same count.
      await importScopedTx(this.prisma, { store_id: run.store_id }, (tx) =>
        dropUnfinishedPages(tx, { run_id: run.id, store_id: run.store_id }, source, unfinished),
      );
      await this.handOver(bumped, heirs);
      await this.dropEmptyQuestions(run.id, sourceId);
      if (rows_removed) await this.validation.validateDocuments(bumped, sourceId);
      const batches = Array.isArray(source.ai_batches) ? (source.ai_batches as Record<string, unknown>[]) : [];
      await this.prisma.import_sources.updateMany({
        where: { id: sourceId, run_id: run.id },
        data: {
          pages_failed_ai: json(failed.filter((p) => !set.has(p.page))),
          pages_pending: (source.pages_pending ?? []).filter((p) => !set.has(p)),
          ai_batches: json(this.excludedBatches(run.public_id, source, batches, set)),
        },
      });
      await this.settle(bumped, { leaveAiWait: await this.noAiPagesLeft(run.id) });
      return { revision: bumped.revision, rows_removed };
    });
  }

  /**
   * `ai_batches` without those pages: the failed batches become `excluded`
   * (a batch of two pages with one left out is cut, the other stays failed),
   * and the pages whose last batch is not one of those get their own `excluded` mark, so
   * «Mejorar con IA» never brings back a page the person left out (§7.6).
   */
  private excludedBatches(
    publicId: string,
    source: StagingSourceRecord,
    batches: Record<string, unknown>[],
    set: ReadonlySet<number>,
  ): Record<string, unknown>[] {
    const out = batches.flatMap((b) => {
      const pages = Array.isArray(b.pages) ? (b.pages as number[]) : [];
      const gone = pages.filter((p) => set.has(p));
      if (b.status !== 'failed' || !gone.length) return [b];
      const kept = pages.filter((p) => !set.has(p));
      return [
        { ...b, pages: gone, status: 'excluded' },
        ...(kept.length ? [{ ...b, pages: kept, estimate: 0, tokens_in: 0, tokens_out: 0, calls: 0 }] : []),
      ];
    });
    // The LAST batch of a page says how it ended (a page read after failing
    // has a `saved` one behind its failed batch).
    const last = (p: number) => out.filter((b) => Array.isArray(b.pages) && (b.pages as number[]).includes(p) && b.split !== true).pop();
    const rest = [...set].filter((p) => last(p)?.status !== 'excluded').sort((a, b) => a - b);
    // A text the AI never read cannot be read again: it needs no mark.
    const isText = (source.format_class === 'text' || source.format_class === 'json') && batches.length > 0;
    if (rest.length && (isText || source.format_class === 'pdf' || source.format_class === 'image')) {
      out.push({
        pages: rest,
        mode: isText ? 'free_text' : 'image',
        estimate: 0,
        tokens_in: 0,
        tokens_out: 0,
        calls: 0,
        dedup_id: importAiBatchDedupId(publicId, source.id, rest[0], 0),
        status: 'excluded',
        reason: 'skipped',
      });
    }
    return out;
  }

  /**
   * After «Quitar archivo» (u6-27): the stock sheets of the other files are
   * validated again, because what they load is what the run creates, and so
   * are the documents that said the removed file repeated them (u4-07). The
   * expenses, because that file may have had their opening balances, and their
   * question, which goes away with the last of them (u5-41). The file
   * is already gone: a failure here is not one of the removal, and the load
   * rejects by itself the stock of a product nobody creates.
   */
  async refreshStockSheets(publicId: string, revision: number): Promise<StagingEditResult> {
    const run = await this.access.authored(publicId);
    if (run.revision !== revision || !this.access.isEditable(run)) return { revision };
    const tables = await this.view.tables(run.id);
    const documents = tables.filter((t) => this.validation.makesDocuments(t)).map((t) => t.id);
    if (
      documents.length === 0 &&
      !tables.some((t) => t.target_key === BOOKINGS_TARGET || isAdvancesTable(t) || t.target_key === 'opening_balances' || t.target_key === 'journal_entries' || t.target_key === 'expenses' || ((t.target_key === 'inventory_adjustments' || t.target_key === 'org_inventory_adjustments' || t.target_key === 'inventory_batches') && t.movement === 'initial_stock') ||
        // The removed file may have brought its warehouse (u6-07).
        (t.target_key === 'inventory_adjustments' && importTargetEnabled('locations'))) &&
      (await this.decisions.ofRun(run.id, [OPENING_EXPENSES_KIND])).length === 0
    ) {
      return { revision };
    }
    try {
      return await this.access.edit(run, revision, async (bumped) => {
        await this.validation.revalidateDocuments(bumped, documents);
        await this.validation.revalidateStockSheets(bumped, null);
        await this.decisions.settle(bumped);
        return { revision: bumped.revision };
      });
    } catch (error) {
      this.logger.warn(`Import run ${publicId}: other tables not validated after removing a file: ${(error as Error)?.message}`);
      return { revision: (await this.access.reload(run)).revision };
    }
  }

  // ─── Decisions ──────────────────────────────────────────────────────────

  /**
   * `PATCH …/decisions/:id`: the person's answer. Cards that change the table
   * (target, movement, column, `column_movement`, format, duplicates, reactivation)
   * apply it and revalidate.
   */
  async decide(
    publicId: string,
    decisionId: bigint,
    body: { revision: number; value: string; typed_confirmation?: string },
  ): Promise<StagingEditResult> {
    const run = await this.authoredEditable(publicId, body.revision);
    const card = (await this.decisions.list(run.id)).find((d) => d.id.toString() === decisionId.toString());
    if (!card) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    if (ACTION_CLOSED_DECISION_KINDS.includes(card.kind)) {
      // §12.1, §14.5: these cards close by their action (a reduced file,
      // discard, «Reintentar análisis»), never by an answer. Resolving
      // them here would let 52.000 rows (D6) or an unstaged run reach «Listo».
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Esta tarjeta se resuelve con su acción (subir una versión reducida o reintentar el análisis).',
      );
    }
    // «Sí» leaves something without its entry because of figures of the books: only who may see them says it (PERLA-ASIENTOS 8).
    // First of all: refusing a wrong figure would tell the right one. And the «Sí» of who saw them is not changed for a blind «No».
    if (card.kind === IMPORT_SUBLEDGERS_KIND) {
      const answered = isSubledgersYes(record(card.chosen).value as string | undefined);
      if ((answered || isSubledgersYes(body.value)) && !(await this.view.readsBooksOf(run, card))) {
        throw new VendixHttpException(
          ErrorCodes.AUTH_PERM_001,
          `${answered ? 'Ya se respondió viendo los asientos y no tienes permiso para verlos: no puedes cambiar esa respuesta' : 'No tienes permiso para ver los asientos de esa contabilidad'}. ${ASK_WHO_READS_BOOKS}.`,
        );
      }
    }
    const options = Array.isArray(card.options) ? (card.options as { value: string }[]) : [];
    if (!isDecisionAnswer(card.kind, options, record(card.suggested).details, body.value)) throw invalid('Esa opción no está en la tarjeta.');
    if (this.decisions.requiresTypedConfirmation(card.kind, body.value, record(card.suggested).details) && (body.typed_confirmation ?? '').trim().toUpperCase() !== 'CARGAR') {
      throw invalid('Escribe CARGAR para confirmar.');
    }
    const table = card.table_id !== null ? await this.view.table(run.id, card.table_id) : null;
    const column = decisionColumn(card.suggested);
    // Validate before the revision moves.
    let movePlan: MovePlan | null = null;
    if (table && card.kind === 'target') {
      if (isImportTargetKey(body.value)) movePlan = await this.planMove(run, table, body.value, null);
      else if (body.value === 'skip' || body.value === 'none' || body.value === IMPORT_IGNORE_COLUMN) movePlan = await this.planMove(run, table, null, null);
    }
    if (table && card.kind === 'movement') this.assertMovement(table.target_key, body.value);
    if (card.kind === 'column_movement') assertImportMovementOn(body.value);
    if (table && card.kind === 'column' && body.value !== IMPORT_IGNORE_COLUMN && !this.fields(table).some((f) => f.key === body.value)) {
      // Same rule as `setColumn`: only a field of the table's module.
      throw invalid('Ese campo no existe en el módulo de esta tabla.');
    }
    if (table && card.kind === 'column') await this.assertStockColumn(run, table, body.value);
    if (table && card.kind === 'column_movement' && isImportMovementKind(body.value) && (await this.view.isStockHistory(run, table))) {
      throw invalid(await this.view.stockHistoryMessage(run, table));
    }

    return this.access.edit(run, body.revision, async (bumped) => {
      await this.decisions.choose(run.id, card.id, body.value);
      if (table) {
        const plan = movePlan;
        const kind = card.kind;
        if (plan) {
          await this.answerGroup(bumped, table, card, (each, batch) =>
            this.applyMove(bumped, each, plan, each.id === table.id ? card.id : undefined, batch, each.id !== table.id),
          );
        } else if (card.kind === 'movement') {
          await this.answerGroup(bumped, table, card, (each, batch) => this.applyMovement(bumped, each, body.value as MovementKind, batch));
        } else if ((kind === 'column' || kind === 'column_movement') && column !== null) {
          await this.answerGroup(bumped, table, card, (each, batch) => this.applyColumn(bumped, each, column, kind, body.value, batch));
        } else if (card.kind === 'format' && column !== null && /^\d+$/.test(column)) {
          // Same outcome as `PATCH …/layout`: the answer changes how the column is read.
          const details = record(record(card.suggested).details);
          await this.answerGroup(bumped, table, card, (each, batch) => this.applyFormat(bumped, each, Number(column), body.value, details, batch));
        } else if (card.kind === 'format' && column === MEASURE_CARD) {
          // How its products are sold (u5-55): the rows are worked out again.
          await this.validation.revalidateTable(bumped, table.id);
        } else if (card.kind === 'relation' && column !== null && body.value === 'none') {
          // Same outcome as `PATCH …/relation` with `to_target: null`.
          const columns = await this.view.columnsOf(bumped, table);
          await this.saveColumns(
            run.id,
            table.id,
            columns.map((c) => (c.ref === column ? { ...c, relation: undefined, decided_by: 'user' } : c)),
          );
        } else if (
          ['duplicate', 'location', 'segment', 'reactivate_inactive', 'price_change', 'approval'].includes(card.kind) ||
          this.validation.isTargetCard(table, card.kind)
        ) {
          await this.validation.revalidateTable(bumped, table.id);
        }
      } else if (card.kind === IMPORT_SUBLEDGERS_KIND) {
        // D17 is of the whole run: its stock, its portfolio and its entries read it.
        await this.validation.revalidateStockSheets(bumped, null, undefined, { answered: true });
      } else if (card.kind === ADVANCES_KIND) {
        await this.validation.revalidateAdvances(bumped);
      } else if (card.kind === OPENING_EXPENSES_KIND) {
        await this.validation.revalidateOpeningExpenses(bumped, undefined, { answered: true });
      }
      await this.settle(bumped);
      return { revision: bumped.revision };
    });
  }

  // ─── Internals ──────────────────────────────────────────────────────────

  private async authoredEditable(publicId: string, revision: number): Promise<StagingRunRecord> {
    const run = await this.access.authored(publicId);
    if (!this.access.isEditable(run)) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    if (revision !== run.revision) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, { revision: run.revision });
    }
    return run;
  }

  /** Author + editable + current revision + the table of the run. */
  private async start(publicId: string, tableId: bigint, revision: number): Promise<{ run: StagingRunRecord; table: StagingTableRecord }> {
    const run = await this.authoredEditable(publicId, revision);
    const table = await this.view.table(run.id, tableId);
    return { run, table };
  }

  /** Rows and tables are written only while the run stays in the status it was edited in. */
  private editableStatuses(run: StagingRunRecord): string[] {
    return [run.status];
  }

  private async row(runId: number, tableId: bigint, rowRef: string): Promise<StagingRowRecord> {
    const row = (await this.prisma.import_staging_rows.findFirst({
      where: { run_id: runId, table_id: tableId, row_ref: rowRef },
    })) as StagingRowRecord | null;
    if (!row) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND, 'No encontramos esa fila.');
    return row;
  }

  /** The edited rows as the preview serves them (their 200-row page). */
  private async rowViews(run: StagingRunRecord, tableId: bigint, refs: string[]): Promise<StagingRowView[]> {
    const size = IMPORT_LIMITS.stagingPageSize;
    const rows = (await this.prisma.import_staging_rows.findMany({
      where: { run_id: run.id, table_id: tableId, row_ref: { in: refs } },
      select: { row_number: true },
    })) as { row_number: number }[];
    const pages = new Set<number>();
    for (const r of rows) {
      // Position in the table (row numbers can have gaps after a delete).
      const before = await this.prisma.import_staging_rows.count({
        where: { run_id: run.id, table_id: tableId, row_number: { lt: r.row_number } },
      });
      pages.add(Math.floor(before / size) + 1);
    }
    const out: StagingRowView[] = [];
    for (const page of pages) {
      const view = await this.view.rowsPage(run, tableId, { page, page_size: size });
      out.push(...view.rows.filter((v) => refs.includes(v.row_ref)));
    }
    return out;
  }

  /** Parts of each split: the widest row decides (written on the op). */
  private async countSplitParts(runId: number, tableId: bigint, layout: CompiledLayout): Promise<void> {
    for (const split of layout.splits) {
      let parts = 2;
      await this.forEachRow(runId, tableId, async (rows) => {
        for (const row of rows) {
          const said = fileCells(readRaw(row.raw), layout);
          parts = Math.max(parts, splitPartsOf(said[split.col] ?? '', split.separator));
        }
      });
      split.parts = parts;
    }
  }

  /**
   * What the person typed, as it is kept. An answer about the decimals is
   * applied when the cell is read (`layoutRow`), so a later one still counts.
   * Without the person's answer, what the file does with its decimals never
   * decides a «12.900»: if it would make it 12,9 the cell is not saved and the
   * message says how to write it. Neither is a «2,500», with any separator.
   * The rest stays as it always read.
   */
  private async typedCells(
    run: StagingRunRecord,
    table: StagingTableRecord,
    columns: readonly StagingColumn[],
    cells: Record<string, string | null>,
  ): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const [ref, value] of Object.entries(cells)) if (value !== null) out[ref] = String(value).slice(0, 2_000);
    if (isDocumentTable(table)) return out;
    const layout = compileLayout(readLayoutOps(table.layout_ops));
    const figures = figureRefs(columns, fieldReadings(this.fields(table)));
    const doubtful = [...figures].filter((ref) => out[ref] && separatorUsesOf(out[ref]).some((use) => use.endsWith('three')));
    const decimals = openDecimals(new Set(doubtful), layout);
    if (decimals.size > 0) {
      await this.forEachRow(run.id, table.id, async (rows) => {
        for (const row of rows) addDecimals(decimals, row.row_ref, readRaw(row.raw), layout);
      });
    }
    for (const ref of doubtful) {
      // A separator nobody answered (`suggested_by`) is a deduction too.
      const suggested = layout.parses.find((op) => op.decimal && op.suggested_by && columnRef(op.col) === ref)?.decimal;
      const separator = decimals.get(ref)?.separator ?? suggested;
      if (!separator) continue;
      const uses = separatorUsesOf(out[ref]);
      // «2,500» in a file with decimal points: its comma may be the decimal one of who types.
      if (uses.includes(`${separator}three`) || uses.includes(',three')) throw invalid(twoReadingsMessage(out[ref]), { reason: 'two_readings', column: ref });
      out[ref] = typedFigure(out[ref], separator);
    }
    return out;
  }

  private async forEachRow(runId: number, tableId: bigint, fn: (rows: StagingRowRecord[]) => Promise<void>): Promise<void> {
    let cursor: bigint | null = null;
    for (;;) {
      const rows = (await this.prisma.import_staging_rows.findMany({
        where: { run_id: runId, table_id: tableId, ...(cursor !== null ? { id: { gt: cursor } } : {}) },
        orderBy: { id: 'asc' },
        take: PAGE,
      })) as StagingRowRecord[];
      if (rows.length === 0) return;
      await fn(rows);
      cursor = rows[rows.length - 1].id;
      if (rows.length < PAGE) return;
    }
  }

  private fields(table: Pick<StagingTableRecord, 'target_key'>): readonly FieldSpec[] {
    return this.view.fieldsOf(table);
  }

  private async saveColumns(runId: number, tableId: bigint, columns: StagingColumn[]): Promise<void> {
    await this.prisma.import_tables.updateMany({
      where: { id: tableId, run_id: runId },
      data: { column_map: json(columns.map(columnEntry)) },
    });
  }

  private async touchRowCount(runId: number, tableId: bigint): Promise<void> {
    const total = await this.prisma.import_staging_rows.count({ where: { run_id: runId, table_id: tableId } });
    await this.prisma.import_tables.updateMany({ where: { id: tableId, run_id: runId }, data: { row_count: total } });
  }

  /** Movements of the module this phase leaves on (§16.1). */
  private movementsOf(target: ImportTargetKey): readonly MovementKind[] {
    const handler = this.registry.get(target);
    const all = handler?.movements?.length ? handler.movements : (IMPORT_TARGET_MOVEMENTS[target] ?? []);
    return all.filter((m) => importMovementEnabled(m));
  }

  private defaultMovement(target: ImportTargetKey): MovementKind {
    return importDefaultMovement(target, this.movementsOf(target)) ?? 'create';
  }

  private assertMovement(target: string | null, movement: string): MovementKind {
    assertImportMovementOn(movement);
    if (!target || !isImportTargetKey(target) || !isImportMovementKind(movement) || !this.movementsOf(target).includes(movement)) {
      throw invalid('Ese tipo de movimiento no aplica a esta tabla.');
    }
    return movement;
  }

  private async openMovementCard(run: StagingRunRecord, tableId: bigint, target: ImportTargetKey, suggested: MovementKind): Promise<void> {
    await this.decisions.ensure(run, {
      kind: 'movement',
      table_id: tableId,
      impact: 'high',
      options: this.movementsOf(target).map((m) => ({ value: m, label: m })),
      suggested,
      suggested_by: 'rule',
    });
  }

  // ─── One answer for the pages of a document (u4-09) ─────────────────────

  /**
   * Applies the answer of `card` to its table and to the pages the AI read
   * with it (same document, same columns) that were waiting for that same
   * answer. A page the person already answered, left out or edited is not
   * touched: when it still needs the answer, it gets its own card.
   */
  private async answerGroup(
    run: StagingRunRecord,
    table: StagingTableRecord,
    card: StagingDecisionRecord | null,
    apply: (table: StagingTableRecord, batch?: TableBatch) => Promise<void>,
  ): Promise<void> {
    const { follow, ask } = card ? await this.waitingWith(run.id, table, card) : { follow: [], ask: [] };
    if (!follow.length) {
      await apply(table);
    } else {
      const batch: TableBatch = { ids: [], regrouped: new Set() };
      for (const each of [table, ...follow]) await apply(each, batch);
      if (batch.ids.length) {
        await this.validation.revalidateTables(run, batch.ids, undefined, { regrouped: [...batch.regrouped] });
      } else {
        await this.validation.revalidateDocuments(run, [...batch.regrouped]);
        await this.validation.validateDocuments(run, table.source_id);
      }
    }
    if (card && ask.length) await this.copyCard(run, card, ask[0].id);
  }

  /**
   * The other pages of the document of `table` that are as it is in what
   * `card` asks. `ask`: the ones whose rows the person edited or left out.
   */
  private async waitingWith(
    runId: number,
    table: StagingTableRecord,
    card: Pick<StagingDecisionRecord, 'kind' | 'suggested' | 'table_id'>,
  ): Promise<{ follow: StagingTableRecord[]; ask: StagingTableRecord[] }> {
    const kind = card.kind as ImportDecisionKind;
    if (!isAiTable(table) || !GROUP_DECISION_KINDS.includes(kind)) return { follow: [], ask: [] };
    const column = decisionColumn(card.suggested);
    // How its products are sold is shown with the ones of each page: nobody answers for those of another.
    if (column === MEASURE_CARD) return { follow: [], ask: [] };
    const alike = aiTablePeers(await this.view.tables(runId), table).filter(
      (t) => !STAGING_IGNORED_TABLE_STATUSES.includes(t.status) && this.stateOf(t, kind, column) === this.stateOf(table, kind, column),
    );
    if (!alike.length) return { follow: [], ask: [] };
    const answered = new Set(
      (await this.decisions.list(runId))
        .filter((d) => d.kind === kind && decisionColumn(d.suggested) === column && d.table_id !== card.table_id)
        .map((d) => String(d.table_id)),
    );
    const mine = alike.filter((t) => !answered.has(t.id.toString()));
    const edited = await this.editedByHand(runId, mine);
    return { follow: mine.filter((t) => !edited.has(t.id)), ask: mine.filter((t) => edited.has(t.id)) };
  }

  /** What a table has about the question of a card: only the ones that have the same follow its answer. */
  private stateOf(table: StagingTableRecord, kind: ImportDecisionKind, column: string | null): string {
    const by = record(table.decided_by);
    // Nobody said where it goes: whether the cascade looked at it or not (a
    // page read later) makes no difference to who answers.
    if (kind === 'target' && !table.target_key) return '';
    const about: unknown[] = [table.target_key];
    if (kind === 'target' || kind === 'movement') about.push(table.movement, record(by.target).decided_by, record(by.movement).decided_by);
    if (kind === 'column' || kind === 'column_movement') {
      const entry = readColumnMap(table.column_map).find((e) => entryRef(e) === column);
      about.push(entry?.field, entry?.movement, entry?.relation, entry?.decided_by);
    }
    if (kind === 'format') about.push(readLayoutOps(table.layout_ops).filter((op) => 'col' in op && String(op.col) === column));
    return JSON.stringify(about.map((value) => value ?? null));
  }

  /** Tables with cells, rows or a layout the person changed. */
  private async editedByHand(runId: number, tables: readonly StagingTableRecord[]): Promise<Set<bigint>> {
    const byHand = new Set(tables.filter((t) => readLayoutOps(t.layout_ops).some((op) => !op.suggested_by && isStructuralOp(op))).map((t) => t.id));
    const rows = (await this.prisma.import_staging_rows.findMany({
      where: { run_id: runId, table_id: { in: tables.map((t) => t.id) }, OR: [{ edited: true }, { excluded: true }] },
      select: { table_id: true, edited: true, raw: true },
    })) as Pick<StagingRowRecord, 'table_id' | 'edited' | 'raw'>[];
    // A row an adjustment of the table removed was not left out by the person.
    for (const row of rows) if (row.edited || !readRaw(row.raw).layout_dropped) byHand.add(row.table_id);
    return byHand;
  }

  /** «¿A qué módulo va?» of a page of its document, for a table without a module («Más adelante» leaves it without one). */
  private async questionOf(runId: number, table: StagingTableRecord): Promise<StagingDecisionRecord | null> {
    if (!isAiTable(table)) return null;
    const ids = new Set([table, ...aiTablePeers(await this.view.tables(runId), table).filter(isUndecided)].map((t) => t.id.toString()));
    const cards = (await this.decisions.list(runId)).filter((d) => d.kind === 'target' && ids.has(String(d.table_id)));
    return cards.find((d) => d.table_id === table.id) ?? cards[0] ?? null;
  }

  /**
   * Who asks the open questions of a page if it stops asking them: another one
   * of its document waiting for the same. `leaving`: tables that go with it.
   */
  private async heirsOf(runId: number, table: StagingTableRecord, leaving: ReadonlySet<bigint> = new Set()): Promise<CardHeir[]> {
    if (!isAiTable(table)) return [];
    const heirs: CardHeir[] = [];
    const asks = (d: StagingDecisionRecord) => d.status === 'open' || (d.kind === 'target' && isUndecided(table));
    for (const card of (await this.decisions.list(runId, table.id)).filter(asks)) {
      const { follow, ask } = await this.waitingWith(runId, table, card);
      const next = [...follow, ...ask].find((t) => !leaving.has(t.id));
      if (next) heirs.push({ card, from: table.id, to: next.id });
    }
    return heirs;
  }

  /** {@link heirsOf} of the tables of pages that leave the import. */
  private async heirsOfPages(runId: number, sourceId: number, pages: ReadonlySet<number>): Promise<CardHeir[]> {
    const leaving = (await this.view.tables(runId)).filter((t) => t.source_id === sourceId && isAiTable(t) && pages.has(documentTablePage(t) ?? 0));
    const ids = new Set(leaving.map((t) => t.id));
    const heirs: CardHeir[] = [];
    for (const table of leaving) heirs.push(...(await this.heirsOf(runId, table, ids)));
    return heirs;
  }

  /** The open questions of the document of `table`, with the pages waiting for each answer. */
  private async questionsOfDocument(runId: number, table: StagingTableRecord): Promise<{ card: StagingDecisionRecord; waiting: bigint[] }[]> {
    if (!isAiTable(table)) return [];
    const document = new Map([table, ...aiTablePeers(await this.view.tables(runId), table)].map((t) => [t.id, t]));
    const questions: { card: StagingDecisionRecord; waiting: bigint[] }[] = [];
    for (const card of await this.decisions.list(runId)) {
      const asks = card.status === 'open' && card.table_id !== null ? document.get(card.table_id) : undefined;
      if (!asks) continue;
      const { follow, ask } = await this.waitingWith(runId, asks, card);
      if (follow.length || ask.length) questions.push({ card, waiting: [...follow, ...ask].map((t) => t.id) });
    }
    return questions;
  }

  /** Another invoice number took pages to another document: there the question is asked again, once. */
  private async askInNewDocuments(run: StagingRunRecord, questions: Awaited<ReturnType<ImportStagingService['questionsOfDocument']>>): Promise<void> {
    if (!questions.length) return;
    const groups = aiTableGroups(await this.view.tables(run.id));
    for (const { card, waiting } of questions) {
      const column = decisionColumn(card.suggested);
      const asked = new Set(
        (await this.decisions.list(run.id)).filter((d) => d.kind === card.kind && decisionColumn(d.suggested) === column).map((d) => d.table_id),
      );
      for (const group of groups) {
        const next = group.find((t) => waiting.includes(t.id));
        if (next && !group.some((t) => asked.has(t.id))) await this.copyCard(run, card, next.id);
      }
    }
  }

  /**
   * «Nunca queda una página sin módulo y sin explicación»: what this edit left
   * so asks before the run settles. The notice of the unsolved pages closes by
   * itself when the edit solved the last one and everything fits (u5-43).
   */
  private async settle(run: StagingRunRecord, opts: { leaveAiWait?: boolean } = {}): Promise<void> {
    // It stops waiting for the AI: what the check of the documents says has to be of the rows that stay.
    if (opts.leaveAiWait && isWaitingForAi(run)) await this.writer?.recheckRead(run);
    await this.writer?.askUndecided(run);
    await closeSolvedNotice(this.prisma, this.decisions, run);
    await this.decisions.settle(run, opts);
  }

  /** «¿A qué módulo va?» over a page that was left without rows: there is nothing to take anywhere. */
  private async dropEmptyQuestions(runId: number, sourceId: number): Promise<void> {
    const empty = (await this.view.tables(runId)).filter((t) => t.source_id === sourceId && isAiTable(t) && isUndecided(t) && t.row_count === 0);
    for (const table of empty) {
      const card = await this.decisions.find(runId, table.id, 'target');
      if (card?.status === 'open') await this.decisions.obsolete(runId, table.id, 'target');
    }
  }

  /** The questions a page no longer asks for the rest: left out, without rows, or with other columns. */
  private async handOver(run: StagingRunRecord, heirs: readonly CardHeir[]): Promise<void> {
    if (!heirs.length) return;
    const status = new Map((await this.decisions.list(run.id)).map((d) => [d.id, d.status]));
    const tables = await this.view.tables(run.id);
    for (const { card, from, to } of heirs) {
      const table = tables.find((t) => t.id === from);
      const empty = !table || table.row_count === 0;
      const asks = !empty && !STAGING_IGNORED_TABLE_STATUSES.includes(table.status) && status.get(card.id) === card.status;
      if (asks && aiTablePeers(tables, { id: from }).some((t) => t.id === to)) continue;
      if (empty) await this.decisions.obsolete(run.id, from, card.kind as ImportDecisionKind, decisionColumn(card.suggested));
      await this.copyCard(run, card, to);
    }
  }

  /** The same question, asked by another page. */
  private async copyCard(run: StagingRunRecord, card: StagingDecisionRecord, tableId: bigint): Promise<void> {
    const { value, details } = record(card.suggested);
    await this.decisions.ensure(run, {
      kind: card.kind as ImportDecisionKind,
      table_id: tableId,
      column: decisionColumn(card.suggested),
      impact: card.impact === 'high' ? 'high' : 'low',
      options: (Array.isArray(card.options) ? card.options : []) as ImportDecisionOption[],
      suggested: typeof value === 'string' ? value : null,
      suggested_by: (card.suggested_by as ImportDecisionView['suggested_by']) ?? null,
      ...(details ? { details: record(details) } : {}),
    });
  }

  /** Validates a table whose module or columns changed: now, or with the rest of its document. */
  private async revalidate(run: StagingRunRecord, tableId: bigint, batch?: TableBatch): Promise<void> {
    if (batch) batch.ids.push(tableId);
    else await this.validation.revalidateTable(run, tableId);
  }

  /** The answer about a column: its field, the movement of its stock, or not importing it. */
  private async applyColumn(
    run: StagingRunRecord,
    table: StagingTableRecord,
    column: string,
    kind: 'column' | 'column_movement',
    value: string,
    batch?: TableBatch,
  ): Promise<void> {
    const columns = await this.view.columnsOf(run, table);
    const mapped = kind === 'column' && value !== IMPORT_IGNORE_COLUMN ? value : null;
    const next = columns.map((c) => {
      // A field goes to one column: the other one is left unmapped.
      if (c.ref !== column) return mapped && c.field === mapped ? { ...c, field: null, decided_by: 'user' } : c;
      if (kind === 'column') return { ...c, field: mapped, decided_by: 'user' };
      if (isImportMovementKind(value)) return { ...c, movement: value, decided_by: 'user' };
      // «No es stock»: the column is not imported.
      return { ...c, movement: undefined, field: null, decided_by: 'user' };
    });
    await this.saveColumns(run.id, table.id, next);
    await this.refreshNotices(run, table.id);
    await this.revalidate(run, table.id, batch);
  }

  /** The answer about how a column is written (its date order, its decimals, its parts). */
  private async applyFormat(
    run: StagingRunRecord,
    table: StagingTableRecord,
    column: number,
    value: string,
    details: Record<string, unknown>,
    batch?: TableBatch,
  ): Promise<void> {
    const ops = answerFormat(readLayoutOps(table.layout_ops), column, value, details);
    await this.countSplitParts(run.id, table.id, compileLayout(ops));
    await this.prisma.import_tables.updateMany({
      where: { id: table.id, run_id: run.id },
      data: { layout_ops: ops.length ? json(ops) : Prisma.DbNull },
    });
    const columns = await this.view.columnsOf(run, { ...table, layout_ops: ops });
    const split = ops.some((op) => op.op === 'split' && op.col === column);
    await this.saveColumns(run.id, table.id, columns.filter((c) => split || c.split_of !== column));
    await this.refreshNotices(run, table.id);
    await this.revalidate(run, table.id, batch);
  }

  private async applyMovement(run: StagingRunRecord, table: StagingTableRecord, movement: MovementKind, batch?: TableBatch): Promise<void> {
    await this.prisma.import_tables.updateMany({
      where: { id: table.id, run_id: run.id },
      data: { movement, decided_by: json({ ...record(table.decided_by), movement: { kind: movement, decided_by: 'user' } }) },
    });
    const card = await this.decisions.find(run.id, table.id, 'movement');
    if (card) await this.decisions.choose(run.id, card.id, movement);
    await this.revalidate(run, table.id, batch);
  }

  /** §18.3: the quantity of a table of history is not stock in any module. */
  private async assertStockColumn(run: StagingRunRecord, table: StagingTableRecord, field: string | null): Promise<void> {
    if (field && IMPORT_STOCK_FIELDS.has(field) && (await this.view.isStockHistory(run, table))) {
      throw invalid(await this.view.stockHistoryMessage(run, table));
    }
  }

  private async planMove(run: StagingRunRecord, table: StagingTableRecord, targetKey: string | null, movement: string | null): Promise<MovePlan> {
    if (targetKey === null) return { target: null, movement: null };
    if (isAdvancesTable(table) && targetKey !== BOOKING_ADVANCES_TARGET) {
      throw invalid('Los anticipos de tus reservas solo se cargan como «Saldos a favor». Si no los quieres cargar, deja esta tabla por fuera.');
    }
    if (!isImportTargetKey(targetKey) || !this.registry.has(targetKey)) throw invalid('Ese módulo no se puede importar aquí.');
    assertImportTargetOn(targetKey);
    // A voucher that does not say what it was. A sheet nobody knew carries the
    // mark that it is not history, and the person may say what it is (§18.3).
    // An old import may have a kind this version does not know: it reads as «other».
    const unnamed = table.unsupported_kind === 'other' || !isImportUnsupportedKind(table.unsupported_kind);
    if (table.status === 'unsupported' && unnamed && record(table.decided_by)[STOCK_HISTORY_KEY] !== false) {
      throw invalid('Esta tabla no es de ningún módulo que se pueda importar. Queda guardada con tu archivo.');
    }
    // Neither has rows to load: the next analysis would set them aside again.
    if (table.unsupported_kind === 'hidden_sheet') {
      throw invalid('Esta hoja está oculta en tu archivo y no se carga. Para importarla, muéstrala en Excel y vuelve a subir el archivo.');
    }
    if (table.status === 'skipped' && record(table.decided_by).ignored_reason === 'totals') {
      throw invalid('Esta tabla solo trae filas de totales: no hay nada para cargar. Queda guardada con tu archivo.');
    }
    // Its page was left out or written by hand: what was read is only kept.
    if (isEmptiedTable(table)) {
      throw invalid('Lo que se leyó de esta página quedó por fuera: no hay filas para cargar. Queda guardado con tu archivo.');
    }
    // §18.3: history tells what already happened; it goes to no module, not even by hand.
    // Only the purchases already made, to «Compras», if the person says so (D18).
    const history = isPastStock(table.unsupported_kind) || isPayrollArchiveKind(table.unsupported_kind) || (await this.view.isStockHistory(run, table));
    if (history && !(await this.view.historyMayGoTo(run, table, targetKey))) {
      throw invalid(await this.view.stockHistoryMessage(run, table));
    }
    const kind = movement ? this.assertMovement(targetKey, movement) : this.defaultMovement(targetKey);
    return { target: targetKey, movement: kind, explicitMovement: !!movement, history };
  }

  /** `follows`: the table goes with another page, the one that asks what is still to be decided. */
  private async applyMove(
    run: StagingRunRecord,
    table: StagingTableRecord,
    plan: MovePlan,
    targetCardId?: bigint,
    batch?: TableBatch,
    follows = false,
  ): Promise<void> {
    // The other pages of its document, while the table still says which ones.
    const regrouped = await this.validation.documentTables(run, table);
    if (batch) regrouped.forEach((id) => batch.regrouped.add(id));
    if (plan.target === null) {
      await this.prisma.import_tables.updateMany({
        where: { id: table.id, run_id: run.id },
        data: { status: 'skipped', decided_by: json({ ...record(table.decided_by), target: { key: null, decided_by: 'user' } }) },
      });
      await this.decisions.obsoleteTable(run.id, table.id, ['target']);
      if (!targetCardId) {
        const card = await this.decisions.find(run.id, table.id, 'target');
        if (card) await this.decisions.choose(run.id, card.id, 'skip');
      }
      // The other sheets of its file were compared with its rows.
      await this.validation.revalidateHomonyms(run, table);
      if (!batch) await this.validation.revalidateDocuments(run, regrouped);
      await this.validation.syncFileRepeats(run, table);
      // …and the stock sheets of the run with what it was going to create.
      await this.validation.revalidateStockSheets(run, table);
      // …and its lines no longer count in the total of their document.
      if (!batch && isDocumentTable(table)) await this.validation.validateDocuments(run, table.source_id);
      return;
    }
    const handler = this.registry.require(plan.target);
    const fields = handler.fields as readonly FieldSpec[];
    const keys = new Set(fields.map((f) => f.key));
    const columns = (await this.view.columnsOf(run, table)).map((c) => ({
      ...c,
      field: c.field && keys.has(c.field) ? c.field : null,
      movement: undefined,
      relation: undefined,
    }));
    const mapped = autoMapColumns(columns, fields, await this.unitCells(run, table, columns));
    const decidedBy = record(table.decided_by);
    const rest = { ...decidedBy };
    delete rest.ignored_reason;
    const notices = await this.noticesOf(run.id, table, plan.target, mapped, compileLayout(readLayoutOps(table.layout_ops)));
    // The salaries are still in the file: its download keeps asking for the permission (QUI-1471).
    const staff = plan.target === table.target_key ? {} : keepEmployeesPermission(table);
    await this.prisma.import_tables.updateMany({
      where: { id: table.id, run_id: run.id },
      data: {
        target_key: plan.target,
        ...(staff.is_payroll ? { is_payroll: true } : {}),
        movement: plan.movement,
        // A table that was left out comes back to the analysis («Importar esta hoja»).
        status: STAGING_IGNORED_TABLE_STATUSES.includes(table.status) ? 'pending' : table.status,
        deferred_kind: null,
        unsupported_kind: null,
        atomicity: (handler as { atomicity?: string }).atomicity ?? 'page',
        column_map: json(mapped.map(columnEntry)),
        decided_by: json({
          ...rest,
          ...staff.decided_by,
          // `planMove` let it through: what the person picked is respected (§18.3).
          // Purchases already made are still that: from «Compras» they go nowhere else.
          [STOCK_HISTORY_KEY]: plan.history ?? false,
          notices,
          target: { key: plan.target, decided_by: 'user' },
          movement: { kind: plan.movement, decided_by: 'user' },
        }),
      },
    });
    // The total of the document is the same in any module.
    await this.decisions.obsoleteTable(run.id, table.id, ['target', 'document_total']);
    // The one of its batches is of the module it leaves (u6-08); there, it opens again.
    await this.decisions.obsolete(run.id, table.id, 'document_total', BATCHES_CARD);
    if (!targetCardId) {
      const card = await this.decisions.find(run.id, table.id, 'target');
      if (card) await this.decisions.choose(run.id, card.id, plan.target);
    }
    if (plan.movement && IMPORT_MOVEMENT_CATALOG[plan.movement].vex_handoff && !plan.explicitMovement && !follows) {
      await this.openMovementCard(run, table.id, plan.target, plan.movement);
    }
    if (STAGING_IGNORED_TABLE_STATUSES.includes(table.status)) {
      const staged = await this.prisma.import_staging_rows.count({ where: { run_id: run.id, table_id: table.id } });
      // «Importar esta hoja» on a sheet the extractor left unread: its file
      // waits for «Analizar» (and `can_confirm` stays false until then).
      if (staged === 0) await this.markSourcePending(run, table.source_id);
    }
    if (batch) batch.ids.push(table.id);
    else await this.validation.revalidateTable(run, table.id, undefined, { regrouped });
  }

  /**
   * Notices of a table whose module or columns changed by hand: the supplier
   * column of a products table is not loaded (§18.4.1), whoever decided it is
   * a products table; a format is no longer doubtful once every question
   * about it is answered. The rest stay as the analysis left them.
   */
  private async noticesOf(
    runId: number,
    table: StagingTableRecord,
    target: string | null,
    columns: readonly StagingColumn[],
    layout: CompiledLayout,
  ): Promise<unknown[]> {
    const key = IMPORT_CASCADE_NOTICES.supplierColumnNotLoaded;
    const prices: readonly unknown[] = [IMPORT_CASCADE_NOTICES.priceTotal, IMPORT_CASCADE_NOTICES.priceTax, IMPORT_CASCADE_NOTICES.countUsed];
    const stored = record(table.decided_by).notices;
    const formats = (await this.decisions.list(runId, table.id)).filter((d) => d.kind === 'format' && decisionColumn(d.suggested) !== MEASURE_CARD);
    const settled = formats.length > 0 && formats.every((d) => d.status !== 'open');
    const rest = (Array.isArray(stored) ? (stored as unknown[]) : []).filter(
      // What a target said of its table goes with it to no other module.
      (n) => record(n).key !== key && !(target !== table.target_key && (isTargetNotice(n) || prices.includes(record(n).key))) && !(settled && record(n).key === IMPORT_CASCADE_NOTICES.doubtfulFormat),
    );
    const refs = target && isImportTargetKey(target) && isProductTarget(target) ? columns.filter((c) => !c.field && isSupplierDataHeader(c.header)).map((c) => c.ref) : [];
    if (!refs.length) return rest;
    let found = false;
    await this.forEachRow(runId, table.id, async (rows) => {
      found ||= rows.some((row) => {
        const values = layoutRow(row.row_ref, readRaw(row.raw), layout);
        return !!values && refs.some((ref) => !!values[ref]);
      });
    });
    return found ? [...rest, { key }] : rest;
  }

  /** Cells of the table, when only they tell whether a column says a unit or a size («Medida»). */
  private async unitCells(run: StagingRunRecord, table: StagingTableRecord, columns: readonly StagingColumn[]): Promise<ReadonlyMap<string, readonly string[]> | undefined> {
    return columns.some((c) => !c.field && isUnitTitle(c.header)) ? this.view.samplesOf(run, table, columns, 50) : undefined;
  }

  /** The notices of a table after the person answered something about its columns. */
  private async refreshNotices(run: StagingRunRecord, tableId: bigint): Promise<void> {
    const table = await this.view.table(run.id, tableId);
    const columns = await this.view.columnsOf(run, table);
    const notices = await this.noticesOf(run.id, table, table.target_key, columns, compileLayout(readLayoutOps(table.layout_ops)));
    await this.prisma.import_tables.updateMany({
      where: { id: tableId, run_id: run.id },
      data: { decided_by: json({ ...record(table.decided_by), notices }) },
    });
  }

  /** Adds a source to `context.pending_analysis_sources` (compare-and-set on the edit's revision; keeps the lease). */
  private async markSourcePending(run: StagingRunRecord, sourceId: number): Promise<void> {
    const current = await this.access.reload(run);
    const pending = importPendingAnalysis(current);
    if (pending.includes(sourceId)) return;
    await this.prisma.import_runs.updateMany({
      where: { id: run.id, revision: current.revision, status: current.status },
      data: { context: json({ ...record(current.context), [IMPORT_PENDING_ANALYSIS_KEY]: [...pending, sourceId] }) },
    });
  }

  private async noAiPagesLeft(runId: number): Promise<boolean> {
    const sources = await this.view.sources(runId);
    return sources.every((s) => (s.pages_pending ?? []).length === 0);
  }

  private headerValue(key: string, value: string): string | null {
    const text = value.trim();
    if (!text) return null;
    if (key === 'date') return parseDateCell(text, 'dmy', false);
    if (key === 'total') {
      const n = parseNumberCell(text);
      return n === null ? null : String(n);
    }
    if (key === 'nit') return /^[0-9][0-9.\-\s]{4,19}$/.test(text) ? text.replace(/[\s.]/g, '') : null;
    return text.slice(0, 200);
  }

  private layoutInvalid(details: { index: number; reason: string }[]): VendixHttpException {
    return new VendixHttpException(ErrorCodes.IMPORT_TABLE_LAYOUT_INVALID, undefined, { details });
  }

}

interface MovePlan {
  target: ImportTargetKey | null;
  movement: MovementKind | null;
  explicitMovement?: boolean;
  /** Purchases already made that the person sends to «Compras» (D18): they stay marked as history. */
  history?: boolean;
}
