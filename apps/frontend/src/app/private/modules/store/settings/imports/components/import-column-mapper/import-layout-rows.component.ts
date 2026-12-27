import { ChangeDetectionStrategy, Component, computed, input, linkedSignal, output } from '@angular/core';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import type { ImportReviewRow } from '../../services/review.api';

/** Enough to find the headings and the lines that are not data. */
const SHOWN_ROWS = 10;

/** «Usar esta fila como encabezados» and «Quitar estas filas» (ODD §14.4 «Columnas», §7.6). */
@Component({
  selector: 'app-import-layout-rows',
  standalone: true,
  imports: [ButtonComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <section class="flex flex-col gap-2" [attr.aria-label]="copy.rowsTitle">
      <h4 class="text-sm font-semibold text-text-primary">{{ copy.rowsTitle }}</h4>
      <ul class="flex flex-col gap-2">
        @for (row of lines(); track row.ref) {
          <li class="flex flex-wrap items-center gap-2 rounded-xl border border-border p-2 text-xs">
            <input
              type="checkbox"
              class="h-4 w-4 accent-primary"
              [checked]="marked().has(row.ref)"
              [attr.aria-label]="copy.selectRow(row.number)"
              (change)="toggle(row.ref)"
            />
            <span class="min-w-0 flex-1 break-words text-text-primary">{{ row.text }}</span>
            <app-button
              variant="ghost"
              size="sm"
              [ariaLabel]="copy.headerOf(row.number)"
              [loading]="busy()"
              (clicked)="header.emit(row.ref)"
              >{{ copy.header }}</app-button
            >
          </li>
        }
      </ul>
      @if (marked().size > 0) {
        <div>
          <app-button variant="outline" size="sm" [loading]="busy()" (clicked)="dropMarked()">{{
            copy.drop(marked().size)
          }}</app-button>
        </div>
      }
    </section>
  `,
})
export class ImportLayoutRowsComponent {
  readonly rows = input.required<readonly ImportReviewRow[]>();
  readonly busy = input(false);
  readonly header = output<string>();
  readonly drop = output<string[]>();

  readonly copy = IMPORT_REVIEW_COPY.layout;
  /** Other rows on screen start without any marked. */
  readonly marked = linkedSignal<string, ReadonlySet<string>>({
    source: () => this.lines().map((line) => line.ref).join('|'),
    computation: () => new Set<string>(),
  });
  readonly lines = computed(() =>
    this.rows()
      .slice(0, SHOWN_ROWS)
      .map((row) => ({
        ref: row.row_ref,
        number: row.row_number,
        text: row.cells.map((cell) => cell.value).filter(Boolean).join(' · ') || IMPORT_REVIEW_COPY.emptyCell,
      })),
  );

  dropMarked(): void {
    this.drop.emit([...this.marked()]);
  }

  toggle(ref: string): void {
    this.marked.update((marked) => {
      const next = new Set(marked);
      if (!next.delete(ref)) next.add(ref);
      return next;
    });
  }
}
