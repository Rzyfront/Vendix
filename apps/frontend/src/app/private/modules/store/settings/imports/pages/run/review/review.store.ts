import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { type Observable, firstValueFrom } from 'rxjs';

import { parseApiError } from '../../../../../../../../core/utils/parse-api-error';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import type {
  ImportDecisionView,
  ImportRowChoice,
  ImportSetExistingChoiceResult,
  ImportTargetKey,
  MovementKind,
} from '../../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVIEW_COPY } from '../../../constants/copy/review';
import {
  type ImportExistingGroup,
  ImportReviewApi,
  type ImportReviewColumns,
  type ImportReviewRow,
  type ImportReviewTable,
  type ImportReviewView,
  type ImportRowsBulkEdit,
  type ImportRowsPage,
} from '../../../services/review.api';
import { isForeignImport } from '../../../state/import-run-screen';
import { ImportRunStore } from '../../../state/import-run.store';
import { type ImportRowFilter, importFilterQuery, importRowFilters, importTableStaysOut } from './review-model';

export const IMPORT_ROWS_PAGE_SIZE = 50;

/** One reason of the rows with an error on screen. */
export interface ImportErrorGroup {
  key: string;
  code: string;
  message: string;
  field: string | null;
  /** Column of `field`; `null` when the file does not bring it. */
  column: string | null;
  label: string;
  /** `null` when there are more pages: it is not known here. */
  count: number | null;
}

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

  /** Tables with their own tab: what loads and what still has to be told what it is. */
  readonly tables = computed<ImportReviewTable[]>(() =>
    (this.view()?.tables ?? []).filter((table) => !importTableStaysOut(table)),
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
  /** Edits the server refused: a selector that shows one goes back to what is saved. */
  private readonly refusedSig = signal(0);
  readonly refused = this.refusedSig.asReadonly();
  /** Spoken once by the `role="status"` region of the screen. */
  readonly announcement = signal('');

  /**
   * With «Con error»: each reason and the column it is about. The same reason
   * («Falta…») serves several columns, so there is a number only when every
   * row with an error is on this page and the count is exact.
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
        const key = `${issue.code}|${issue.field ?? ''}`;
        if (issue.severity !== 'error' || seen.has(key)) continue;
        seen.add(key);
        const known = groups.get(key);
        if (known) {
          if (known.count !== null) known.count += 1;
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
          count: whole ? 1 : null,
        });
      }
    }
    return [...groups.values()];
  });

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
          ...importFilterQuery(this.filter()),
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
        this.rowsSig.set(page);
      }
    } catch {
      if (request === this.rowsRequest) this.rowsFailed.set(true);
    } finally {
      if (request === this.rowsRequest) this.rowsLoading.set(false);
    }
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
