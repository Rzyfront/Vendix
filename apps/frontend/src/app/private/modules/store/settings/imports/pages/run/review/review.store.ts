import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { type Observable, firstValueFrom } from 'rxjs';

import { parseApiError } from '../../../../../../../../core/utils/parse-api-error';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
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
  type ImportRereadPreview,
  type ImportRereadScope,
  ImportReviewApi,
  type ImportReviewColumns,
  type ImportReviewRow,
  type ImportReviewTable,
  type ImportReviewView,
  type ImportRowsBulkEdit,
  type ImportRowsPage,
} from '../../../services/review.api';
import { isForeignImport } from '../../../state/import-run-screen';
import { type ImportManualTable, ImportRunStore } from '../../../state/import-run.store';
import { importAddLayoutOp } from './layout-ops';
import { type ImportRowFilter, importFilterQuery, importRowFilters, importRowPage, importTableStaysOut } from './review-model';

export const IMPORT_ROWS_PAGE_SIZE = 50;

/** Reasons whose rows are counted in the other pages. */
const COUNTED_GROUPS = 10;
/** Rows asked at a time to find the last one read from a page. */
const LAST_ROWS = 200;
/** `<file>:p<page>:f<row>`; one added by hand to the table of a page is `<file>:p<page>:<n>`. */
const READ_ROW = /:p\d+(?::t\d+)?:f\d+$/;

/** One reason of the rows with an error on screen. */
export interface ImportErrorGroup {
  key: string;
  code: string;
  message: string;
  field: string | null;
  /** Column of `field`; `null` when the file does not bring it. */
  column: string | null;
  label: string;
  /** `null` while the server has not counted the rows of the other pages. */
  count: number | null;
  /** An account nobody has yet: the code and the name the rows bring. */
  account?: { code: string; name: string };
}

/** What reading again answered, or why it cannot be done. */
export type ImportRereadAnswer = { preview: ImportRereadPreview } | { refused: string };

/** The account of a row is not in the chart (u3-10). */
const ACCOUNT_MISSING = 'account_missing';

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
    return table?.target ? importRowFilters(table) : [];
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
  readonly rowsFailed = signal(false);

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
   * With «Con error»: each reason and the column it is about. The same reason
   * («Falta…») serves several columns. The rows of this page are counted here
   * when they are all; the server counts the ones of the other pages.
   */
  readonly errorGroups = computed<ImportErrorGroup[]>(() => {
    const page = this.rows();
    if (this.filter() !== 'error' || !page) return [];
    const whole = page.total <= page.rows.length;
    const columns = this.columns();
    const groups = new Map<string, ImportErrorGroup>();
    for (const row of page.rows) {
      const seen = new Set<string>();
      for (const issue of row.issues) {
        // Each account is solved on its own: one value does not serve them all.
        const account = issue.code === ACCOUNT_MISSING ? this.accountOf(row, issue.field ?? null) : null;
        const key = `${issue.code}|${issue.field ?? ''}${account ? `|${account.code}` : ''}`;
        if (issue.severity !== 'error' || seen.has(key)) continue;
        seen.add(key);
        const known = groups.get(key);
        if (known) {
          if (whole && known.count !== null) known.count += 1;
          continue;
        }
        const column = issue.field
          ? [...(columns?.columns ?? []), ...(columns?.derived_columns ?? [])].find((entry) => entry.field === issue.field)
          : undefined;
        groups.set(key, {
          key,
          code: issue.code,
          message: issue.message,
          field: issue.field ?? null,
          column: column?.column ?? null,
          label: columns?.fields.find((field) => field.key === issue.field)?.label ?? column?.header ?? '',
          count: whole ? 1 : (this.groupCounts()[key] ?? null),
          ...(account ? { account } : {}),
        });
      }
    }
    return [...groups.values()];
  });

  /** Rows of each reason in the whole table, by the key of its group. */
  private readonly groupCounts = signal<Readonly<Record<string, number>>>({});

  private queue: Promise<unknown> = Promise.resolve();
  private rowsRequest = 0;
  /** Grows when the columns of the tables may have changed; editing a row does not. */
  private readonly columnsStamp = signal(0);
  private readonly columnsRead = new Map<string, number>();

  private readonly rowsKey = computed(() => {
    const view = this.view();
    const table = this.table();
    if (!view || !table?.target) return null;
    return JSON.stringify([view.public_id, table.table_id, view.revision, this.filter(), this.page()]);
  });
  private readonly columnsKey = computed(() => {
    const ids = this.tables()
      .filter((table) => table.target)
      .map((table) => table.table_id);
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
    if (this.table()?.table_id === tableId) return;
    this.wantedTable.set(tableId);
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
    return this.edit(
      (id, revision) => {
        // An earlier edit of the queue may have moved this row.
        const current = this.rowsSig()?.rows.find((entry) => entry.row_ref === row.row_ref) ?? row;
        return this.api.editRow(id, tableId, revision, current, cells);
      },
      { rowsOnly: true, done: (answer) => answer.row && this.patchRow(tableId, answer.row) },
    );
  }

  setExcluded(tableId: string, row: ImportReviewRow, excluded: boolean): Promise<boolean> {
    return this.edit((id, revision) => this.api.setExcluded(id, tableId, revision, row.row_ref, excluded), {
      rowsOnly: true,
    });
  }

  editRows(tableId: string, change: ImportRowsBulkEdit): Promise<boolean> {
    return this.edit((id, revision) => this.api.editRows(id, tableId, revision, change), { rowsOnly: true });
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
    return this.edit((id, revision) => this.api.removeRow(id, tableId, revision, row.row_ref), { rowsOnly: true });
  }

  setHeader(tableId: string, fields: Record<string, ImportHeaderChange>): Promise<boolean> {
    return this.edit((id, revision) => this.api.setHeader(id, tableId, revision, fields));
  }

  /** The server replaces the whole list: the adjustments in force go again with the new one. */
  async adjust(tableId: string, op: ImportLayoutOp): Promise<boolean> {
    return this.saveLayout(tableId, (ops) => importAddLayoutOp(ops, op));
  }

  /** «Volver a unir». */
  async undoSplit(tableId: string, col: number): Promise<boolean> {
    return this.saveLayout(tableId, (ops) => ops.filter((op) => !(op.op === 'split' && op.col === col)));
  }

  setRelation(
    tableId: string,
    relation: { column: string; to_target: ImportRelationTarget | null; to_field?: string },
  ): Promise<boolean> {
    return this.edit((id, revision) => this.api.setRelation(id, tableId, revision, relation));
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
   * Every page the rows of a table were read from, by its first and its last
   * row that was read (not one added by hand), without the ones left out or
   * written by hand: those are not read again.
   */
  async tablePages(tableId: string, fallback: number): Promise<number[]> {
    const id = this.view()?.public_id;
    const sourceId = this.tables().find((table) => table.table_id === tableId)?.source_id;
    const fixed = new Set(this.view()?.sources.find((source) => source.source_id === sourceId)?.pages_not_rereadable);
    const at = async (page: number, page_size: number): Promise<ImportRowsPage> =>
      firstValueFrom(this.api.rows(id ?? '', tableId, { page, page_size }));
    try {
      const first = await at(1, 1);
      const start = importRowPage(first.rows[0]?.row_ref ?? '');
      const from = start ?? fallback;
      let last: number | null = null;
      // The rows added by hand go last: from the end, until one that was read.
      for (let page = start === null ? 0 : Math.ceil(first.total / LAST_ROWS); page > 0 && last === null; page--) {
        const { rows } = await at(page, LAST_ROWS);
        last = rows.reduce<number | null>((found, { row_ref }) => (READ_ROW.test(row_ref) ? importRowPage(row_ref) : found), null);
      }
      const to = Math.max(from, last ?? from);
      return Array.from({ length: to - from + 1 }, (_, index) => from + index).filter((page) => !fixed.has(page));
    } catch {
      return [fallback].filter((page) => !fixed.has(page));
    }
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
      const { errorCode, devMessage } = parseApiError(error);
      if (errorCode === 'IMPORT_RUN_REVISION_CONFLICT') this.conflict.set(true);
      if (errorCode === 'IMPORT_AI_QUOTA_STILL_PAUSED') return { refused: reread.noBalance };
      if (errorCode === 'IMPORT_AI_RANGE_INVALID') return { refused: reread.nothing };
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

  private async saveLayout(tableId: string, change: (ops: ImportLayoutOp[]) => ImportLayoutOp[]): Promise<boolean> {
    let lost = 0;
    const saved = await this.edit(
      (id, revision) => this.api.setLayout(id, tableId, revision, change(this.allColumns()[tableId]?.layout_ops ?? [])),
      { done: (answer) => (lost = answer.edits_lost) },
    );
    if (saved && lost > 0) this.toast.info(IMPORT_REVIEW_COPY.layout.editsLost(lost));
    return saved;
  }

  private accountOf(row: ImportReviewRow, field: string | null): { code: string; name: string } | null {
    const columns = this.columns()?.columns ?? [];
    const valueOf = (key: string | null): string => {
      const column = columns.find((entry) => entry.field === key)?.column;
      return row.cells.find((cell) => cell.column === column)?.value.trim() ?? '';
    };
    const code = valueOf(field);
    return code ? { code, name: valueOf('account_name') } : null;
  }

  private onEditError(error: unknown): void {
    this.refusedSig.update((n) => n + 1);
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
      this.rowsFailed.set(false);
      const last = Math.max(1, Math.ceil(page.total / IMPORT_ROWS_PAGE_SIZE));
      // The last rows of the page left with their filter.
      if (this.page() > last) this.pageSig.set(last);
      else {
        this.rowsReadKey.set(key);
        if (this.rowsSig()?.table_id !== page.table_id) this.groupCounts.set({});
        this.rowsSig.set(page);
        void this.countGroups(page, request);
      }
    } catch {
      if (request === this.rowsRequest) this.rowsFailed.set(true);
    } finally {
      if (request === this.rowsRequest) this.rowsLoading.set(false);
    }
  }

  /** «Poner el mismo valor a las 212»: the bulk edit reaches every page, so its number does too. */
  private async countGroups(page: ImportRowsPage, request: number): Promise<void> {
    const id = this.view()?.public_id;
    if (!id || page.total <= page.rows.length) return;
    const groups = this.errorGroups().slice(0, COUNTED_GROUPS);
    const counts = await Promise.all(
      groups.map(async (group): Promise<[string, number] | null> => {
        try {
          const { total } = await firstValueFrom(
            this.api.rows(id, page.table_id, {
              error_code: group.code,
              ...(group.field ? { error_field: group.field } : {}),
              ...(group.account ? { error_message: group.message } : {}),
              page: 1,
              page_size: 1,
            }),
          );
          return [group.key, total];
        } catch {
          // Without its number, the reason and its actions stay.
          return null;
        }
      }),
    );
    if (request !== this.rowsRequest) return;
    this.groupCounts.set(Object.fromEntries(counts.filter((entry): entry is [string, number] => entry !== null)));
  }

  private async readColumns(): Promise<void> {
    const view = this.view();
    if (!view) return;
    const stamp = this.columnsStamp();
    await Promise.all(
      this.tables()
        .filter((table) => table.target && this.columnsRead.get(table.table_id) !== stamp)
        .map(async ({ table_id }) => {
          this.columnsRead.set(table_id, stamp);
          try {
            const columns = await firstValueFrom(this.api.columns(view.public_id, table_id));
            if (this.columnsRead.get(table_id) === stamp) {
              this.columnsSig.update((all) => ({ ...all, [table_id]: columns }));
            }
          } catch {
            // Without its columns the table cannot be read: the rows say so and offer to retry.
            this.columnsRead.delete(table_id);
            if (this.table()?.table_id === table_id) this.rowsFailed.set(true);
          }
        }),
    );
  }
}
