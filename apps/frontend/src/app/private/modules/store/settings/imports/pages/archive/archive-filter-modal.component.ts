import { ChangeDetectionStrategy, Component, input, linkedSignal, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { SelectorComponent, type SelectorOption } from '../../../../../../../shared/components/selector/selector.component';
import { IMPORT_ARCHIVE_COPY, IMPORT_ARCHIVE_STATE_OPTIONS } from '../../constants/copy/archive';
import type { ImportArchiveFilter, ImportArchiveState } from '../../services/archive.api';

/** What the panel narrows: the box does the rest. */
export type ArchiveFilters = Pick<ImportArchiveFilter, 'date_from' | 'date_to' | 'total_min' | 'total_max' | 'state'>;

const amountOf = (value: unknown): number | undefined => {
  const text = String(value ?? '').trim();
  const amount = Number(text);
  return text === '' || !Number.isFinite(amount) ? undefined : amount;
};

/** «Filtrar» by dates, total and what happened in Vendix. */
@Component({
  selector: 'app-import-archive-filter-modal',
  standalone: true,
  imports: [ButtonComponent, FormsModule, InputComponent, ModalComponent, SelectorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal [isOpen]="true" size="md" [fullScreenOnMobile]="true" [title]="copy.filter" (isOpenChange)="onOpenChange($event)">
      <form id="archive-filters" class="grid grid-cols-1 gap-4 sm:grid-cols-2" (ngSubmit)="apply()">
        <app-input type="date" name="from" [label]="copy.filterFrom" [ngModel]="from()" (ngModelChange)="from.set($event ?? '')" />
        <app-input
          type="date"
          name="to"
          [label]="copy.filterTo"
          [error]="problem() === 'dates' ? copy.filterDates : undefined"
          [ngModel]="to()"
          (ngModelChange)="to.set($event ?? '')"
        />
        <app-input [currency]="true" [allowNegative]="true" name="min" [label]="copy.filterMin" [ngModel]="min()" (ngModelChange)="min.set($event)" />
        <app-input
          [currency]="true"
          [allowNegative]="true"
          name="max"
          [label]="copy.filterMax"
          [error]="problem() === 'totals' ? copy.filterTotals : undefined"
          [ngModel]="max()"
          (ngModelChange)="max.set($event)"
        />
        <app-selector
          class="sm:col-span-2"
          name="state"
          [label]="copy.filterState"
          [options]="states"
          [ngModel]="state()"
          (ngModelChange)="state.set($event ?? '')"
        />
      </form>
      <div slot="footer" class="flex flex-wrap justify-end gap-2">
        <app-button variant="ghost" (clicked)="applied.emit({})">{{ copy.clearFilters }}</app-button>
        <app-button variant="outline" (clicked)="closed.emit()">{{ copy.cancel }}</app-button>
        <app-button type="submit" form="archive-filters" variant="primary">{{ copy.apply }}</app-button>
      </div>
    </app-modal>
  `,
})
export class ImportArchiveFilterModalComponent {
  readonly filters = input.required<ArchiveFilters>();
  readonly applied = output<ArchiveFilters>();
  readonly closed = output<void>();

  readonly copy = IMPORT_ARCHIVE_COPY;
  readonly states: SelectorOption[] = [{ value: '', label: this.copy.filterAnyState }, ...IMPORT_ARCHIVE_STATE_OPTIONS];
  readonly from = linkedSignal<string>(() => this.filters().date_from ?? '');
  readonly to = linkedSignal<string>(() => this.filters().date_to ?? '');
  readonly min = linkedSignal<unknown>(() => this.filters().total_min ?? null);
  readonly max = linkedSignal<unknown>(() => this.filters().total_max ?? null);
  readonly state = linkedSignal<ImportArchiveState | ''>(() => this.filters().state ?? '');
  readonly problem = signal<'dates' | 'totals' | null>(null);

  apply(): void {
    const from = this.from();
    const to = this.to();
    const min = amountOf(this.min());
    const max = amountOf(this.max());
    if (from && to && from > to) return this.problem.set('dates');
    if (min !== undefined && max !== undefined && min > max) return this.problem.set('totals');
    const state = this.state();
    this.applied.emit({
      ...(from ? { date_from: from } : {}),
      ...(to ? { date_to: to } : {}),
      ...(min === undefined ? {} : { total_min: min }),
      ...(max === undefined ? {} : { total_max: max }),
      ...(state ? { state } : {}),
    });
  }

  onOpenChange(open: boolean): void {
    if (!open) this.closed.emit();
  }
}
