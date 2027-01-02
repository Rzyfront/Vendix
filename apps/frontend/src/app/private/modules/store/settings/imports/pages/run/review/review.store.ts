import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { type Observable, firstValueFrom, map, of, switchMap, throwError } from 'rxjs';

import { parseApiError } from '../../../../../../../../core/utils/parse-api-error';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import { IMPORT_LIMITS } from '../../../../../../../../shared/constants/import-decisions';
import type {
  ImportDecisionView,
  ImportRelationTarget,
  ImportRowChoice,
  ImportSetExistingChoiceResult,
  ImportTargetKey,
  MovementKind,
} from '../../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVIEW_COPY } from '../../../constants/copy/review';
import {
  type ImportExistingGroup,
  type ImportHeaderChange,
  type ImportLayoutOp,
  type ImportPageContent,
  type ImportRelationCounts,
  type ImportRereadPreview,
  type ImportRereadScope,
  ImportReviewApi,
  type ImportReviewCell,
  type ImportReviewColumns,
  type ImportReviewRow,
  type ImportReviewTable,
  type ImportReviewView,
  type ImportRowsBulkEdit,
  type ImportRowsPage,
} from '../../../services/review.api';
import type { ImportPagesOfSource } from '../../../services/import-run.api';
import { isForeignImport } from '../../../state/import-run-screen';
import { type ImportManualTable, ImportRunStore } from '../../../state/import-run.store';
import { importAddLayoutOp } from './layout-ops';
import {
  type ImportRowFilter,
  importFilterQuery,
  importRepeatedToReview,
  importReplacedRows,
  importRowFilters,
  importRowPage,
  importTableStaysOut,
} from './review-model';

export const IMPORT_ROWS_PAGE_SIZE = 50;

/** Rows asked at a time to find the pages of a table. */
const PAGES_ROWS = 200;
/** `<file>:p<page>:f<row>`; one added by hand to the table of a page is `<file>:p<page>:<n>`. */
const READ_ROW = /:p\d+(?::t\d+)?:f\d+$/;

const filledColumns = (row: ImportReviewRow): string[] => row.cells.filter(({ value }) => !!value.trim()).map(({ column }) => column);

/** One reason of the rows with an error, in the whole table. */
export interface ImportErrorGroup {
  key: string;
  code: string;
  message: string;
  field: string | null;
  /** Column of `field`; `null` when the file does not bring it. */
  column: string | null;
  label: string;
  count: number;
  /** An account nobody has yet: the code and the name the rows bring. */
  account?: { code: string; name: string };
}

/** What reading again answered, or why it cannot be done. */
export type ImportRereadAnswer = { preview: ImportRereadPreview } | { refused: string };

/** Another adjustment joined columns first: the places this one was asked for are others now. */
const COLUMNS_MOVED = new Error('columns_moved');
const joinsOf = (ops: readonly ImportLayoutOp[] | undefined): string =>
  JSON.stringify((ops ?? []).flatMap((op) => (op.op === 'merge' ? [op.cols] : [])));

/** The account of a row is not in the chart (u3-10). */
export const ACCOUNT_MISSING = 'account_missing';

/**
 * State of «Revisar» (ODD §14.4, §14.12): the open table, its filter and its
 * page, and the edits. Edits go one after another, each with the revision the
 * previous one left; a revision somebody else moved stops them until the
 * person sees the changes. The counts always come from the server.
 */
@Injectable()
export class ReviewStore {
  private readonly api = inject(ImportReviewApi);
  private readonly run = inject(ImportRunStore);
  private readonly toast = inject(ToastService);

  readonly view = computed(() => this.run.view() as ImportReviewView | null);
  /** Someone else's draft, or one that already left «Revisar»: nothing here changes it. */
  readonly readOnly = computed(() => {
    const view = this.view();
    return !view || isForeignImport(view);
  });

  /** Tables with their own tab: what loads and what still has to be told what it is; an XML is registered from «Archivos». */
  readonly tables = computed<ImportReviewTable[]>(() =>
    (this.view()?.tables ?? []).filter((table) => !importTableStaysOut(table) && !table.received_document),
  );
  private readonly wantedTable = signal<string | null>(null);
  readonly table = computed<ImportReviewTable | null>(() => {
    const tables = this.tables();
    return tables.find((table) => table.table_id === this.wantedTable()) ?? tables[0] ?? null;
  });

  private readonly wantedFilter = signal<ImportRowFilter>('all');
  readonly filters = computed(() => {
    const table = this.table();
    return table?.target ? importRowFilters(table, importRepeatedToReview(table, this.view()?.decisions ?? [])) : [];
  });
  /** A filter whose last row left goes back to «Todas». */
  readonly filter = computed<ImportRowFilter>(() =>
    this.filters().some((pill) => pill.id === this.wantedFilter()) ? this.wantedFilter() : 'all',
  );
  private readonly pageSig = signal(1);
  readonly page = this.pageSig.asReadonly();

  private readonly rowsSig = signal<ImportRowsPage | null>(null);
  /** Rows of the open table only: the ones of another never show under its name. */
  readonly rows = computed(() => {
    const rows = this.rowsSig();
    return rows && rows.table_id === this.table()?.table_id ? rows : null;
  });
  readonly rowsLoading = signal(false);
  private readonly pageFailed = signal(false);
  /** By table: its columns could not be read, open or not at that moment. */
  private readonly columnsFailed = signal<Readonly<Record<string, boolean>>>({});
  readonly rowsFailed = computed(() => this.pageFailed() || !!this.columnsFailed()[this.table()?.table_id ?? '']);
  /** Why this person may not see the open table («…necesitas permiso para ver Nómina»): trying again changes nothing. */
  private readonly refusedTables = signal<Readonly<Record<string, string>>>({});
  readonly rowsRefused = computed(() => this.refusedTables()[this.table()?.table_id ?? ''] ?? '');

  private readonly columnsSig = signal<Readonly<Record<string, ImportReviewColumns>>>({});
  readonly allColumns = this.columnsSig.asReadonly();
  readonly columns = computed<ImportReviewColumns | null>(() => this.columnsSig()[this.table()?.table_id ?? ''] ?? null);

  private readonly savingSig = signal(0);
  readonly saving = computed(() => this.savingSig() > 0);
  readonly conflict = signal(false);
  /** Table whose electronic document is on its way to «Documentos recibidos». */
  readonly registering = signal<string | null>(null);
  /** Edits the server refused: a selector that shows one goes back to what is saved. */
  private readonly refusedSig = signal(0);
  readonly refused = this.refusedSig.asReadonly();
  /** Spoken once by the `role="status"` region of the screen. */
  readonly announcement = signal('');

  /**
   * With «Con errores»: each reason and the column it is about, counted by the
   * server in the whole table, whatever page is on screen. The same reason
   * («Falta…») serves several columns.
   */
  readonly errorGroups = computed<ImportErrorGroup[]>(() => {
    if (this.filter() !== 'error') return [];
    const columns = this.columns();
    return (this.rows()?.error_groups ?? []).map(({ code, field, message, count, cells }) => {
      // Each account is solved on its own: one value does not serve them all.
      const account = code === ACCOUNT_MISSING && cells ? this.accountOf(cells, field) : null;
      const column = field
        ? [...(columns?.columns ?? []), ...(columns?.derived_columns ?? [])].find((entry) => entry.field === field)
        : undefined;
      return {
        key: `${code}|${field ?? ''}${code === ACCOUNT_MISSING ? `|${message}` : ''}`,
        code,
        message,
        field,
        column: column?.column ?? null,
        label: columns?.fields.find((entry) => entry.key === field)?.label ?? column?.header ?? '',
        count,
        ...(account ? { account } : {}),
      };
    });
  });

  /** Reasons that did not fit in {@link errorGroups}. */
  readonly errorGroupsLeft = computed(() => (this.filter() === 'error' ? (this.rows()?.error_groups_left ?? 0) : 0));

  private queue: Promise<unknown> = Promise.resolve();
  private rowsRequest = 0;
  /** Grows when the columns of the tables may have changed; editing a row does not. */
  private readonly columnsStamp = signal(0);
  /** By table: grows when an edit of its rows may change which columns come empty (`empty_of`). */
  private readonly emptyStamps = signal<Readonly<Record<string, number>>>({});
  private readonly columnsRead = new Map<string, string>();
  /** By table and column: values the edits took away since its columns were asked for. */
  private readonly clearedSince = new Map<string, Map<string, number>>();
  /** Stamp of the columns that already arrived. */
  private readonly columnsLoaded = new Map<string, number>();

  private readonly rowsKey = computed(() => {
    const view = this.view();
    const table = this.table();
    if (!view || !table?.target) return null;
    return JSON.stringify([view.public_id, table.table_id, view.revision, this.filter(), this.page()]);
  });
  private readonly columnsKey = computed(() => {
    const ids = this.tables()
      .filter((table) => table.target)
      .map((table) => [table.table_id, importReplacedRows(table) > 0, this.emptyStamps()[table.table_id] ?? 0]);
    return JSON.stringify([this.view()?.public_id ?? null, this.columnsStamp(), ids]);
  });

  private readonly rowsReadKey = signal<string | null>(null);
  /** The rows on screen are the ones asked for, not the ones before them. */
  readonly rowsCurrent = computed(() => this.rowsKey() !== null && this.rowsKey() === this.rowsReadKey());

  constructor() {
    effect(() => {
      const key = this.rowsKey();
      untracked(() => {
        if (key) void this.readRows();
        else this.rowsSig.set(null);
      });
    });
    effect(() => {
      this.columnsKey();
      untracked(() => void this.readColumns());
    });
  }

  openTable(tableId: string): void {
    const same = this.table()?.table_id === tableId;
    // Also when it is already on screen: another sheet must not take its place.
    this.wantedTable.set(tableId);
    if (same) return;
    this.setFilter('all');
  }

  setFilter(filter: ImportRowFilter): void {
    this.wantedFilter.set(filter);
    this.pageSig.set(1);
  }

  setPage(page: number): void {
    this.pageSig.set(Math.max(1, page));
  }

  retryRows(): void {
    void this.readColumns();
    void this.readRows();
  }

  /** «Ver cambios»: what the server has now, and the edits work again. */
  async seeChanges(): Promise<void> {
    if (!(await this.run.refresh())) {
      this.toast.error(IMPORT_REVIEW_COPY.loadError);
      return;
    }
    this.columnsStamp.update((stamp) => stamp + 1);
    this.conflict.set(false);
    void this.readRows();
  }

  // ─── Edits ────────────────────────────────────────────────────────────────

  setTarget(tableId: string, target: ImportTargetKey | null): Promise<boolean> {
    return this.edit((id, revision) => this.api.setTarget(id, tableId, revision, target));
  }

  setMovement(tableId: string, movement: MovementKind): Promise<boolean> {
    return this.edit((id, revision) => this.api.setMovement(id, tableId, revision, movement));
  }

  /**
   * Checks the tables that wait for the accounting of the store: the same
   * movement again only validates their rows. It never analyzes the files, so
   * a photo already read is not read (nor charged) again. `null` when no table
   * waits.
   */
  async checkAccounting(): Promise<boolean | null> {
    const waiting = this.waitingAccounting();
    for (const table of waiting) {
      if (!(await this.setMovement(table.table_id, table.movement as MovementKind))) return false;
    }
    return waiting.length > 0 ? true : null;
  }

  /** Tables that wait for the accounting of the store and already know what to do. */
  readonly waitingAccounting = computed(() => {
    const open = (this.view()?.decisions ?? []).filter((decision) => decision.status === 'open');
    const waits = (table: ImportReviewTable, kind: ImportDecisionView['kind']): boolean =>
      open.some((decision) => decision.kind === kind && decision.table_id === table.table_id);
    return this.tables().filter((table) => !!table.movement && waits(table, 'fiscal_not_ready') && !waits(table, 'movement'));
  });

  setColumn(tableId: string, column: string, field: string | null): Promise<boolean> {
    return this.edit((id, revision) => this.api.setColumn(id, tableId, revision, column, field));
  }

  /** «No importar estas columnas». */
  async ignoreColumns(tableId: string, columns: readonly string[]): Promise<boolean> {
    for (const column of columns) {
      if (!(await this.setColumn(tableId, column, null))) return false;
    }
    return true;
  }

  decide(decision: ImportDecisionView, value: string, typed?: string): Promise<boolean> {
    return this.edit((id, revision) => this.api.decide(id, decision.id, revision, value, typed));
  }

  editRow(tableId: string, row: ImportReviewRow, cells: Record<string, string | null>): Promise<boolean> {
    let before = row;
    return this.edit(
      (id, revision) => {
        // An earlier edit of the queue may have moved this row.
        before = this.currentRow(row);
        return this.api.editRow(id, tableId, revision, before, cells);
      },
      {
        rowsOnly: true,
        done: (answer) => {
          if (answer.row) this.patchRow(tableId, answer.row);
          const written = Object.keys(cells).filter((column) => !!cells[column]?.trim());
          this.checkEmptyColumns(tableId, written, filledColumns(before).filter((column) => column in cells && !written.includes(column)));
        },
      },
    );
  }

  setExcluded(tableId: string, row: ImportReviewRow, excluded: boolean): Promise<boolean> {
    return this.edit((id, revision) => this.api.setExcluded(id, tableId, revision, row.row_ref, excluded), {
      rowsOnly: true,
      done: () => {
        const values = filledColumns(this.currentRow(row));
        this.checkEmptyColumns(tableId, excluded ? [] : values, excluded ? values : []);
      },
    });
  }

  editRows(tableId: string, change: ImportRowsBulkEdit): Promise<boolean> {
    const { set } = change;
    return this.edit((id, revision) => this.api.editRows(id, tableId, revision, change), {
      rowsOnly: true,
      done: () => {
        // Which rows left is not known here: any column may have lost all its values.
        if (!set) this.checkEmptyColumns(tableId, [], (this.allColumns()[tableId]?.columns ?? []).map(({ column }) => column), Infinity);
        else this.checkEmptyColumns(tableId, set.value.trim() ? [set.column] : [], set.value.trim() ? [] : [set.column], Infinity);
      },
    });
  }

  /** What to do with a repeated row; `null` when it was not saved. */
  async setExistingChoice(
    tableId: string,
    row: ImportReviewRow,
    choice: ImportRowChoice,
  ): Promise<ImportSetExistingChoiceResult | null> {
    let result: ImportSetExistingChoiceResult | null = null;
    const saved = await this.edit(
      (id, revision) => this.api.setExistingChoice(id, tableId, revision, row.row_ref, choice),
      {
        rowsOnly: true,
        done: (answer) => {
          result = answer;
          if (answer.row) this.patchRow(tableId, answer.row);
        },
      },
    );
    return saved ? result : null;
  }

  /** The same for all the rows of a group. */
  async setExistingChoices(
    tableId: string,
    match: ImportExistingGroup,
    choice: ImportRowChoice,
  ): Promise<ImportSetExistingChoiceResult | null> {
    let result: ImportSetExistingChoiceResult | null = null;
    const saved = await this.edit((id, revision) => this.api.setExistingChoices(id, tableId, revision, choice, match), {
      rowsOnly: true,
      done: (answer) => (result = answer),
    });
    return saved ? result : null;
  }

  // ─── By hand, document and pages (§7.6) ───────────────────────────────────

  /** Opens an empty table with its first row, ready to be written; `null` when it was not created. */
  async createTable(table: {
    target_key: ImportTargetKey;
    movement?: MovementKind;
    source_id?: number;
    page?: number;
  }): Promise<ImportManualTable | null> {
    let created: string | null = null;
    const saved = await this.edit((id, revision) => this.api.createTable(id, revision, table), {
      done: (answer) => (created = answer.table_id),
    });
    if (!saved || !created) return null;
    this.openTable(created);
    return { table_id: created, row_ref: await this.addRow(created) };
  }

  /** «Agregar fila»: it goes last, so its page opens. Answers the new row. */
  async addRow(tableId: string): Promise<string | null> {
    let added: string | null = null;
    await this.edit((id, revision) => this.api.addRows(id, tableId, revision, 1), {
      rowsOnly: true,
      done: (answer) => (added = answer.row_refs[0] ?? null),
    });
    if (added) {
      this.setFilter('all');
      const total = this.tables().find((table) => table.table_id === tableId)?.counts.total ?? 0;
      this.setPage(Math.max(1, Math.ceil(total / IMPORT_ROWS_PAGE_SIZE)));
    }
    return added;
  }

  removeRow(tableId: string, row: ImportReviewRow): Promise<boolean> {
    return this.edit((id, revision) => this.api.removeRow(id, tableId, revision, row.row_ref), {
      rowsOnly: true,
      done: () => this.checkEmptyColumns(tableId, [], filledColumns(this.currentRow(row))),
    });
  }

  setHeader(tableId: string, fields: Record<string, ImportHeaderChange>): Promise<boolean> {
    return this.edit((id, revision) => this.api.setHeader(id, tableId, revision, fields));
  }

  /** The server replaces the whole list: the adjustments in force go again with the new one. */
  async adjust(tableId: string, op: ImportLayoutOp): Promise<boolean> {
    return this.saveLayout(tableId, (ops) => importAddLayoutOp(ops, op), op.op === 'split' || op.op === 'merge' || op.op === 'parse');
  }

  /** «Volver a unir». */
  async undoSplit(tableId: string, col: number): Promise<boolean> {
    return this.saveLayout(tableId, (ops) => ops.filter((op) => !(op.op === 'split' && op.col === col)), true);
  }

  setRelation(
    tableId: string,
    relation: { column: string; to_target: ImportRelationTarget | null; to_field?: string },
  ): Promise<boolean> {
    return this.edit((id, revision) => this.api.setRelation(id, tableId, revision, relation));
  }

  /** «18 coinciden · 6 nuevas» of a relation still not saved. */
  relationCounts(tableId: string, relation: { column: string; to_target: ImportRelationTarget; to_field: string }): Observable<ImportRelationCounts> {
    return this.api.relationPreview(this.view()?.public_id ?? '', tableId, relation);
  }

  /** Corrections that would go with those pages, or with «Seguir sin IA», once the edits on their way are saved. */
  async editsLost(asked?: readonly ImportPagesOfSource[]): Promise<number | null> {
    await this.queue;
    return this.run.editsLost(asked);
  }

  /** Rows that left with the pages; `null` when it was not saved. */
  async excludePages(sourceId: number, pages: readonly number[]): Promise<number | null> {
    let removed = 0;
    const saved = await this.edit((id, revision) => this.api.excludePages(id, sourceId, revision, pages), {
      done: (answer) => (removed = answer.rows_removed),
    });
    return saved ? removed : null;
  }

  readPage(sourceId: number, page: number): Observable<ImportPageContent> {
    return this.api.page(this.view()?.public_id ?? '', sourceId, page);
  }

  /**
   * The pages the rows of a table were read from (not one with another table
   * in between, nor a row added by hand), without the ones left out or written
   * by hand: those are not read again. `null` when they could not be known:
   * half of them is never asked for as if they were all.
   */
  async tablePages(tableId: string, fallback: number): Promise<number[] | null> {
    const id = this.view()?.public_id ?? '';
    const sourceId = this.tables().find((table) => table.table_id === tableId)?.source_id;
    const fixed = new Set(this.view()?.sources.find((source) => source.source_id === sourceId)?.pages_not_rereadable);
    const found = new Set<number>();
    let first: number | null = null;
    try {
      for (let page = 1, last = 1; page <= last; page++) {
        const { rows, total } = await firstValueFrom(this.api.rows(id, tableId, { page, page_size: PAGES_ROWS }));
        last = Math.ceil(total / PAGES_ROWS);
        for (const { row_ref } of rows) {
          const from = importRowPage(row_ref);
          first ??= from;
          if (from !== null && READ_ROW.test(row_ref)) found.add(from);
        }
        // Past the limit the server refuses the reading: the rest is not needed to say so.
        if ([...found].filter((n) => !fixed.has(n)).length > IMPORT_LIMITS.maxAiPagesPerRun) break;
      }
    } catch {
      return null;
    }
    const pages = found.size > 0 ? [...found].sort((a, b) => a - b) : [first ?? fallback];
    return pages.filter((page) => !fixed.has(page));
  }

  /** What reading those pages again costs; nothing is spent. */
  async previewReread(scope: ImportRereadScope): Promise<ImportRereadAnswer> {
    await this.queue;
    const view = this.view();
    const { reread } = IMPORT_REVIEW_COPY;
    if (!view || this.readOnly()) return { refused: reread.error };
    try {
      return { preview: await firstValueFrom(this.api.previewReread(view.public_id, view.revision, scope)) };
    } catch (error) {
      const { errorCode, devMessage, details } = parseApiError(error);
      if (errorCode === 'IMPORT_RUN_REVISION_CONFLICT') this.conflict.set(true);
      if (errorCode === 'IMPORT_AI_QUOTA_STILL_PAUSED') return { refused: reread.noBalance };
      if (errorCode === 'IMPORT_AI_RANGE_INVALID') {
        return { refused: details?.reason === 'over_limit' ? reread.overLimit(IMPORT_LIMITS.maxAiPagesPerRun) : reread.nothing };
      }
      return { refused: (error as { status?: number })?.status === 409 && devMessage ? devMessage : reread.error };
    }
  }

  /** The person accepted: this one spends the balance and the import goes back to «Analizando». */
  confirmReread(scope: ImportRereadScope): Promise<boolean> {
    return this.edit((id, revision) => this.api.confirmReread(id, revision, scope));
  }

  /** «Registrar en Documentos recibidos» and «Reintentar». */
  async registerDocument(tableId: string): Promise<void> {
    const view = this.view();
    if (!view || this.readOnly() || this.registering()) return;
    this.registering.set(tableId);
    try {
      this.run.adoptView(await firstValueFrom(this.api.registerDocument(view.public_id, tableId)));
    } catch (error) {
      this.onEditError(error);
    } finally {
      this.registering.set(null);
      // Also after a failure: the reason comes in the table.
      await this.run.refresh();
    }
  }

  async extend(): Promise<void> {
    const view = this.view();
    if (!view) return;
    try {
      await firstValueFrom(this.api.extend(view.public_id));
      this.toast.success(IMPORT_REVIEW_COPY.extended);
      await this.run.refresh();
    } catch {
      this.toast.error(IMPORT_REVIEW_COPY.extendError);
    }
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  private edit<T extends { revision: number }>(
    call: (publicId: string, revision: number) => Observable<T>,
    options: { rowsOnly?: boolean; done?: (answer: T) => void } = {},
  ): Promise<boolean> {
    const publicId = this.view()?.public_id;
    if (!publicId || this.readOnly()) return Promise.resolve(false);
    this.savingSig.update((n) => n + 1);
    const step = this.queue.then(async () => {
      const view = this.view();
      // Behind a conflict every revision is old: nothing else is sent until «Ver cambios».
      if (!view || view.public_id !== publicId || this.conflict()) return false;
      try {
        const answer = await firstValueFrom(call(publicId, view.revision));
        options.done?.(answer);
        if (!options.rowsOnly) this.columnsStamp.update((stamp) => stamp + 1);
        this.run.adoptRevision(publicId, answer.revision);
        await this.run.refresh();
        return true;
      } catch (error) {
        this.onEditError(error);
        return false;
      }
    });
    this.queue = step;
    return step.finally(() => this.savingSig.update((n) => n - 1));
  }

  /**
   * The list goes whole, so it starts from the one the server has when its
   * turn comes: with an adjustment before it still on its way, its columns are
   * asked again. `placed`: the adjustment names columns by their place, which
   * is another one once two columns before were joined.
   */
  private async saveLayout(tableId: string, change: (ops: ImportLayoutOp[]) => ImportLayoutOp[], placed: boolean): Promise<boolean> {
    const seen = joinsOf(this.allColumns()[tableId]?.layout_ops);
    let lost = 0;
    const saved = await this.edit(
      (id, revision) => {
        const known = this.columnsLoaded.get(tableId) === this.columnsStamp() ? this.allColumns()[tableId] : undefined;
        return (known ? of(known) : this.api.columns(id, tableId)).pipe(
          map((columns) => columns.layout_ops ?? []),
          switchMap((ops) =>
            placed && joinsOf(ops) !== seen
              ? throwError(() => COLUMNS_MOVED)
              : this.api.setLayout(id, tableId, revision, change(ops)),
          ),
        );
      },
      { done: (answer) => (lost = answer.edits_lost) },
    );
    if (saved && lost > 0) this.toast.info(IMPORT_REVIEW_COPY.layout.editsLost(lost));
    return saved;
  }

  /**
   * «Viene vacía en todas las filas» is worked out by the server over the whole
   * table. Its columns are asked again only if the edit gave a value to one it
   * says is empty (`filled`), or if a column nobody assigned may have none left:
   * the edits since then took (`cleared`, `times` each) as many as the `samples`
   * it came with, one per row. Any other edit of a row leaves them as they are.
   */
  private checkEmptyColumns(tableId: string, filled: readonly string[], cleared: readonly string[], times = 1): void {
    const gone = this.clearedSince.get(tableId) ?? new Map<string, number>();
    for (const column of cleared) gone.set(column, (gone.get(column) ?? 0) + times);
    this.clearedSince.set(tableId, gone);
    const table = this.tables().find((entry) => entry.table_id === tableId);
    if (!table || importReplacedRows(table) === 0) return;
    const changes = (this.allColumns()[tableId]?.columns ?? []).some(({ column, field, decided_by, empty_of, samples }) =>
      empty_of
        ? filled.includes(column)
        : !field && decided_by !== 'user' && (gone.get(column) ?? 0) >= Math.max(1, samples.length),
    );
    if (changes) this.emptyStamps.update((stamps) => ({ ...stamps, [tableId]: (stamps[tableId] ?? 0) + 1 }));
  }

  /** The row as the edits before this one left it, not as it was when the person pressed. */
  private currentRow(row: ImportReviewRow): ImportReviewRow {
    return this.rowsSig()?.rows.find((entry) => entry.row_ref === row.row_ref) ?? row;
  }

  private accountOf(cells: readonly ImportReviewCell[], field: string | null): { code: string; name: string } | null {
    const columns = this.columns()?.columns ?? [];
    const valueOf = (key: string | null): string => {
      const column = columns.find((entry) => entry.field === key)?.column;
      return cells.find((cell) => cell.column === column)?.value.trim() ?? '';
    };
    const code = valueOf(field);
    return code ? { code, name: valueOf('account_name') } : null;
  }

  private onEditError(error: unknown): void {
    this.refusedSig.update((n) => n + 1);
    if (error === COLUMNS_MOVED) {
      this.toast.info(IMPORT_REVIEW_COPY.layout.columnsMoved);
      return;
    }
    const { errorCode, devMessage, details } = parseApiError(error);
    if (errorCode === 'IMPORT_RUN_REVISION_CONFLICT') {
      this.conflict.set(true);
      return;
    }
    // What the importer refuses comes with its reason and what to do.
    const explained =
      !!devMessage &&
      (errorCode === 'IMPORT_ROW_INVALID' ||
        (error as { status?: number })?.status === 409 ||
        // «No tienes permiso para actualizar Productos.»: only the importer names its module.
        (errorCode === 'SYS_FORBIDDEN_001' && !!details?.target));
    this.toast.error(explained ? devMessage : IMPORT_REVIEW_COPY.saveError);
  }

  private patchRow(tableId: string, row: ImportReviewRow): void {
    const page = this.rowsSig();
    if (page?.table_id !== tableId) return;
    this.rowsSig.set({ ...page, rows: page.rows.map((entry) => (entry.row_ref === row.row_ref ? row : entry)) });
  }

  private async readRows(): Promise<void> {
    const view = this.view();
    const table = this.table();
    if (!view || !table?.target) return;
    const request = ++this.rowsRequest;
    const key = this.rowsKey();
    this.rowsLoading.set(true);
    try {
      const page = await firstValueFrom(
        this.api.rows(view.public_id, table.table_id, {
          ...importFilterQuery(this.filter(), table),
          page: this.page(),
          page_size: IMPORT_ROWS_PAGE_SIZE,
        }),
      );
      if (request !== this.rowsRequest) return;
      this.pageFailed.set(false);
      const last = Math.max(1, Math.ceil(page.total / IMPORT_ROWS_PAGE_SIZE));
      // The last rows of the page left with their filter.
      if (this.page() > last) this.pageSig.set(last);
      else {
        this.rowsReadKey.set(key);
        this.rowsSig.set(page);
      }
    } catch (error) {
      if (request === this.rowsRequest) this.pageFailed.set(true);
      this.noteRefused(table.table_id, error);
    } finally {
      if (request === this.rowsRequest) this.rowsLoading.set(false);
    }
  }

  private noteRefused(tableId: string, error: unknown): void {
    const { errorCode, devMessage } = parseApiError(error);
    if (errorCode === 'SYS_FORBIDDEN_001' && devMessage) this.refusedTables.update((all) => ({ ...all, [tableId]: devMessage }));
  }

  private async readColumns(): Promise<void> {
    const view = this.view();
    if (!view) return;
    const stamp = this.columnsStamp();
    // With «Reemplazar» the server also says which columns come empty.
    const emptyStamps = this.emptyStamps();
    const markOf = (table: ImportReviewTable): string =>
      `${stamp}|${importReplacedRows(table) > 0}|${emptyStamps[table.table_id] ?? 0}`;
    await Promise.all(
      this.tables()
        .filter((table) => table.target && this.columnsRead.get(table.table_id) !== markOf(table))
        .map(async (table) => {
          const { table_id } = table;
          const mark = markOf(table);
          this.columnsRead.set(table_id, mark);
          // The answer already comes without what was taken away until now.
          this.clearedSince.delete(table_id);
          try {
            const columns = await firstValueFrom(this.api.columns(view.public_id, table_id));
            if (this.columnsRead.get(table_id) === mark) {
              this.columnsLoaded.set(table_id, stamp);
              this.columnsSig.update((all) => ({ ...all, [table_id]: columns }));
              this.columnsFailed.update((all) => ({ ...all, [table_id]: false }));
              // An edit saved while they were on their way may have taken the last value.
              this.checkEmptyColumns(table_id, [], []);
            }
          } catch (error) {
            // Without its columns the table cannot be read: the rows say so and offer to retry.
            this.columnsRead.delete(table_id);
            this.columnsFailed.update((all) => ({ ...all, [table_id]: true }));
            this.noteRefused(table_id, error);
          }
        }),
    );
  }
}
