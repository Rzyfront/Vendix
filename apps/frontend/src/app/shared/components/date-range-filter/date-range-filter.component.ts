import { Component, input, output, signal, computed, effect, untracked } from '@angular/core';

import { FormsModule } from '@angular/forms';
import { SelectorComponent, SelectorOption } from '../selector/selector.component';
import {
  INVERTED_DATE_RANGE_MESSAGE,
  isInvertedDateRange,
  storeToday,
  toLocalDateString,
} from '../../utils/date.util';
import {
  DateRangeFilter,
  DatePreset,
} from '../../interfaces/date-range-filter.interface';

export type { DateRangeFilter, DatePreset };

/** Fin de los presets del periodo actual: hasta hoy o hasta el cierre del periodo. */
export type DatePresetRange = 'toDate' | 'fullPeriod';

@Component({
  selector: 'vendix-date-range-filter',
  standalone: true,
imports: [
    FormsModule,
    SelectorComponent,
  ],
  template: `
    <div
      class="flex gap-2 flex-wrap"
      [class.flex-col]="stacked()"
      [class.sm:gap-3]="!stacked()"
      [class.sm:flex-row]="!stacked()"
      [class.items-stretch]="stacked()"
      [class.sm:items-center]="!stacked()"
    >
      <!-- Preset Selector -->
      @if (showPresets()) {
        <div class="w-full flex-shrink-0" [class.sm:w-40]="!stacked()">
          <app-selector
            [options]="presetOptions"
            [ngModel]="selectedPreset()"
            (ngModelChange)="onPresetChange($event)"
            [disabled]="disabled()"
            size="sm"
            placeholder="Período"
          ></app-selector>
        </div>
      }

      <!-- Single-day picker (native calendar) for Día específico -->
      @if (selectedPreset() === 'day') {
        <div class="flex items-center gap-2 w-full" [class.sm:w-auto]="!stacked()">
          <input
            type="date"
            [ngModel]="customStartDate()"
            (ngModelChange)="onDayChange($event)"
            [disabled]="disabled()"
            class="flex-1 px-3 py-2 text-sm border-[3px] border-black rounded-2xl bg-background text-text-primary focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20 transition-colors w-full disabled:opacity-60 disabled:cursor-not-allowed"
          />
        </div>
      }

      <!-- Date Range Inputs (only when custom is selected, or presets are off) -->
      @if (selectedPreset() === 'custom' || !showPresets()) {
        <div class="flex items-center gap-2 w-full" [class.sm:w-auto]="!stacked()">
          <input
            type="date"
            [ngModel]="customStartDate()"
            (ngModelChange)="onStartDateChange($event)"
            [disabled]="disabled()"
            class="flex-1 px-3 py-2 text-sm border-[3px] border-black rounded-2xl bg-background text-text-primary focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20 transition-colors w-full disabled:opacity-60 disabled:cursor-not-allowed"
          />
          <span class="text-text-secondary text-sm">-</span>
          <input
            type="date"
            [ngModel]="customEndDate()"
            (ngModelChange)="onEndDateChange($event)"
            [disabled]="disabled()"
            class="flex-1 px-3 py-2 text-sm border-[3px] border-black rounded-2xl bg-background text-text-primary focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20 transition-colors w-full disabled:opacity-60 disabled:cursor-not-allowed"
          />
        </div>
        <!-- QUI-1018: an inverted range is not emitted; this says why. -->
        @if (invertedRange()) {
          <p role="alert" class="w-full text-xs text-error" data-testid="date-range-inverted">
            {{ invertedRangeMessage }}
          </p>
        }
      } @else {
        <!-- Compact date range display pill -->
        <div
          class="items-center gap-2 text-sm"
          [class.flex]="stacked()"
          [class.hidden]="!stacked()"
          [class.sm:flex]="!stacked()"
        >
          <span class="px-3 py-1.5 bg-background text-text-primary rounded-2xl border-[3px] border-black font-medium">
            {{ dateRangeLabel() }}
          </span>
        </div>
      }
    </div>
  `,
})
export class DateRangeFilterComponent {
  value = input<DateRangeFilter | undefined>();

  /** Oculta el selector de presets y deja sólo el par de inputs personalizados. */
  showPresets = input<boolean>(true);

  /**
   * Apila preset y rango en vertical. Lo usa el `<app-options-dropdown>`, cuyo
   * panel es demasiado estrecho para la fila horizontal del header.
   */
  stacked = input<boolean>(false);

  /**
   * Hasta dónde llegan «Esta semana», «Este mes» y «Este año».
   * - `'toDate'` (default, reportes): terminan hoy; no hay datos futuros.
   * - `'fullPeriod'` (agendas): terminan el último día del periodo, para no
   *   dejar por fuera citas y pedidos programados después de hoy.
   */
  presetRange = input<DatePresetRange>('toDate');

  /** Deshabilita el selector de período y las entradas de fecha. */
  disabled = input<boolean>(false);

  /**
   * Zona horaria IANA de la tienda. Con ella «Hoy», «Este mes»... se calculan
   * con el día de la tienda (el mismo con el que el backend interpreta las
   * fechas), no con el del navegador. Sin ella, el día del navegador.
   */
  timezone = input<string | null>(null);

  /**
   * Sin `value`, el selector queda vacío («Período») en vez de mostrar «Este
   * Mes» sin que ese filtro esté aplicado, y un `value` que se limpia vuelve a
   * vacío. Para filtros opcionales (p. ej. dentro de `<app-options-dropdown>`).
   */
  emptyWhenUnset = input<boolean>(false);

  valueChange = output<DateRangeFilter>();

  selectedPreset = signal<DatePreset | null>('thisMonth');
  customStartDate = signal<string>('');
  customEndDate = signal<string>('');

  presetOptions: SelectorOption[] = [
    { value: 'today', label: 'Hoy' },
    { value: 'yesterday', label: 'Ayer' },
    { value: 'day', label: 'Día específico' },
    { value: 'thisWeek', label: 'Esta Semana' },
    { value: 'lastWeek', label: 'Semana Pasada' },
    { value: 'thisMonth', label: 'Este Mes' },
    { value: 'lastMonth', label: 'Mes Pasado' },
    { value: 'thisYear', label: 'Este Año' },
    { value: 'lastYear', label: 'Año Pasado' },
    { value: 'custom', label: 'Personalizado' },
  ];

  readonly invertedRangeMessage = INVERTED_DATE_RANGE_MESSAGE;

  /**
   * QUI-1018: the custom inputs hold a start day after the end day. Such a
   * range is never emitted (the reports would answer 400), so the screen keeps
   * its last valid range and this flag drives the inline message.
   */
  readonly invertedRange = computed(
    () =>
      (this.selectedPreset() === 'custom' || !this.showPresets()) &&
      isInvertedDateRange(this.customStartDate(), this.customEndDate()),
  );

  dateRangeLabel = computed(() => {
    const range = this.getDateRange(this.selectedPreset());
    if (!range) return '';
    const start = new Date(range.start_date).toLocaleDateString('es-CO', {
      day: '2-digit',
      month: 'short',
      timeZone: 'UTC',
    });
    const end = new Date(range.end_date).toLocaleDateString('es-CO', {
      day: '2-digit',
      month: 'short',
      timeZone: 'UTC',
    });
    if (range.start_date === range.end_date) return start;
    return `${start} - ${end}`;
  });

  /** Content of the last `value` received, to tell a re-render from a change. */
  private lastIncomingKey: string | null = null;

  constructor() {
    // El valor puede llegar DESPUÉS del primer render (NgRx hidrata el rango
    // asincrónicamente, y dentro del dropdown se reconstruye desde 3 keys de
    // `filterValues`). Leerlo una sola vez en el constructor dejaba el preset
    // congelado en `thisMonth`. El effect resincroniza, con guarda de igualdad
    // para no reescribir señales con el mismo valor en cada pasada.
    effect(() => {
      const incoming = this.value();
      untracked(() => {
        const key = incoming
          ? `${incoming.preset ?? ''}|${incoming.start_date ?? ''}|${incoming.end_date ?? ''}`
          : '';
        const unchanged = key === this.lastIncomingKey;
        this.lastIncomingKey = key;
        // QUI-1018: an inverted range is held back, so a parent that rebuilds
        // `value` on every render (options-dropdown) keeps handing back the
        // last valid range. Re-applying it would undo the date just picked and
        // hide the message; only a real change from the parent replaces it.
        if (unchanged && this.invertedRange()) return;
        this.syncFromValue(incoming);
      });
    });
  }

  private syncFromValue(incoming: DateRangeFilter | undefined): void {
    if (!incoming && this.emptyWhenUnset()) {
      this.selectedPreset.set(null);
      this.customStartDate.set('');
      this.customEndDate.set('');
      return;
    }
    if (incoming?.preset && incoming.preset !== this.selectedPreset()) {
      this.selectedPreset.set(incoming.preset);
    }
    if (incoming?.start_date && incoming.start_date !== this.customStartDate()) {
      this.customStartDate.set(incoming.start_date);
    }
    if (incoming?.end_date && incoming.end_date !== this.customEndDate()) {
      this.customEndDate.set(incoming.end_date);
    }

    if (!this.customStartDate() || !this.customEndDate()) {
      const defaultRange = this.getDateRange(this.selectedPreset());
      if (defaultRange) {
        this.customStartDate.set(defaultRange.start_date);
        this.customEndDate.set(defaultRange.end_date);
      }
    }
  }

  onPresetChange(preset: string): void {
    this.selectedPreset.set(preset as DatePreset);
    if (preset === 'day') {
      if (!this.customStartDate()) {
        const today = this.todayString();
        this.customStartDate.set(today);
        this.customEndDate.set(today);
      } else {
        this.customEndDate.set(this.customStartDate());
      }
      this.valueChange.emit({
        start_date: this.customStartDate(),
        end_date: this.customStartDate(),
        preset: 'day',
      });
      return;
    }
    if (preset === 'custom') {
      // Hay que emitir también 'custom': el padre (p. ej. options-dropdown)
      // reconstruye `value` con su preset guardado y el effect revertía la
      // selección, así que los inputs de fecha nunca llegaban a mostrarse.
      this.emitCustomRange();
    } else {
      const range = this.getDateRange(preset as DatePreset);
      if (range) {
        this.customStartDate.set(range.start_date);
        this.customEndDate.set(range.end_date);
        this.valueChange.emit(range);
      }
    }
  }

  onStartDateChange(date: string): void {
    this.customStartDate.set(date);
    this.selectedPreset.set('custom');
    this.emitCustomRange();
  }

  onDayChange(date: string): void {
    if (!date) return;
    this.customStartDate.set(date);
    this.customEndDate.set(date);
    this.selectedPreset.set('day');
    this.valueChange.emit({ start_date: date, end_date: date, preset: 'day' });
  }

  onEndDateChange(date: string): void {
    this.customEndDate.set(date);
    this.selectedPreset.set('custom');
    this.emitCustomRange();
  }

  private emitCustomRange(): void {
    const start = this.customStartDate();
    const end = this.customEndDate();
    if (start && end && !isInvertedDateRange(start, end)) {
      this.valueChange.emit({
        start_date: start,
        end_date: end,
        preset: 'custom',
      });
    }
  }

  /** `YYYY-MM-DD` de hoy: en la zona de la tienda si se conoce. */
  private todayString(): string {
    const tz = this.timezone();
    if (tz) {
      try {
        return storeToday(tz);
      } catch {
        // Zona inválida: se usa el día del navegador.
      }
    }
    return toLocalDateString(new Date());
  }

  private getDateRange(preset: DatePreset | null): DateRangeFilter | null {
    // Fecha civil (sin hora) de hoy como `Date` local, para operar por días.
    const [year, month, day] = this.todayString().split('-').map(Number);
    const today = new Date(year, month - 1, day);
    const fullPeriod = this.presetRange() === 'fullPeriod';
    let start: Date;
    let end: Date;

    switch (preset) {
      case 'today':
        start = today;
        end = today;
        break;
      case 'yesterday':
        start = new Date(today);
        start.setDate(start.getDate() - 1);
        end = start;
        break;
      case 'day':
        start = today;
        end = today;
        break;
      case 'thisWeek':
        start = new Date(today);
        start.setDate(start.getDate() - start.getDay());
        end = fullPeriod ? new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6) : today;
        break;
      case 'lastWeek':
        start = new Date(today);
        start.setDate(start.getDate() - start.getDay() - 7);
        end = new Date(start);
        end.setDate(end.getDate() + 6);
        break;
      case 'thisMonth':
        start = new Date(today.getFullYear(), today.getMonth(), 1);
        end = fullPeriod ? new Date(today.getFullYear(), today.getMonth() + 1, 0) : today;
        break;
      case 'lastMonth':
        start = new Date(today.getFullYear(), today.getMonth() - 1, 1);
        end = new Date(today.getFullYear(), today.getMonth(), 0);
        break;
      case 'thisYear':
        start = new Date(today.getFullYear(), 0, 1);
        end = fullPeriod ? new Date(today.getFullYear(), 11, 31) : today;
        break;
      case 'lastYear':
        start = new Date(today.getFullYear() - 1, 0, 1);
        end = new Date(today.getFullYear() - 1, 11, 31);
        break;
      default:
        return null;
    }

    return {
      start_date: toLocalDateString(start),
      end_date: toLocalDateString(end),
      preset,
    };
  }
}
