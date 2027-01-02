import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import { IconComponent } from '../icon/icon.component';
import { DatePreset, DateRangeFilter } from '../../interfaces/date-range-filter.interface';
import {
  RANGE_DAY_END,
  RANGE_DAY_START,
  isInvertedDateRange,
  rangeDay,
  rangeTime,
  storeToday,
  toLocalDateString,
} from '../../utils/date.util';
import {
  DatePresetRange,
  LAST_24H_LABEL,
  MONTH_NAMES,
  RANGE_SHORTCUTS,
  RANGE_SHORTCUTS_WITH_24H,
  RangeShortcut,
  addDays,
  describeOpenRange,
  resolveLast24Hours,
  resolveShortcut,
  shortDay,
} from '../../utils/date-range-presets.util';

const WEEKDAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

/** Extremo del rango: «Desde» o «Hasta». */
type RangeEdge = 'start' | 'end';

interface CalendarDay {
  key: string;
  number: number;
  label: string;
}

interface CalendarMonth {
  key: string;
  title: string;
  weeks: (CalendarDay | null)[][];
}

let instanceCounter = 0;

function monthOf(day: string): { year: number; month: number } {
  const [year, month] = day.split('-').map(Number);
  return { year, month: month - 1 };
}

function shiftMonth(day: string, amount: number): string {
  const [year, month, date] = day.split('-').map(Number);
  const lastDay = new Date(year, month + amount, 0).getDate();
  return toLocalDateString(new Date(year, month - 1 + amount, Math.min(date, lastDay)));
}

function buildMonth(year: number, month: number): CalendarMonth {
  const first = new Date(year, month, 1);
  const total = new Date(year, month + 1, 0).getDate();
  const cells: (CalendarDay | null)[] = Array.from({ length: first.getDay() }, () => null);
  for (let n = 1; n <= total; n++) {
    const date = new Date(first.getFullYear(), first.getMonth(), n);
    cells.push({
      key: toLocalDateString(date),
      number: n,
      label: `${WEEKDAYS[date.getDay()]} ${n} de ${MONTH_NAMES[date.getMonth()]} de ${date.getFullYear()}`,
    });
  }
  while (cells.length % 7) cells.push(null);
  const weeks: (CalendarDay | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return {
    key: `${first.getFullYear()}-${first.getMonth()}`,
    title: `${MONTH_NAMES[first.getMonth()]} de ${first.getFullYear()}`,
    weeks,
  };
}

function countDays(from: string, to: string): number {
  const utc = (day: string) => {
    const [y, m, d] = day.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((utc(to) - utc(from)) / 86_400_000) + 1;
}

/**
 * Selector de rango de fechas tipo reserva de vuelos: un botón con el rango
 * vigente que abre un diálogo con atajos, calendario (dos meses en computador,
 * uno en celular), hora inicial y final, y un resumen de lo elegido. Nada se
 * aplica hasta tocar «Aplicar».
 *
 * Un rango opcional también puede quedar abierto: sólo «Desde», sólo «Hasta» o
 * ambos (T30). El extremo vacío no limita. `requireBothEnds` lo cierra.
 *
 * Lo usa `<vendix-date-range-filter [calendar]="true">`; no se importa suelto.
 * El `<dialog>` nativo vive en la capa superior del navegador: atrapa el foco,
 * lo devuelve al botón al cerrar y ningún contenedor lo recorta.
 */
@Component({
  selector: 'app-date-range-calendar',
  standalone: true,
  imports: [FormsModule, IconComponent],
  templateUrl: './date-range-calendar.component.html',
  styleUrls: ['./date-range-calendar.component.scss'],
})
export class DateRangeCalendarComponent {
  readonly value = input<DateRangeFilter | undefined>();
  readonly timezone = input<string | null>(null);
  readonly withTime = input<boolean>(false);
  /** Con `withTime`: ofrece el atajo «24H» (últimas 24 horas) junto a «Hoy». */
  readonly last24h = input<boolean>(false);
  readonly presetRange = input<DatePresetRange>('toDate');
  /** El rango puede quedar vacío: «Limpiar» y «Aplicar» quitan el filtro. */
  readonly optional = input<boolean>(false);
  /** La consulta necesita inicio y fin aunque el filtro sea opcional. */
  readonly requireBothEnds = input<boolean>(false);
  readonly disabled = input<boolean>(false);
  /** Ocupa todo el ancho disponible (dentro del panel de filtros). */
  readonly block = input<boolean>(false);
  readonly note = input<string>('');

  /** Rango aplicado. Un extremo vacío (`''`) no limita; sólo con `optional`. */
  readonly rangeChange = output<DateRangeFilter>();

  private readonly injector = inject(Injector);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  readonly dialogId = `date-range-calendar-${++instanceCounter}`;
  readonly weekdays = WEEKDAYS.map((name) => ({ name, short: name.slice(0, 2) }));
  readonly shortcuts = computed(() =>
    this.last24h() && this.withTime() ? RANGE_SHORTCUTS_WITH_24H : RANGE_SHORTCUTS,
  );

  readonly isOpen = signal(false);
  readonly start = signal<string | null>(null);
  readonly end = signal<string | null>(null);
  readonly startTime = signal(RANGE_DAY_START);
  readonly endTime = signal(RANGE_DAY_END);
  readonly preset = signal<DatePreset>('custom');
  readonly today = signal('');
  /** Día con el foco del teclado; el único al que llega el tabulador. */
  readonly focusedDay = signal('');
  /** Extremo que se tocó en «Desde»/«Hasta»; sin elegir, lo decide el borrador. */
  private readonly pickedEdge = signal<RangeEdge | null>(null);
  private readonly hoveredDay = signal<string | null>(null);
  private readonly firstMonth = signal({ year: 2000, month: 0 });
  private readonly twoMonths = signal(true);

  constructor() {
    if (typeof window !== 'undefined' && window.matchMedia) {
      const wide = window.matchMedia('(min-width: 768px)');
      const update = () => this.twoMonths.set(wide.matches);
      update();
      wide.addEventListener('change', update);
      inject(DestroyRef).onDestroy(() => wide.removeEventListener('change', update));
    }
  }

  /** Se acepta sólo «Desde» o sólo «Hasta». */
  readonly openEnded = computed(() => this.optional() && !this.requireBothEnds());

  /** Extremo que recibe el próximo día tocado. */
  readonly activeEdge = computed<RangeEdge>(
    () => this.pickedEdge() ?? (this.start() && !this.end() ? 'end' : 'start'),
  );

  readonly startLabel = computed(() => this.edgeLabel(this.start()));
  readonly endLabel = computed(() => this.edgeLabel(this.end()));

  readonly months = computed(() => {
    if (!this.isOpen()) return [];
    const { year, month } = this.firstMonth();
    const first = buildMonth(year, month);
    return this.twoMonths() ? [first, buildMonth(year, month + 1)] : [first];
  });

  /** Texto del botón: lo que hoy está aplicado. */
  readonly triggerLabel = computed(() => {
    const { start_date = '', end_date = '', preset } = this.value() ?? {};
    // Ventana móvil: unas horas fijas quedarían viejas a la vista.
    if (preset === 'last24h') return LAST_24H_LABEL;
    const complete = !!start_date && !!end_date;
    if (!complete && !this.openEnded()) return 'Elige las fechas';
    const text = this.withTime()
      ? describeOpenRange(start_date, end_date)
      : describeOpenRange(rangeDay(start_date), rangeDay(end_date));
    return text || 'Elige las fechas';
  });

  /**
   * Rango del borrador. Con un solo extremo queda abierto si se permite; si no,
   * sólo el inicio elegido vale por ese único día.
   */
  private readonly draft = computed<DateRangeFilter | null>(() => {
    const start = this.start();
    const fromTime = this.startTime() || RANGE_DAY_START;
    const toTime = this.endTime() || RANGE_DAY_END;
    if (this.openEnded() && !!start !== !!this.end()) {
      const at = (day: string | null, time: string, wholeDay: string) =>
        !day ? '' : this.withTime() && time !== wholeDay ? `${day}T${time}` : day;
      return {
        start_date: at(start, fromTime, RANGE_DAY_START),
        end_date: at(this.end(), toTime, RANGE_DAY_END),
        preset: 'custom',
      };
    }
    if (!start) return null;
    const end = this.end() ?? start;
    const hours =
      this.withTime() && (fromTime !== RANGE_DAY_START || toTime !== RANGE_DAY_END);
    if (!hours) return { start_date: start, end_date: end, preset: this.preset() };
    return {
      start_date: `${start}T${fromTime}`,
      end_date: `${end}T${toTime}`,
      preset: this.preset() === 'last24h' ? 'last24h' : 'custom',
    };
  });

  readonly inverted = computed(() => {
    const draft = this.draft();
    return !!draft && isInvertedDateRange(draft.start_date, draft.end_date);
  });

  readonly canApply = computed(() =>
    this.draft() ? !this.inverted() : this.optional(),
  );

  readonly summary = computed(() => {
    const draft = this.draft();
    if (!draft) return this.optional() ? 'Sin fechas: se muestra todo.' : 'Elige la fecha de inicio.';
    const from = rangeDay(draft.start_date);
    const to = rangeDay(draft.end_date);
    const hours = this.withTime()
      ? { from: `, ${this.startTime() || RANGE_DAY_START}`, to: `, ${this.endTime() || RANGE_DAY_END}` }
      : { from: '', to: '' };
    if (!to) {
      const open = `Desde el ${shortDay(from)}${hours.from}, sin fecha final.`;
      // El próximo toque es el fin: tocar el mismo día deja sólo ese día.
      return this.activeEdge() === 'end' ? `${open} Para un solo día, tócalo otra vez.` : open;
    }
    if (!from) return `Hasta el ${shortDay(to)}${hours.to}, sin fecha inicial.`;
    if (draft.preset === 'last24h') {
      return `Últimas 24 horas: del ${shortDay(from)}${hours.from} al ${shortDay(to)}${hours.to}.`;
    }
    const days = countDays(from, to);
    const text = `Del ${shortDay(from)}${hours.from} al ${shortDay(to)}${hours.to} · ${days} ${days === 1 ? 'día' : 'días'}`;
    return this.end() ? text : `${text}. Toca otra fecha para el fin.`;
  });

  readonly activeShortcut = computed<string | null>(() => {
    if (this.preset() === 'last24h') return LAST_24H_LABEL;
    const start = this.start();
    const end = this.end();
    if (!start || !end) return null;
    const matches = RANGE_SHORTCUTS.filter((shortcut) => {
      const range = resolveShortcut(shortcut, this.today(), this.presetRange());
      return range?.start_date === start && range.end_date === end;
    });
    // Varios atajos pueden dar el mismo rango (el día 1, «Hoy» y «Este mes»).
    const own = matches.find((s) => s.preset && s.preset === this.preset());
    return (own ?? matches[0])?.label ?? null;
  });

  open(): void {
    if (this.disabled() || this.isOpen()) return;
    this.today.set(this.resolveToday());
    const value = this.value();
    this.loadDraft(value?.preset === 'last24h' ? this.currentLast24Hours() : value);
    this.isOpen.set(true);
    this.dialog().nativeElement.showModal();
    this.focusDay(this.focusedDay());
  }

  close(): void {
    this.dialog().nativeElement.close();
  }

  /** `close` del diálogo: llega igual por Escape, por el botón o al aplicar. */
  onClosed(): void {
    this.isOpen.set(false);
    this.hoveredDay.set(null);
  }

  /** Tocar el fondo (el propio `<dialog>`, no su contenido) cierra sin aplicar. */
  onDialogClick(event: MouseEvent): void {
    event.stopPropagation();
    if (event.target === this.dialog().nativeElement) this.close();
  }

  selectDay(day: string): void {
    const start = this.start();
    const end = this.end();
    const picked = this.pickedEdge();
    // Un día elegido a mano después de «24H» es el día completo.
    if (this.preset() === 'last24h') this.resetTimes();
    this.preset.set('custom');
    this.focusedDay.set(day);
    if (this.activeEdge() === 'end') {
      if (!start || day >= start) {
        this.end.set(day);
      } else if (picked) {
        // «Hasta» elegido a propósito antes del inicio: el inicio ya no aplica.
        this.start.set(null);
        this.end.set(day);
      } else {
        this.start.set(day);
      }
    } else {
      this.start.set(day);
      // Con el rango completo, un día nuevo empieza otro rango.
      if (end && (day > end || (start && !picked))) this.end.set(null);
    }
    this.pickedEdge.set(null);
    this.hoveredDay.set(null);
  }

  pickEdge(edge: RangeEdge): void {
    this.pickedEdge.set(edge);
    const day = edge === 'start' ? this.start() : this.end();
    if (!day) return;
    this.focusedDay.set(day);
    this.showDay(day);
  }

  /** Quita un extremo: el rango queda sin límite por ese lado. */
  clearEdge(edge: RangeEdge): void {
    if (edge === 'start') {
      this.start.set(null);
      this.startTime.set(RANGE_DAY_START);
    } else {
      this.end.set(null);
      this.endTime.set(RANGE_DAY_END);
    }
    this.preset.set('custom');
    this.pickedEdge.set(null);
  }

  selectShortcut(shortcut: RangeShortcut): void {
    if (shortcut.preset === 'last24h') {
      this.loadDraft(this.currentLast24Hours());
      return;
    }
    const range = resolveShortcut(shortcut, this.today(), this.presetRange());
    // Las horas de «24H» son suyas: no pasan al siguiente atajo.
    if (range) this.loadDraft(range, this.preset() === 'last24h');
  }

  /** Una hora cambiada a mano deja de ser la ventana móvil de «24H». */
  editTime(edge: RangeEdge, time: string): void {
    (edge === 'start' ? this.startTime : this.endTime).set(time);
    if (this.preset() === 'last24h') this.preset.set('custom');
  }

  clear(): void {
    this.start.set(null);
    this.end.set(null);
    this.resetTimes();
    this.preset.set('custom');
    this.pickedEdge.set(null);
  }

  apply(): void {
    if (!this.canApply()) return;
    this.rangeChange.emit(this.draft() ?? { start_date: '', end_date: '' });
    this.close();
  }

  moveMonths(amount: number): void {
    const { year, month } = this.firstMonth();
    const next = new Date(year, month + amount, 1);
    this.firstMonth.set({ year: next.getFullYear(), month: next.getMonth() });
    // El tabulador debe seguir llegando a un día visible.
    this.focusedDay.set(toLocalDateString(next));
  }

  hoverDay(day: string | null): void {
    this.hoveredDay.set(day);
  }

  isEdge(day: string): boolean {
    return day === this.start() || day === this.end();
  }

  /** Día dentro del rango elegido, o del que quedaría al tocar el día señalado. */
  isInRange(day: string): boolean {
    const hovered = this.hoveredDay();
    const start = this.start() ?? (this.activeEdge() === 'start' ? hovered : null);
    const end = this.end() ?? (this.activeEdge() === 'end' ? hovered : null);
    return !!start && !!end && day >= start && day <= end;
  }

  onGridKeydown(event: KeyboardEvent): void {
    const current = this.focusedDay();
    const weekday = new Date(`${current}T00:00:00`).getDay();
    const yearStep = event.shiftKey ? 12 : 1;
    const targets: Record<string, () => string> = {
      ArrowLeft: () => addDays(current, -1),
      ArrowRight: () => addDays(current, 1),
      ArrowUp: () => addDays(current, -7),
      ArrowDown: () => addDays(current, 7),
      Home: () => addDays(current, -weekday),
      End: () => addDays(current, 6 - weekday),
      PageUp: () => shiftMonth(current, -yearStep),
      PageDown: () => shiftMonth(current, yearStep),
    };
    const target = targets[event.key]?.();
    if (!target) return;
    event.preventDefault();
    this.focusDay(target);
    if (!!this.start() !== !!this.end()) this.hoveredDay.set(target);
  }

  private focusDay(day: string): void {
    this.focusedDay.set(day);
    this.showDay(day);
    afterNextRender(
      () =>
        this.dialog()
          .nativeElement.querySelector<HTMLButtonElement>(`[data-day="${day}"]`)
          ?.focus(),
      { injector: this.injector },
    );
  }

  /** Mueve los meses visibles lo mínimo para que el día se vea. */
  private showDay(day: string): void {
    const { year, month } = monthOf(day);
    const first = this.firstMonth();
    const offset = (year - first.year) * 12 + (month - first.month);
    const visible = this.twoMonths() ? 2 : 1;
    if (offset < 0) this.firstMonth.set({ year, month });
    else if (offset >= visible) {
      const next = new Date(year, month - visible + 1, 1);
      this.firstMonth.set({ year: next.getFullYear(), month: next.getMonth() });
    }
  }

  private loadDraft(value: DateRangeFilter | undefined, resetTimes = true): void {
    const from = value?.start_date || null;
    const to = value?.end_date || null;
    this.start.set(from && rangeDay(from));
    this.end.set(to && rangeDay(to));
    this.preset.set(value?.preset ?? 'custom');
    this.pickedEdge.set(null);
    if (resetTimes) {
      this.startTime.set((from && rangeTime(from)) || RANGE_DAY_START);
      this.endTime.set((to && rangeTime(to)) || RANGE_DAY_END);
    }
    // El fin queda a la vista, a la derecha: lo reciente es lo más consultado.
    const anchor = this.end() ?? this.start() ?? this.today();
    const { year, month } = monthOf(anchor);
    const first = new Date(year, month - (this.twoMonths() ? 1 : 0), 1);
    this.firstMonth.set({ year: first.getFullYear(), month: first.getMonth() });
    this.focusedDay.set(anchor);
  }

  private resetTimes(): void {
    this.startTime.set(RANGE_DAY_START);
    this.endTime.set(RANGE_DAY_END);
  }

  private currentLast24Hours(): DateRangeFilter {
    return resolveLast24Hours(this.timezone());
  }

  private edgeLabel(day: string | null): string {
    return day ? shortDay(day) : 'Sin límite';
  }

  private resolveToday(): string {
    const tz = this.timezone();
    if (tz) {
      try {
        return storeToday(tz);
      } catch {
        // Zona inválida: se usa el día del navegador.
      }
    }
    return toLocalDateString();
  }
}
