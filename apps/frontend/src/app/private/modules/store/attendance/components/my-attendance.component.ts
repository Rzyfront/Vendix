import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  linkedSignal,
  signal,
} from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';

import {
  BadgeComponent,
  type BadgeVariant,
} from '../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { DateRangeFilterComponent } from '../../../../../shared/components/date-range-filter/date-range-filter.component';
import { PaginationComponent } from '../../../../../shared/components/pagination/pagination.component';
import { SpinnerComponent } from '../../../../../shared/components/spinner/spinner.component';
import type { DateRangeFilter } from '../../../../../shared/interfaces/date-range-filter.interface';
import { rangeDay } from '../../../../../shared/utils/date.util';
import { STATUS_LABELS, clock, duration, longDay } from '../attendance-format';
import type { AttendanceRow, RowStatus } from '../attendance.models';
import { AttendanceApiService } from '../services/attendance-api.service';
import { initialPageSize } from '../../../../../shared/utils/panel-reading.util';

const LIMIT = 10;
const BADGE: Record<RowStatus, BadgeVariant> = {
  on_time: 'success',
  late: 'warning',
  absent: 'error',
  pending: 'neutral',
  unscored: 'neutral',
};

/** QUI-1375 · «Mi asistencia»: solo los días de quien la abre. */
@Component({
  selector: 'app-my-attendance',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [
    BadgeComponent,
    ButtonComponent,
    DateRangeFilterComponent,
    PaginationComponent,
    SpinnerComponent,
  ],
  template: `
    <vendix-date-range-filter
      class="mb-3 block w-full md:max-w-md"
      [value]="range()"
      [calendar]="true"
      [emptyWhenUnset]="true"
      (valueChange)="range.set($event)"
    />
    @if (records.error()) {
      <div class="flex flex-col items-center gap-3 p-8 text-center" role="alert">
        <p class="text-sm text-text-secondary">No pudimos cargar tu asistencia.</p>
        <app-button variant="outline" size="sm" (clicked)="records.reload()">Reintentar</app-button>
      </div>
    } @else if (records.isLoading()) {
      <div class="flex justify-center p-10"><app-spinner size="md" /></div>
    } @else {
      <ul class="divide-y divide-border rounded-2xl border border-border bg-surface">
        @for (row of data()?.rows; track row.work_date) {
          <li
            class="flex items-center justify-between gap-3 px-4 py-3"
            data-testid="my-attendance-row"
          >
            <div class="min-w-0">
              <p class="text-sm font-semibold text-text-primary first-letter:uppercase">
                {{ longDay(row.work_date) }}
              </p>
              <p class="text-xs text-text-secondary">{{ detail(row) }}</p>
            </div>
            <app-badge class="shrink-0 whitespace-nowrap" [variant]="badge[row.status]" size="xs">
              {{ row.late_minutes > 0 ? row.late_minutes + ' min tarde' : labels[row.status] }}
            </app-badge>
          </li>
        } @empty {
          <li class="px-4 py-8 text-center text-sm text-text-secondary">
            Aún no tienes registros.
          </li>
        }
      </ul>
      <app-pagination
        [currentPage]="page()"
        [totalPages]="data()?.totalPages ?? 0"
        [total]="data()?.total ?? 0"
        [limit]="limit"
        (pageChange)="page.set($event)"
      />
    }
  `,
})
export class MyAttendanceComponent {
  private readonly api = inject(AttendanceApiService);

  protected readonly limit = initialPageSize(LIMIT);
  protected readonly labels = STATUS_LABELS;
  protected readonly badge = BADGE;
  protected readonly longDay = longDay;

  protected readonly range = signal<DateRangeFilter>({ start_date: '', end_date: '' });
  protected readonly page = linkedSignal({ source: this.range, computation: () => 1 });
  protected readonly records = rxResource({
    params: () => {
      const { start_date, end_date } = this.range();
      return {
        date_from: start_date && rangeDay(start_date),
        date_to: end_date && rangeDay(end_date),
        page: this.page(),
        limit: this.limit,
      };
    },
    stream: ({ params }) => this.api.myRecords(params),
  });
  protected readonly data = computed(() => (this.records.hasValue() ? this.records.value() : null));

  protected detail(row: AttendanceRow): string {
    if (!row.check_in_at) return 'Sin entrada';
    const tz = this.api.timezone();
    const exit = row.check_out_at
      ? `Salida ${clock(row.check_out_at, tz)}${row.automatic_check_out ? ' (automática)' : ''}`
      : 'Sin salida';
    return [
      `Entrada ${clock(row.check_in_at, tz)}`,
      exit,
      ...(row.worked_minutes === null ? [] : [`${duration(row.worked_minutes)} h`]),
      ...(row.corrected ? ['Corregida'] : []),
    ].join(' · ');
  }
}
