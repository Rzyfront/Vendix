import { Component, computed, input, linkedSignal, output } from '@angular/core';

import {
  DateRangeFilter,
  DateRangeFilterComponent,
} from '../date-range-filter/date-range-filter.component';
import { DatePresetRange } from '../../utils/date-range-presets.util';

export interface DateRange {
  from: string | null;
  to: string | null;
}

/**
 * Rango de días opcional para pantallas que manejan `{ from, to }`. Es el
 * calendario de `<vendix-date-range-filter>` con esa forma de datos: siempre
 * emite los dos extremos, o los dos en `null` al limpiar.
 */
@Component({
  selector: 'app-date-range-picker',
  standalone: true,
  imports: [DateRangeFilterComponent],
  template: `
    <vendix-date-range-filter
      [value]="value()"
      [calendar]="true"
      [presetRange]="presetRange()"
      [emptyWhenUnset]="showClear() || !value()"
      (valueChange)="onChange($event)"
    ></vendix-date-range-filter>
  `,
})
export class DateRangePickerComponent {
  readonly initialFrom = input<string | null>(null);
  readonly initialTo = input<string | null>(null);
  readonly showClear = input<boolean>(true);
  readonly presetRange = input<DatePresetRange>('toDate');

  readonly dateRangeChange = output<DateRange>();

  private readonly range = linkedSignal<DateRangeFilter | undefined>(() => {
    const start_date = this.initialFrom() ?? '';
    const end_date = this.initialTo() ?? '';
    return start_date || end_date
      ? { start_date, end_date, preset: 'custom' }
      : undefined;
  });
  protected readonly value = computed(() => this.range());

  protected onChange(range: DateRangeFilter): void {
    const empty = !range.start_date && !range.end_date;
    this.range.set(empty ? undefined : range);
    this.dateRangeChange.emit({
      from: range.start_date || null,
      to: range.end_date || null,
    });
  }

  clear(): void {
    this.onChange({ start_date: '', end_date: '', preset: 'custom' });
  }
}
