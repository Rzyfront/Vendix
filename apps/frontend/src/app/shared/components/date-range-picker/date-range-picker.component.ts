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
 * calendario de `<vendix-date-range-filter>` con esa forma de datos. Un
 * extremo en `null` no limita: puede llegar sólo `from`, sólo `to`, ambos o
 * ninguno. Con `requireBothEnds` o sin «Limpiar» llegan siempre los dos.
 */
@Component({
  selector: 'app-date-range-picker',
  standalone: true,
  imports: [DateRangeFilterComponent],
  template: `
    @if (label()) {
      <span class="mb-1 block text-xs text-text-secondary">{{ label() }}</span>
    }
    <vendix-date-range-filter
      [value]="value()"
      [calendar]="true"
      [stacked]="block()"
      [withTime]="withTime()"
      [presetRange]="presetRange()"
      [emptyWhenUnset]="showClear() || !value()"
      [requireBothEnds]="requireBothEnds() || !showClear()"
      (valueChange)="onChange($event)"
    ></vendix-date-range-filter>
  `,
})
export class DateRangePickerComponent {
  readonly initialFrom = input<string | null>(null);
  readonly initialTo = input<string | null>(null);
  readonly showClear = input<boolean>(true);
  readonly presetRange = input<DatePresetRange>('toDate');
  readonly label = input<string>('');
  /** El botón ocupa todo el ancho disponible. */
  readonly block = input<boolean>(false);
  /** La consulta exige inicio y fin: no se acepta un solo extremo. */
  readonly requireBothEnds = input<boolean>(false);
  /** Sólo si el servidor filtra por hora. */
  readonly withTime = input<boolean>(false);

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
