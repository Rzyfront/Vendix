import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  TemplateRef,
  afterNextRender,
  computed,
  contentChild,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';

import { BadgeComponent } from '../../../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { PaginationComponent } from '../../../../../../../shared/components/pagination/pagination.component';
import type { ImportTargetKey } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import type { ImportReviewColumns, ImportReviewRow, ImportRowsPage } from '../../services/review.api';
import { ImportExistingMatchComponent } from '../import-existing-match/import-existing-match.component';
import { ImportRowFormComponent } from './import-row-form.component';
import {
  IMPORT_WIDE_SCREEN,
  type ImportCellsEdit,
  type ImportEditorCell,
  type ImportEditorRow,
  importCardCells,
  importEditorColumns,
  importEditorRow,
  injectImportFigures,
} from './table-editor-model';

interface EditingCell {
  row_ref: string;
  column: string;
  value: string;
}

/**
 * Rows of a table, fixed in place (ODD §14.4, §14.8): a grid with one cell in
 * the tab order from 1024 px on, one card per row below. Paged by the server;
 * every edit goes out and the counts come back from there.
 *
 * The choice of each repeated row comes in `<ng-template #rowChoice let-row>`
 * and the one for all of them in `[choiceForAll]`, above the rows (u6-18).
 *
 * u5-03 adds the confidence of a cell next to its `note` (`table-editor-model.ts`)
 * and the page of the document beside the grid (`review-step.component.ts`).
 */
@Component({
  selector: 'app-import-table-editor',
  standalone: true,
  imports: [
    BadgeComponent,
    ButtonComponent,
    IconComponent,
    ImportExistingMatchComponent,
    ImportRowFormComponent,
    PaginationComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <ng-content select="[choiceForAll]" />
    @if (wide()) {
      <p class="sr-only" [id]="helpId">{{ copy.gridHelp }}</p>
      <div class="rows overflow-auto border-y border-border">
        <table
          role="grid"
          class="min-w-full border-collapse text-sm"
          aria-keyshortcuts="Alt+ArrowDown"
          [attr.aria-label]="copy.tableLabel(label())"
          [attr.aria-describedby]="helpId"
          [attr.aria-rowcount]="page().total + 1"
          [attr.aria-colcount]="colCount()"
          [attr.aria-busy]="busy()"
          (keydown)="onKeydown($event)"
          (focusin)="onFocusIn($event)"
          (focusout)="onFocusOut($event)"
        >
          <thead>
            <tr aria-rowindex="1" class="text-left align-top">
              <th scope="col" class="w-px px-3 py-2 text-xs font-semibold text-text-secondary" aria-colindex="1" data-r="0" data-c="0" [attr.tabindex]="tabindexOf(0, 0)">
                {{ copy.rowNumber }}
              </th>
              @for (column of columns(); track column.ref; let c = $index) {
                <th scope="col" class="px-3 py-2" [attr.aria-colindex]="c + 2">
                  <button
                    type="button"
                    class="flex w-full flex-col rounded-md text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                    [class]="column.kind === 'text' ? 'items-start text-left' : 'items-end text-right'"
                    data-r="0"
                    [attr.data-c]="c + 1"
                    [attr.data-column]="column.ref"
                    [attr.tabindex]="tabindexOf(0, c + 1)"
                    (click)="openColumns.emit(column.ref)"
                  >
                    <span class="flex items-center gap-1 whitespace-nowrap font-semibold text-text-primary">
                      @if (undecided().has(column.ref)) {
                        <app-icon name="alert-triangle" [size]="12" class="text-warning" aria-hidden="true" />
                      }
                      {{ column.label }}
                    </span>
                    @if (undecided().has(column.ref)) {
                      <span class="whitespace-nowrap text-text-secondary">{{ copy.undecidedColumn }}</span>
                    } @else if (column.header) {
                      <span class="whitespace-nowrap text-text-secondary">← «{{ column.header }}»</span>
                    }
                  </button>
                </th>
              }
              <th scope="col" class="px-3 py-2 text-xs font-semibold text-text-secondary" data-r="0" [attr.aria-colindex]="columns().length + 2" [attr.data-c]="columns().length + 1" [attr.tabindex]="tabindexOf(0, columns().length + 1)">
                {{ copy.whatToDo }}
              </th>
              @if (!readOnly()) {
                <th scope="col" class="w-px px-3 py-2 text-xs font-semibold text-text-secondary" data-r="0" [attr.aria-colindex]="columns().length + 3" [attr.data-c]="columns().length + 2" [attr.tabindex]="tabindexOf(0, columns().length + 2)">
                  <span class="sr-only">{{ copy.rowActions }}</span>
                </th>
              }
            </tr>
          </thead>
          <tbody>
            @for (line of lines(); track line.row.row_ref; let r = $index) {
              <tr
                class="border-b border-border align-top transition-colors last:border-b-0"
                [class]="rowClass(line)"
                [attr.aria-rowindex]="firstRow() + r + 1"
                [attr.data-row]="line.row.row_ref"
              >
                <th scope="row" class="px-3 py-3 text-xs font-normal tabular-nums text-text-secondary" aria-colindex="1" data-c="0" [attr.data-r]="r + 1" [attr.tabindex]="tabindexOf(r + 1, 0)">
                  {{ line.row.row_number }}
                </th>
                @for (cell of line.cells; track cell.column.ref; let c = $index) {
                  <td
                    class="max-w-xs px-3 py-3 text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/25"
                    [class]="cellClass(line, cell)"
                    [attr.aria-colindex]="c + 2"
                    [attr.data-r]="r + 1"
                    [attr.data-c]="c + 1"
                    [attr.tabindex]="tabindexOf(r + 1, c + 1)"
                    [attr.aria-invalid]="cell.error ? 'true' : null"
                    [attr.aria-describedby]="cell.error || cell.note ? noteId(r, c) : null"
                    [attr.aria-readonly]="editable(line, cell) ? null : 'true'"
                    (dblclick)="startEdit(line, cell)"
                  >
                    @if (isEditing(line, cell)) {
                      <input
                        type="text"
                        class="w-full min-w-32 rounded-md border border-primary/25 bg-surface px-2 py-1 text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                        data-editor
                        [value]="editing()?.value"
                        [attr.aria-label]="copy.editCell(cell.column.label, line.row.row_number)"
                        [attr.aria-invalid]="cell.error ? 'true' : null"
                        [attr.aria-describedby]="cell.error ? noteId(r, c) : null"
                        (input)="onInput($event)"
                        (blur)="commit(false)"
                      />
                    } @else {
                      <span
                        class="break-words"
                        [class]="cell.error ? 'inline-block rounded-md border border-error bg-surface px-2 py-0.5 font-semibold text-error' : 'block'"
                      >
                        @if (cell.before !== null && cell.before !== cell.value) {
                          <span class="sr-only">{{ copy.match.beforeLabel }} </span>
                          <span class="text-text-secondary line-through">{{ showBefore(cell) || copy.match.empty }}</span>
                          <span aria-hidden="true"> → </span>
                          <span class="sr-only">, {{ copy.match.afterLabel }} </span>
                        }
                        @if (cell.value) {
                          {{ show(cell) }}
                        } @else {
                          <span [class]="cell.error ? '' : 'text-text-secondary'">{{ copy.emptyCell }}</span>
                        }
                      </span>
                    }
                    @if (cell.error || cell.note) {
                      <span
                        class="mt-1 block text-xs"
                        [class]="cell.error ? 'text-error' : 'text-text-secondary'"
                        [id]="noteId(r, c)"
                      >
                        <app-icon
                          class="mr-1 inline-block align-[-0.125em]"
                          [name]="cell.error ? 'alert-circle' : 'info'"
                          [size]="12"
                          aria-hidden="true"
                        />
                        {{ cell.error ?? cell.note }}
                      </span>
                    }
                  </td>
                }
                <td
                  class="min-w-32 max-w-sm px-3 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/25"
                  data-choice
                  [attr.aria-colindex]="columns().length + 2"
                  [attr.data-r]="r + 1"
                  [attr.data-c]="columns().length + 1"
                  [attr.tabindex]="tabindexOf(r + 1, columns().length + 1)"
                >
                  <div class="flex flex-col items-start gap-1">
                    <app-badge size="sm" [variant]="line.badge.tone">{{ line.badge.label }}</app-badge>
                    <app-import-existing-match
                      [row]="line.row"
                      [target]="target()"
                      [fields]="fields()"
                      [figures]="figures"
                      [linkTabindex]="-1"
                      [choice]="rowChoice() ?? null"
                    />
                    @for (issue of line.issues; track $index) {
                      <p class="text-xs" [class]="issue.severity === 'error' ? 'text-error' : 'text-text-secondary'">
                        {{ issue.message }}
                      </p>
                    }
                  </div>
                </td>
                @if (!readOnly()) {
                  <td class="px-3 py-2" [attr.aria-colindex]="columns().length + 3">
                    <button
                      type="button"
                      class="inline-flex h-8 w-8 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-primary/10 hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                      [attr.title]="line.row.excluded ? copy.include : copy.exclude"
                      [attr.data-r]="r + 1"
                      [attr.data-c]="columns().length + 2"
                      [attr.tabindex]="tabindexOf(r + 1, columns().length + 2)"
                      [attr.aria-label]="line.row.excluded ? copy.includeRow(line.name) : copy.excludeRow(line.name)"
                      (click)="toggleExcluded(line.row)"
                    >
                      <app-icon [name]="line.row.excluded ? 'rotate-ccw' : 'eye-off'" [size]="16" aria-hidden="true" />
                    </button>
                  </td>
                }
              </tr>
            }
          </tbody>
        </table>
      </div>
    } @else {
      <div role="list" class="flex flex-col gap-2 px-3 pb-3 md:px-4" [attr.aria-label]="copy.tableLabel(label())" [attr.aria-busy]="busy()">
        @for (line of lines(); track line.row.row_ref) {
          <div
            role="listitem"
            class="flex flex-col gap-2 rounded-xl border p-3"
            [class]="line.row.action === 'error' && !line.row.excluded ? 'border-error/25 bg-error/5' : 'border-border ' + rowClass(line)"
            [attr.data-row]="line.row.row_ref"
          >
            <div class="flex items-start justify-between gap-2">
              <p class="min-w-0 break-words text-sm font-semibold text-text-primary">{{ line.name }}</p>
              <app-badge size="sm" [variant]="line.badge.tone">{{ line.badge.label }}</app-badge>
            </div>
            <dl class="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              @for (cell of cardCells(line); track cell.column.ref) {
                <div [class.w-full]="!!cell.error || !!cell.note || cell.before !== null">
                  <dt class="inline text-text-secondary">{{ cell.column.label }}:</dt>
                  <dd class="inline break-words font-medium tabular-nums text-text-primary">
                    @if (cell.before !== null && cell.before !== cell.value) {
                      <span class="sr-only">{{ copy.match.beforeLabel }} </span>
                      <span class="text-text-secondary line-through">{{ showBefore(cell) || copy.match.empty }}</span>
                      <span aria-hidden="true"> → </span>
                      <span class="sr-only">, {{ copy.match.afterLabel }} </span>
                    }
                    {{ show(cell) || copy.emptyCell }}
                    @if (cell.error || cell.note) {
                      <span class="block text-xs font-normal" [class]="cell.error ? 'text-error' : 'text-text-secondary'">{{
                        cell.error ?? cell.note
                      }}</span>
                    }
                  </dd>
                </div>
              }
            </dl>
            <app-import-existing-match
              [row]="line.row"
              [target]="target()"
              [fields]="fields()"
              [figures]="figures"
              [choice]="rowChoice() ?? null"
            />
            @for (issue of line.issues; track $index) {
              <p class="text-xs" [class]="issue.severity === 'error' ? 'text-error' : 'text-text-secondary'">
                {{ issue.message }}
              </p>
            }
            <div class="flex flex-wrap justify-end gap-2">
              @if (hiddenCells(line); as hidden) {
                <app-button variant="ghost" size="sm" data-more (clicked)="openForm(line)">{{
                  copy.moreFields(hidden)
                }}</app-button>
              }
              @if (!readOnly()) {
                <app-button
                  variant="ghost"
                  size="sm"
                  [ariaLabel]="line.row.excluded ? copy.includeRow(line.name) : copy.excludeRow(line.name)"
                  (clicked)="toggleExcluded(line.row)"
                >
                  <app-icon slot="icon" [name]="line.row.excluded ? 'rotate-ccw' : 'eye-off'" [size]="14" />
                  {{ line.row.excluded ? copy.include : copy.exclude }}
                </app-button>
                @if (!line.row.excluded) {
                  <app-button
                    variant="outline"
                    size="sm"
                    [ariaLabel]="copy.fixRow(line.name)"
                    (clicked)="openForm(line)"
                  >
                    <app-icon slot="icon" name="pencil" [size]="14" />
                    {{ copy.fix }}
                  </app-button>
                }
              }
            </div>
          </div>
        }
      </div>
      <app-import-row-form
        [(isOpen)]="formOpen"
        [row]="formRow()"
        [readOnly]="readOnly() || !!formRow()?.row?.excluded"
        (edited)="cellsEdited.emit($event)"
      />
    }

    @if (totalPages() > 1) {
      <app-pagination
        class="block px-3 py-2 md:px-4"
        infoStyle="range"
        [currentPage]="page().page"
        [totalPages]="totalPages()"
        [total]="page().total"
        [limit]="page().page_size"
        (pageChange)="pageChange.emit($event)"
      />
    }
  `,
  styles: `
    /* The rows scroll on their own: the filters, the names of the columns and the bar stay in sight. */
    .rows {
      max-height: max(18rem, calc(100dvh - 21rem));
      scroll-padding: 4rem 1rem 1rem;
    }

    .rows thead th {
      position: sticky;
      top: 0;
      z-index: var(--z-base);
      background: var(--color-surface-secondary);
      box-shadow: inset 0 -1px 0 var(--color-border);
    }
  `,
})
export class ImportTableEditorComponent {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  readonly wide = inject(IMPORT_WIDE_SCREEN);

  readonly page = input.required<ImportRowsPage>();
  readonly tableColumns = input.required<ImportReviewColumns | null>();
  readonly target = input.required<ImportTargetKey | null>();
  /** Name of the table, for who cannot see it. */
  readonly label = input.required<string>();
  /** Columns nobody said what they are. */
  readonly undecided = input<ReadonlySet<string>>(new Set<string>());
  readonly busy = input(false);
  readonly readOnly = input(false);

  readonly cellsEdited = output<ImportCellsEdit>();
  readonly excludedChange = output<{ row: ImportReviewRow; excluded: boolean }>();
  readonly pageChange = output<number>();
  readonly openColumns = output<string>();
  /** Alt+↓. */
  readonly nextPending = output<void>();

  readonly rowChoice = contentChild<TemplateRef<{ $implicit: ImportReviewRow }>>('rowChoice');

  readonly copy = IMPORT_REVIEW_COPY;
  readonly figures = injectImportFigures();
  readonly cardCells = importCardCells;
  readonly helpId = 'import-grid-help';

  readonly columns = computed(() => importEditorColumns(this.tableColumns(), this.undecided()));
  readonly fields = computed(() => this.tableColumns()?.fields ?? []);
  readonly lines = computed(() => this.page().rows.map((row) => importEditorRow(row, this.columns())));
  readonly colCount = computed(() => this.columns().length + (this.readOnly() ? 2 : 3));
  readonly totalPages = computed(() => Math.ceil(this.page().total / Math.max(1, this.page().page_size)));
  /** Place of the first row of the page among all of them, with the header before. */
  readonly firstRow = computed(() => (this.page().page - 1) * this.page().page_size + 1);

  private readonly wanted = signal({ r: 1, c: 1 });
  /** The one cell in the tab order; it never points outside of what is painted. */
  readonly active = computed(() => ({
    r: Math.min(this.wanted().r, this.lines().length),
    c: Math.min(this.wanted().c, this.colCount() - 1),
  }));
  readonly editing = signal<EditingCell | null>(null);
  private focusInside = false;

  readonly formOpen = signal(false);
  private readonly formRef = signal<string | null>(null);
  readonly formRow = computed(() => this.lines().find((line) => line.row.row_ref === this.formRef()) ?? null);

  constructor() {
    effect(() => {
      this.lines();
      untracked(() => {
        // The row being looked at may have left with its filter: its place keeps the focus.
        if (!this.focusInside) return;
        afterNextRender(
          () => {
            if (document.activeElement === document.body) this.focusActive();
          },
          { injector: this.injector },
        );
      });
    });
  }

  /** The value as the person reads it; one with an error stays as the file brings it. */
  show({ column, error, value }: ImportEditorCell): string {
    return error ? value : this.figures(column.field, value, this.undecided().has(column.ref) ? 'asked' : 'cell');
  }

  /** What the record says today. */
  showBefore({ column, before }: ImportEditorCell): string {
    return this.figures(column.field, before ?? '', 'record');
  }

  rowClass(line: ImportEditorRow): string {
    if (line.row.excluded) return 'bg-background opacity-60';
    return line.row.action === 'error' ? 'bg-error/5' : 'bg-surface';
  }

  cellClass(line: ImportEditorRow, cell: ImportEditorCell): string {
    const figure = cell.column.kind === 'text' ? '' : 'text-right tabular-nums';
    return cell.column.field === 'name' && !line.row.excluded ? `${figure} min-w-40 font-semibold` : figure;
  }

  noteId(r: number, c: number): string {
    return `import-cell-note-${r}-${c}`;
  }

  tabindexOf(r: number, c: number): 0 | -1 {
    const active = this.active();
    return active.r === r && active.c === c ? 0 : -1;
  }

  editable(line: ImportEditorRow, cell: ImportEditorCell): boolean {
    return !this.readOnly() && !line.row.excluded && cell.column.field !== null;
  }

  isEditing(line: ImportEditorRow, cell: ImportEditorCell): boolean {
    const editing = this.editing();
    return editing?.row_ref === line.row.row_ref && editing.column === cell.column.ref;
  }

  startEdit(line: ImportEditorRow, cell: ImportEditorCell): void {
    if (!this.editable(line, cell) || this.isEditing(line, cell)) return;
    this.editing.set({ row_ref: line.row.row_ref, column: cell.column.ref, value: cell.value });
    this.afterRender(() => {
      const editor = this.host.nativeElement.querySelector<HTMLInputElement>('[data-editor]');
      editor?.focus();
      editor?.select();
    });
  }

  onInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.editing.update((editing) => editing && { ...editing, value });
  }

  /** Saves what changed; from the keyboard the focus goes back to the cell. */
  commit(refocus: boolean): void {
    const editing = this.editing();
    if (!editing) return;
    this.editing.set(null);
    if (refocus) this.afterRender(() => this.focusActive());
    const line = this.lines().find((entry) => entry.row.row_ref === editing.row_ref);
    const before = line?.cells.find((cell) => cell.column.ref === editing.column)?.value;
    if (line && editing.value !== before) {
      this.cellsEdited.emit({ row: line.row, cells: { [editing.column]: editing.value } });
    }
  }

  toggleExcluded(row: ImportReviewRow): void {
    this.excludedChange.emit({ row, excluded: !row.excluded });
  }

  /** Cells the card of a row does not show; its name is already the title. */
  hiddenCells(line: ImportEditorRow): number {
    const shown = new Set(importCardCells(line));
    return line.cells.filter((cell) => !shown.has(cell) && cell.value !== line.name).length;
  }

  openForm(line: ImportEditorRow): void {
    this.formRef.set(line.row.row_ref);
    this.formOpen.set(true);
  }

  /** Goes to the first cell to fix of the page; `false` when there is none. */
  focusFirstError(): boolean {
    const lines = this.lines();
    const r = lines.findIndex((line) => line.row.action === 'error');
    if (r < 0) return false;
    if (!this.wide()) {
      this.host.nativeElement
        .querySelector<HTMLElement>(`[data-row="${CSS.escape(lines[r].row.row_ref)}"] app-button:last-of-type button`)
        ?.focus();
      return true;
    }
    const c = lines[r].cells.findIndex((cell) => cell.error);
    this.wanted.set({ r: r + 1, c: c < 0 ? this.columns().length + 1 : c + 1 });
    this.afterRender(() => this.focusActive());
    return true;
  }

  /** Opens the cell of a field to write it; `false` when the table has no such column. */
  editField(rowRef: string, field: string): boolean {
    const r = this.lines().findIndex((line) => line.row.row_ref === rowRef);
    const c = this.lines()[r]?.cells.findIndex((cell) => cell.column.field === field) ?? -1;
    if (c < 0) return false;
    const line = this.lines()[r];
    if (!this.wide()) this.openForm(line);
    else {
      this.wanted.set({ r: r + 1, c: c + 1 });
      this.startEdit(line, line.cells[c]);
    }
    return true;
  }

  onFocusIn(event: FocusEvent): void {
    this.focusInside = true;
    const cell = (event.target as HTMLElement).closest<HTMLElement>('[data-r]');
    if (cell) this.wanted.set({ r: Number(cell.dataset['r']), c: Number(cell.dataset['c']) });
  }

  onFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null;
    if (next) {
      if (!this.host.nativeElement.contains(next)) this.focusInside = false;
      return;
    }
    // Without a destination, the focused row was taken away or the person pressed on an empty place.
    const left = event.target as HTMLElement;
    queueMicrotask(() => {
      if (left.isConnected && document.activeElement === document.body) this.focusInside = false;
    });
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.altKey && event.key === 'ArrowDown') {
      event.preventDefault();
      if (this.editing()) this.commit(false);
      this.nextPending.emit();
      return;
    }
    if (this.editing()) {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.commit(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        this.editing.set(null);
        this.afterRender(() => this.focusActive());
      }
      return;
    }
    if (event.altKey || event.metaKey) return;
    if (this.moveInsideChoice(event)) return;
    const { r, c } = this.active();
    const lastRow = this.lines().length;
    const lastCol = this.colCount() - 1;
    const moves: Partial<Record<string, [number, number]>> = {
      ArrowUp: [Math.max(0, r - 1), c],
      ArrowDown: [Math.min(lastRow, r + 1), c],
      ArrowLeft: [r, Math.max(0, c - 1)],
      ArrowRight: [r, Math.min(lastCol, c + 1)],
      Home: [event.ctrlKey ? 0 : r, 0],
      End: [event.ctrlKey ? lastRow : r, lastCol],
    };
    const move = moves[event.key];
    if (move) {
      event.preventDefault();
      this.wanted.set({ r: move[0], c: move[1] });
      this.focusActive();
      return;
    }
    if (event.key !== 'Enter' && event.key !== 'F2') return;
    // Buttons and links answer Enter on their own.
    const target = event.target as HTMLElement;
    if (target.closest('button, a')) return;
    const line = this.lines()[r - 1];
    if (!line) return;
    const cell = line.cells[c - 1];
    if (cell) {
      event.preventDefault();
      this.startEdit(line, cell);
    } else if (target.matches('[data-choice]')) {
      const link = target.querySelector<HTMLElement>('[aria-pressed="true"]') ?? target.querySelector<HTMLElement>('a, button');
      if (link) {
        event.preventDefault();
        link.focus();
      }
    }
  }

  /** Inside «Qué hacer»: left and right go through its options and Esc goes back to the cell. */
  private moveInsideChoice(event: KeyboardEvent): boolean {
    const current = (event.target as HTMLElement).closest<HTMLElement>('[data-choice] a, [data-choice] button');
    if (!current || !['Escape', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return false;
    event.preventDefault();
    if (event.key === 'Escape') {
      this.focusActive();
      return true;
    }
    const options = Array.from(current.closest('[data-choice]')?.querySelectorAll<HTMLElement>('a, button') ?? []);
    options[options.indexOf(current) + (event.key === 'ArrowRight' ? 1 : -1)]?.focus();
    return true;
  }

  private focusActive(): void {
    const { r, c } = this.active();
    this.host.nativeElement.querySelector<HTMLElement>(`[data-r="${r}"][data-c="${c}"]`)?.focus();
  }

  private afterRender(run: () => void): void {
    afterNextRender(run, { injector: this.injector });
  }
}
