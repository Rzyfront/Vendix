import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { isProductTarget } from '../classify/cascade/rule-level';
import { isSupplierDataHeader } from '../classify/cascade/signatures';
import { IMPORT_CASCADE_NOTICES, IMPORT_IGNORE_COLUMN, IMPORT_IGNORE_COLUMN_LABEL, IMPORT_MOVEMENT_LABELS, IMPORT_STOCK_FIELDS } from '../classify/cascade/target-labels';
import { dropUnfinishedPages, isEmptiedTable, withUnsolvedPages } from '../analysis/import-half-read';
import { assertImportMovementOn, assertImportTargetOn } from '../common/import-scope';
import { importScopedTx } from '../common/import-tenant-sql';
import { IMPORT_ENABLED_SCOPE, IMPORT_LIMITS, importMovementEnabled } from '../contracts/import-decisions';
import {
  IMPORT_LOOKUP_ENTITIES,
  IMPORT_MOVEMENT_CATALOG,
  IMPORT_TARGET_MOVEMENTS,
  importCanLoad,
  importAiBatchDedupId,
  isImportMovementKind,
  isImportTargetKey,
  type FieldSpec,
  type ImportDecisionView,
  type ImportRelationTarget,
  type ImportTargetKey,
  type MovementKind,
  type ImportRowChoice,
  type ImportSetExistingChoiceRequest,
  type ImportSetExistingChoiceResult,
  type ImportSetExistingChoicesRequest,
  type RelationSpec,
} from '../contracts/imports-contract';
import { IMPORT_MISSED_TURN_CODES } from '../apply/import-chosen-rows';
import { IMPORT_TARGET_LABELS } from '../classify/cascade/target-labels';
import { IMPORT_CHOICE_TARGETS, IMPORT_CHOSEN_MOVEMENT, choicesFor, importDefaultMovement, isChangingChoice } from '../match/import-existing-choice';
import { IMPORT_MATCHED_OTHER_STORE, importKeepsExisting, importMatchedByFilter } from '../match/import-existing.types';
import { DOCUMENT_HEADER_LABELS } from '../extract/document/pdf-text-table.extractor';
import { documentTablePage, isDocumentTable, manualPageLocator } from '../extract/document/document-extraction.validator';
import { parseDateCell, parseNumberCell } from '../normalize/value-parsers';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { ImportRunAccessService, stagingEditLease } from './import-run-access.service';
import { ImportRunViewService, failedPagesOf, type StagingRowView, type StagingSourceRecord } from './import-run-view.service';
import { IMPORT_SUBLEDGERS_KIND, ImportStagingDecisionsService, decisionColumn, isDecisionAnswer } from './import-staging-decisions.service';
import { ImportStagingValidationService } from './import-staging-validation.service';
import { ImportStagingRepository } from './import-staging.repository';
import { stagingRowRef } from './import-staging-writer.service';
import {
  answerFormat,
  autoMapColumns,
  columnEntry,
  compileLayout,
  fileCells,
  isStructuralOp,
  layoutRow,
  readColumnMap,
  readLayoutOps,
  readRaw,
  splitPartsOf,
  validateLayoutOps,
  type CompiledLayout,
  type StagingColumn,
} from './staging-layout';
import {
  IMPORT_PENDING_ANALYSIS_KEY,
  STAGING_IGNORED_TABLE_STATUSES,
  STOCK_HISTORY_KEY,
  importPendingAnalysis,
  isTargetNotice,
  type StagingColumnMapEntry,
  type StagingLayoutOp,
  type StagingRaw,
  type StagingRowRecord,
  type StagingRunRecord,
  type StagingTableRecord,
} from './staging.types';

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

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** The columns of a table of history without the ones that would load its quantities as stock (§18.3). */
const withoutStock = (columns: StagingColumn[], history: boolean): StagingColumn[] =>
  history ? columns.map((c) => (c.field && IMPORT_STOCK_FIELDS.has(c.field) ? { ...c, field: null, movement: undefined } : c)) : columns;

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
    const cards = (seen.decisions ?? []).filter((d) => d.kind === 'location' && d.status === 'open');
    if (cards.length === 0 && !seen.stock_entry?.without_location) return false;
    const active = await this.prisma.inventory_locations.findMany({
      where: { store_id: run.store_id, is_active: true },
      select: { id: true },
    });
    if (cards.length === 0) return active.length > 0;
    const ids = new Set(active.map((l) => String(l.id)));
    return cards.some((card) => card.options.length !== ids.size || card.options.some((o) => !ids.has(o.value)));
  }

  /**
   * «Reintentar filas con error»: the rows that were fine and only missed
   * their turn (another operation had the record, the time ran out) are read
   * again, so they are ready to load, with the choice they had and what they
   * change TODAY. The other ones keep their error until the person corrects
   * them. A failure here leaves the retry as it was; asking again repeats it.
   */
  async reviewRetried(publicId: string): Promise<void> {
    try {
      const run = await this.access.authored(publicId);
      if (!this.access.isEditable(run) || stagingEditLease(run)) return;
      const rows = (await this.prisma.import_staging_rows.findMany({
        where: {
          run_id: run.id,
          status: 'error',
          excluded: false,
          OR: IMPORT_MISSED_TURN_CODES.map((code) => ({ errors: { array_contains: [{ code }] } })),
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

    return this.access.edit(run, body.revision, async (bumped) => {
      const raw = readRaw(row.raw);
      const edits = { ...(raw.edits ?? {}) };
      for (const [ref, value] of entries) {
        if (value === null) delete edits[ref];
        else edits[ref] = String(value).slice(0, 2_000);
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
      await this.decisions.settle(bumped);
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
    if (body.set && !byRef.has(body.set.column)) throw invalid('La columna no existe en esta tabla.');

    const ids =
      !filterColumn && body.filter.field !== undefined
        ? await this.repo.rowsWithReason(this.access.tenantOf(run), run.id, tableId, {
            code: body.filter.error_code,
            field: body.filter.field,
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
                  ...(filterColumn?.field ? { field: filterColumn.field } : {}),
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
        const res = await this.prisma.import_staging_rows.updateMany({
          where,
          data: { excluded: true, status: 'excluded', row_version: { increment: 1 } },
        });
        updated = res?.count ?? 0;
      } else if (body.set) {
        const set = body.set;
        let cursor: bigint | null = null;
        let from = 0;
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
          const value = String(set.value).slice(0, 2_000);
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
          if (!whole) await this.validation.revalidateRows(bumped, tableId, touched, { documents: false });
          if (ids ? from >= ids.length : rows.length < PAGE) break;
        }
      }
      if (updated > 0 && (body.exclude || whole)) await this.validation.revalidateTable(bumped, tableId);
      else if (updated > 0 && isDocumentTable(table)) await this.validation.validateDocuments(bumped, table.source_id);
      await this.decisions.settle(bumped);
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
      const updated = await this.storeChoice(run.id, tableId, body.choice, where);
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

  private choiceRefusal(row: Pick<StagingRowRecord, 'matched_by'>): VendixHttpException {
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
      await this.decisions.settle(bumped);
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
    if (record(own?.row_ledger).retry !== true) return last;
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
    if (!table.is_manual) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, 'Solo se quitan filas de una tabla escrita a mano; en las demás, exclúyelas.');
    const row = await this.row(run.id, tableId, rowRef);
    return this.access.edit(run, revision, async (bumped) => {
      await this.prisma.import_staging_rows.deleteMany({ where: { id: row.id, run_id: run.id, table_id: tableId } });
      await this.validation.revalidateTable(bumped, tableId);
      await this.decisions.settle(bumped);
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
      const next = columns.map((c) => {
        if (c.ref === column) return { ...c, field, decided_by: 'user' };
        // A field goes to one column: the other one is left unmapped.
        if (field && c.field === field) return { ...c, field: null, decided_by: 'user' };
        return c;
      });
      await this.saveColumns(run.id, tableId, next);
      const card = await this.decisions.find(run.id, tableId, 'column', column);
      if (card) await this.decisions.choose(run.id, card.id, field ?? IMPORT_IGNORE_COLUMN);
      await this.refreshNotices(run, tableId);
      await this.validation.revalidateTable(bumped, tableId);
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
      await this.applyMove(bumped, table, plan);
      await this.decisions.settle(bumped);
      return { revision: bumped.revision };
    });
  }

  /** «Qué hacer» of a table (create, update, initial stock…). */
  async setMovement(publicId: string, tableId: bigint, body: { revision: number; movement: string }): Promise<StagingEditResult> {
    const { run, table } = await this.start(publicId, tableId, body.revision);
    const movement = this.assertMovement(table.target_key, body.movement);
    return this.access.edit(run, body.revision, async (bumped) => {
      await this.applyMovement(bumped, table, movement);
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
        columns = withoutStock(autoMapColumns(columns, this.fields(table)), history).map((c) =>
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
      }
      await this.validation.revalidateTable(bumped, tableId);
      await this.decisions.settle(bumped);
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
      await this.prisma.import_tables.updateMany({
        where: { id: tableId, run_id: run.id },
        data: { document_header: json({ detected, assigned }) },
      });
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
      await this.decisions.settle(bumped);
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
        await this.replaceUnfinishedPage(run, source, body.page);
        leaveAiWait = await this.noAiPagesLeft(run.id);
      }
      await this.decisions.settle(bumped, { leaveAiWait });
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
      await this.decisions.settle(bumped, { leaveAiWait: await this.noAiPagesLeft(run.id) });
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
   * are the documents that said the removed file repeated them (u4-07). The file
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
      !tables.some((t) => t.target_key === 'opening_balances' || t.target_key === 'journal_entries' || (t.target_key === 'inventory_adjustments' && t.movement === 'initial_stock'))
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
    const options = Array.isArray(card.options) ? (card.options as { value: string }[]) : [];
    if (!isDecisionAnswer(card.kind, options, record(card.suggested).details, body.value)) throw invalid('Esa opción no está en la tarjeta.');
    if (this.decisions.requiresTypedConfirmation(card.kind, body.value) && (body.typed_confirmation ?? '').trim().toUpperCase() !== 'CARGAR') {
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
        if (movePlan) {
          await this.applyMove(bumped, table, movePlan, card.id);
        } else if (card.kind === 'movement') {
          await this.applyMovement(bumped, table, body.value as MovementKind);
        } else if ((card.kind === 'column' || card.kind === 'column_movement') && column !== null) {
          const columns = await this.view.columnsOf(bumped, table);
          const mapped = card.kind === 'column' && body.value !== IMPORT_IGNORE_COLUMN ? body.value : null;
          const next = columns.map((c) => {
            // A field goes to one column: the other one is left unmapped (as `setColumn`).
            if (c.ref !== column) return mapped && c.field === mapped ? { ...c, field: null, decided_by: 'user' } : c;
            if (card.kind === 'column') return { ...c, field: body.value === IMPORT_IGNORE_COLUMN ? null : body.value, decided_by: 'user' };
            if (isImportMovementKind(body.value)) return { ...c, movement: body.value, decided_by: 'user' };
            // «No es stock»: the column is not imported.
            return { ...c, movement: undefined, field: null, decided_by: 'user' };
          });
          await this.saveColumns(run.id, table.id, next);
          await this.refreshNotices(run, table.id);
          await this.validation.revalidateTable(bumped, table.id);
        } else if (card.kind === 'format' && column !== null && /^\d+$/.test(column)) {
          // Same outcome as `PATCH …/layout`: the answer changes how the column is read.
          const details = record(record(card.suggested).details);
          const ops = answerFormat(readLayoutOps(table.layout_ops), Number(column), body.value, details);
          await this.countSplitParts(run.id, table.id, compileLayout(ops));
          await this.prisma.import_tables.updateMany({
            where: { id: table.id, run_id: run.id },
            data: { layout_ops: ops.length ? json(ops) : Prisma.DbNull },
          });
          const columns = await this.view.columnsOf(bumped, { ...table, layout_ops: ops });
          const split = ops.some((op) => op.op === 'split' && op.col === Number(column));
          await this.saveColumns(run.id, table.id, columns.filter((c) => split || c.split_of !== Number(column)));
          await this.refreshNotices(run, table.id);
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
      }
      await this.decisions.settle(bumped);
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

  private async applyMovement(run: StagingRunRecord, table: StagingTableRecord, movement: MovementKind): Promise<void> {
    await this.prisma.import_tables.updateMany({
      where: { id: table.id, run_id: run.id },
      data: { movement, decided_by: json({ ...record(table.decided_by), movement: { kind: movement, decided_by: 'user' } }) },
    });
    const card = await this.decisions.find(run.id, table.id, 'movement');
    if (card) await this.decisions.choose(run.id, card.id, movement);
    await this.validation.revalidateTable(run, table.id);
  }

  /** §18.3: the quantity of a table of history is not stock in any module. */
  private async assertStockColumn(run: StagingRunRecord, table: StagingTableRecord, field: string | null): Promise<void> {
    if (field && IMPORT_STOCK_FIELDS.has(field) && (await this.view.isStockHistory(run, table))) {
      throw invalid(await this.view.stockHistoryMessage(run, table));
    }
  }

  private async planMove(run: StagingRunRecord, table: StagingTableRecord, targetKey: string | null, movement: string | null): Promise<MovePlan> {
    if (targetKey === null) return { target: null, movement: null };
    if (!isImportTargetKey(targetKey) || !this.registry.has(targetKey)) throw invalid('Ese módulo no se puede importar aquí.');
    assertImportTargetOn(targetKey);
    // Set aside because it is of no module: it has no rows nor a mark that says
    // history, so the direct request is refused here too.
    if (table.status === 'unsupported' && table.unsupported_kind === 'other') {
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
    if (await this.view.isStockHistory(run, table)) {
      throw invalid(await this.view.stockHistoryMessage(run, table));
    }
    const kind = movement ? this.assertMovement(targetKey, movement) : this.defaultMovement(targetKey);
    return { target: targetKey, movement: kind, explicitMovement: !!movement };
  }

  private async applyMove(run: StagingRunRecord, table: StagingTableRecord, plan: MovePlan, targetCardId?: bigint): Promise<void> {
    // The other pages of its document, while the table still says which ones.
    const regrouped = await this.validation.documentTables(run, table);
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
      await this.validation.revalidateDocuments(run, regrouped);
      await this.validation.syncFileRepeats(run, table);
      // …and the stock sheets of the run with what it was going to create.
      await this.validation.revalidateStockSheets(run, table);
      // …and its lines no longer count in the total of their document.
      if (isDocumentTable(table)) await this.validation.validateDocuments(run, table.source_id);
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
    const mapped = autoMapColumns(columns, fields);
    const decidedBy = record(table.decided_by);
    const rest = { ...decidedBy };
    delete rest.ignored_reason;
    const notices = await this.noticesOf(run.id, table, plan.target, mapped, compileLayout(readLayoutOps(table.layout_ops)));
    await this.prisma.import_tables.updateMany({
      where: { id: table.id, run_id: run.id },
      data: {
        target_key: plan.target,
        movement: plan.movement,
        // A table that was left out comes back to the analysis («Importar esta hoja»).
        status: STAGING_IGNORED_TABLE_STATUSES.includes(table.status) ? 'pending' : table.status,
        deferred_kind: null,
        unsupported_kind: null,
        atomicity: (handler as { atomicity?: string }).atomicity ?? 'page',
        column_map: json(mapped.map(columnEntry)),
        decided_by: json({
          ...rest,
          // `planMove` let it through: what the person picked is respected (§18.3).
          [STOCK_HISTORY_KEY]: false,
          notices,
          target: { key: plan.target, decided_by: 'user' },
          movement: { kind: plan.movement, decided_by: 'user' },
        }),
      },
    });
    // The total of the document is the same in any module.
    await this.decisions.obsoleteTable(run.id, table.id, ['target', 'document_total']);
    if (!targetCardId) {
      const card = await this.decisions.find(run.id, table.id, 'target');
      if (card) await this.decisions.choose(run.id, card.id, plan.target);
    }
    if (plan.movement && IMPORT_MOVEMENT_CATALOG[plan.movement].vex_handoff && !plan.explicitMovement) {
      await this.openMovementCard(run, table.id, plan.target, plan.movement);
    }
    if (STAGING_IGNORED_TABLE_STATUSES.includes(table.status)) {
      const staged = await this.prisma.import_staging_rows.count({ where: { run_id: run.id, table_id: table.id } });
      // «Importar esta hoja» on a sheet the extractor left unread: its file
      // waits for «Analizar» (and `can_confirm` stays false until then).
      if (staged === 0) await this.markSourcePending(run, table.source_id);
    }
    await this.validation.revalidateTable(run, table.id, undefined, { regrouped });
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
    const stored = record(table.decided_by).notices;
    const formats = (await this.decisions.list(runId, table.id)).filter((d) => d.kind === 'format');
    const settled = formats.length > 0 && formats.every((d) => d.status !== 'open');
    const rest = (Array.isArray(stored) ? (stored as unknown[]) : []).filter(
      // What a target said of its table goes with it to no other module.
      (n) => record(n).key !== key && !(target !== table.target_key && isTargetNotice(n)) && !(settled && record(n).key === IMPORT_CASCADE_NOTICES.doubtfulFormat),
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
}
