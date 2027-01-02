import {
  ChangeDetectionStrategy,
  Component,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import type { SelectorOption } from '../../../../../../../../shared/components/selector/selector.component';
import { IMPORT_TARGET_KEYS, importTargetEnabled } from '../../../../../../../../shared/constants/imports-contract';
import {
  ImportManualEntryComponent,
  type ImportManualStart,
  importUnreadPages,
} from '../../../components/import-manual-entry/import-manual-entry.component';
import { ImportPagePhotoComponent } from '../../../components/import-manual-entry/import-page-photo.component';
import type { ImportPageReader } from '../../../components/import-page-viewer/import-page-viewer.component';
import { ImportTableEditorComponent } from '../../../components/import-table-editor/import-table-editor.component';
import type { ImportCellsEdit } from '../../../components/import-table-editor/table-editor-model';
import { IMPORT_TARGET_LABELS } from '../../../constants/copy/common';
import { ImportRunStore } from '../../../state/import-run.store';
import { importTableName, importTablePage } from '../review/review-model';
import { ReviewStore } from '../review/review.store';

/**
 * «Escribir a mano» while the reading with AI is paused (ODD §8.5, §14.4): the
 * pages that are not written keep waiting, so nothing is skipped here. With
 * the last one written the import goes to «Revisar» on its own, and the table
 * goes on there.
 */
@Component({
  selector: 'app-import-analyze-manual-entry',
  standalone: true,
  imports: [ImportManualEntryComponent, ImportPagePhotoComponent, ImportTableEditorComponent],
  providers: [ReviewStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (written(); as table) {
      <section class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-4" [attr.aria-label]="table.name">
        <h2 class="text-sm font-semibold text-text-primary">{{ table.name }}</h2>
        @if (table.source && table.page) {
          <app-import-page-photo [source]="table.source" [page]="table.page" [reader]="reader" />
        }
        @if (review.rows(); as page) {
          @if (review.columns()) {
            <app-import-table-editor
              [page]="page"
              [tableColumns]="review.columns()"
              [target]="table.target"
              [label]="table.name"
              [manual]="true"
              [busy]="review.saving()"
              [readOnly]="review.readOnly()"
              (cellsEdited)="saveCells(table.id, $event)"
              (addRow)="addRow(table.id)"
              (removeRow)="review.removeRow(table.id, $event)"
              (pageChange)="review.setPage($event)"
            />
          }
        }
      </section>
    }
    <app-import-manual-entry
      [(isOpen)]="choosing"
      [pages]="pages()"
      [modules]="modules"
      [reader]="reader"
      [busy]="review.saving()"
      (started)="start($event)"
    />
  `,
})
export class AnalyzeManualEntryComponent {
  private readonly run = inject(ImportRunStore);
  readonly review = inject(ReviewStore);
  private readonly injector = inject(Injector);
  private readonly editor = viewChild(ImportTableEditorComponent);

  readonly choosing = signal(false);
  readonly pages = computed(() => importUnreadPages(this.review.view()?.sources ?? []));
  readonly modules: SelectorOption[] = IMPORT_TARGET_KEYS.filter(importTargetEnabled).map((target) => ({
    value: target,
    label: IMPORT_TARGET_LABELS[target],
  }));
  readonly reader: ImportPageReader = (source, page) => this.review.readPage(source, page);
  /** The table started in this visit. */
  private readonly tableId = signal<string | null>(null);
  private readonly wantedRow = signal<string | null>(null);

  readonly written = computed(() => {
    const table = this.review.table();
    if (!table || table.table_id !== this.tableId()) return null;
    const sources = this.review.view()?.sources ?? [];
    return {
      id: table.table_id,
      target: table.target,
      name: importTableName(table, sources),
      page: importTablePage(table),
      source: sources.find((source) => source.source_id === table.source_id) ?? null,
    };
  });

  saveCells(tableId: string, edit: ImportCellsEdit): void {
    void this.review.editRow(tableId, edit.row, edit.cells).then((saved) => edit.settled?.(saved));
  }

  constructor() {
    // A row just added is written at once, when its page arrives.
    effect(() => {
      const row = this.wantedRow();
      // Without the columns there is no table to write in yet: whichever arrives last opens the row.
      if (!row || !this.review.columns() || !this.review.rows()?.rows.some((entry) => entry.row_ref === row)) return;
      afterNextRender(() => this.editor()?.writeRow(row) && untracked(() => this.wantedRow.set(null)), {
        injector: this.injector,
      });
    });
  }

  open(): void {
    this.choosing.set(true);
  }

  async start(page: ImportManualStart): Promise<void> {
    const created = await this.review.createTable(page);
    if (!created) return;
    this.choosing.set(false);
    // It was the last page: this screen is leaving and «Revisar» goes on with the table.
    this.run.manualTable.set(created);
    this.tableId.set(created.table_id);
    this.wantedRow.set(created.row_ref);
  }

  async addRow(tableId: string): Promise<void> {
    this.wantedRow.set(await this.review.addRow(tableId));
  }
}
