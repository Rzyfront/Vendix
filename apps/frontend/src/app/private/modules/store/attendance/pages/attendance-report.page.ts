import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  linkedSignal,
  signal,
  viewChild,
} from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  CardComponent,
  type FilterConfig,
  type FilterValues,
  type ItemListCardConfig,
  ListSearchBarComponent,
  OptionsDropdownComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  type TableAction,
  type TableColumn,
} from '../../../../../shared/components';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { DateRangeFilterComponent } from '../../../../../shared/components/date-range-filter/date-range-filter.component';
import { PaginationComponent } from '../../../../../shared/components/pagination/pagination.component';
import {
  type StickyHeaderActionButton,
  StickyHeaderComponent,
} from '../../../../../shared/components/sticky-header/sticky-header.component';
import type { DateRangeFilter } from '../../../../../shared/interfaces/date-range-filter.interface';
import { ReportDownloadService } from '../../../../../shared/services/report-download.service';
import { formatPanelDateTime, rangeDay, storeToday } from '../../../../../shared/utils/date.util';
import { resolvePresetRange } from '../../../../../shared/utils/date-range-presets.util';
import { ExportButtonComponent } from '../../analytics/components/export-button/export-button.component';
import { FILTER_LABELS, day, delay, duration } from '../attendance-format';
import {
  ATTENDANCE_CORRECT,
  type AttendanceQuery,
  type AttendanceRow,
  type RowFilter,
} from '../attendance.models';
import { AttendanceLiveComponent } from '../components/attendance-live.component';
import { AttendanceRecordModalComponent } from '../components/attendance-record-modal.component';
import { AttendanceApiService } from '../services/attendance-api.service';
import { initialPageSize } from '../../../../../shared/utils/panel-reading.util';

const LIMIT = 25;
const EMPTY = '—';

const STATUS_BADGE: NonNullable<TableColumn['badgeConfig']> = {
  type: 'custom',
  size: 'sm',
  colorMap: {
    'A tiempo': '#16a34a',
    Tarde: '#d97706',
    Ausente: '#dc2626',
    'Sin marcar': '#6b7280',
    'Sin evaluar': '#6b7280',
  },
};

/** Una fila con los mismos textos de las columnas del Excel. */
interface ReportRow {
  key: string;
  work_date: string;
  user_name: string;
  check_in: string;
  check_out: string;
  worked: string;
  status: string;
  late: string;
  unscored_note: string;
  check_out_type: string;
  corrected: string;
  source: AttendanceRow;
}

/** QUI-1375 · Reporte de asistencia: por día y persona, y quién está ahora. */
@Component({
  selector: 'app-attendance-report-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AttendanceLiveComponent,
    AttendanceRecordModalComponent,
    ButtonComponent,
    CardComponent,
    DateRangeFilterComponent,
    ExportButtonComponent,
    ListSearchBarComponent,
    OptionsDropdownComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
    StickyHeaderComponent,
  ],
  template: `
    <app-sticky-header
      title="Asistencia"
      icon="calendar-check"
      [tabs]="tabs"
      [activeTab]="tab()"
      [actions]="headerActions()"
      (tabChanged)="tab.set($event)"
      (actionClicked)="register()"
    />

    <div class="space-y-4 py-4">
      @if (tab() === 'ahora') {
        <app-attendance-live (picked)="open($event)" />
      } @else {
        <div class="stats-container">
          <app-stats
            title="Registros"
            [value]="summary()?.total ?? 0"
            iconName="users"
            [loading]="loading()"
          />
          <app-stats
            title="Tarde"
            [value]="summary()?.late ?? 0"
            iconName="clock"
            [loading]="loading()"
          />
          <app-stats
            title="Ausencias"
            [value]="summary()?.absent ?? 0"
            iconName="user-x"
            [loading]="loading()"
          />
          <app-stats title="Horas" [value]="worked()" iconName="timer" [loading]="loading()" />
        </div>

        <app-card [responsive]="true" [padding]="false" customClasses="md:min-h-[500px]">
          <div class="flex flex-wrap items-center gap-2 p-3 md:p-4">
            <vendix-date-range-filter
              class="w-full md:w-auto md:max-w-md"
              [value]="range()"
              [calendar]="true"
              [emptyWhenUnset]="true"
              (valueChange)="onRange($event)"
            />
            <app-options-dropdown
              [adaptive]="true"
              [filters]="filters()"
              [filterValues]="filterValues()"
              [isLoading]="loading()"
              (filterChange)="onFilters($event)"
              (clearAllFilters)="onFilters({})"
            />
            <vendix-export-button
              [loading]="exporting()"
              [disabled]="loading()"
              (export)="download()"
            />
          </div>

          <div class="px-2 pb-2 md:px-4 md:pb-4">
            @if (error()) {
              <div class="flex flex-col items-center gap-3 p-8 text-center" role="alert">
                <p class="text-sm text-text-secondary">{{ error() }}</p>
                <app-button variant="outline" size="sm" (clicked)="page$.reload()"
                  >Reintentar</app-button
                >
              </div>
            } @else {
              <app-responsive-data-view
                [data]="rows()"
                [columns]="columns"
                [actions]="actions"
                [cardConfig]="card"
                [loading]="loading()"
                rowIdKey="key"
                emptyIcon="calendar-check"
                emptyTitle="Sin registros"
                emptyMessage="No hay asistencia con estos filtros"
                emptyDescription="Cambia las fechas o los filtros."
                (rowClick)="open($event.source)"
              />
              <app-pagination
                [currentPage]="page()"
                [totalPages]="data()?.totalPages ?? 0"
                [total]="data()?.total ?? 0"
                [limit]="limit"
                (pageChange)="page.set($event)"
              />
            }
          </div>
        </app-card>
      }
    </div>

    @if (modal(); as current) {
      <app-attendance-record-modal
        [row]="current.row"
        [people]="people()"
        (closed)="modal.set(null)"
        (corrected)="onCorrected()"
      />
    }
  `,
})
export class AttendanceReportPage {
  private readonly api = inject(AttendanceApiService);
  private readonly auth = inject(AuthFacade);
  private readonly downloads = inject(ReportDownloadService);
  private readonly live = viewChild(AttendanceLiveComponent);

  protected readonly limit = initialPageSize(LIMIT);
  protected readonly tabs = [
    { id: 'reporte', label: 'Reporte' },
    { id: 'ahora', label: 'Quién está ahora' },
  ];
  protected readonly tab = signal('reporte');
  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() =>
    this.auth.hasPermission(ATTENDANCE_CORRECT)
      ? [{ id: 'register', label: 'Registrar', icon: 'plus', variant: 'primary' }]
      : [],
  );
  protected readonly modal = signal<{ row: AttendanceRow | null } | null>(null);
  protected readonly exporting = signal(false);

  protected readonly range = signal<DateRangeFilter>({
    start_date: '',
    end_date: '',
    ...resolvePresetRange('thisMonth', storeToday(this.api.timezone())),
  });
  protected readonly person = signal<number | null>(null);
  protected readonly status = signal<RowFilter | null>(null);

  private readonly query = computed<AttendanceQuery>(() => {
    const { start_date, end_date } = this.range();
    return {
      ...(start_date && { date_from: rangeDay(start_date) }),
      ...(end_date && { date_to: rangeDay(end_date) }),
      ...(this.person() && { user_id: this.person()! }),
      ...(this.status() && { status: this.status()! }),
    };
  });
  /** Otro filtro vuelve a la primera página. */
  protected readonly page = linkedSignal({ source: this.query, computation: () => 1 });

  protected readonly page$ = rxResource({
    params: () =>
      this.tab() === 'reporte' ? { ...this.query(), page: this.page(), limit: this.limit } : undefined,
    stream: ({ params }) => this.api.records(params),
  });
  private readonly people$ = rxResource({ stream: () => this.api.people() });

  protected readonly data = computed(() => (this.page$.hasValue() ? this.page$.value() : null));
  protected readonly summary = computed(() => this.data()?.summary);
  protected readonly loading = this.page$.isLoading;
  protected readonly error = computed(() => {
    const error = this.page$.error();
    // Un recurso envuelve lo que no es `Error`; la causa es la respuesta del servidor.
    return error ? parseApiError(error.cause ?? error).userMessage : '';
  });
  protected readonly people = computed(() => (this.people$.hasValue() ? this.people$.value() : []));
  protected readonly worked = computed(() => duration(this.summary()?.worked_minutes ?? 0));

  protected readonly rows = computed<ReportRow[]>(() =>
    (this.data()?.rows ?? []).map((row) => ({
      key: `${row.work_date}-${row.user_id}`,
      work_date: day(row.work_date),
      user_name: row.user_name,
      check_in: this.at(row.check_in_at),
      check_out: this.at(row.check_out_at),
      worked: duration(row.worked_minutes) || EMPTY,
      status: FILTER_LABELS[row.status],
      late: row.late_minutes > 0 ? delay(row.late_minutes) : EMPTY,
      unscored_note: row.unscored_note || EMPTY,
      check_out_type: !row.check_in_at
        ? EMPTY
        : row.is_open
          ? 'Sin salida'
          : row.automatic_check_out
            ? 'Automática'
            : 'Marcada',
      corrected: row.corrected ? 'Sí' : 'No',
      source: row,
    })),
  );

  protected readonly filters = computed<FilterConfig[]>(() => [
    {
      key: 'person',
      label: 'Persona',
      type: 'select',
      placeholder: 'Todas',
      searchable: true,
      options: this.people().map(({ id, name }) => ({ value: String(id), label: name })),
    },
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      placeholder: 'Todos',
      options: Object.entries(FILTER_LABELS).map(([value, label]) => ({ value, label })),
    },
  ]);
  protected readonly filterValues = computed<FilterValues>(() => ({
    person: this.person() ? String(this.person()) : null,
    status: this.status(),
  }));

  protected readonly columns: TableColumn[] = [
    { key: 'work_date', label: 'Fecha', priority: 1 },
    { key: 'user_name', label: 'Persona', priority: 1 },
    { key: 'check_in', label: 'Entrada', priority: 1 },
    { key: 'check_out', label: 'Salida', priority: 1 },
    { key: 'worked', label: 'Tiempo total', align: 'right', priority: 2 },
    { key: 'status', label: 'Estado', badge: true, badgeConfig: STATUS_BADGE, priority: 1 },
    { key: 'late', label: 'Retraso', align: 'right', priority: 2 },
    { key: 'unscored_note', label: 'Motivo', priority: 3 },
    { key: 'check_out_type', label: 'Tipo de salida', priority: 3 },
    { key: 'corrected', label: 'Corregida', align: 'center', priority: 3 },
  ];
  protected readonly card: ItemListCardConfig = {
    titleKey: 'user_name',
    subtitleKey: 'work_date',
    badgeKey: 'status',
    badgeConfig: STATUS_BADGE,
    detailKeys: [
      { key: 'check_in', label: 'Entrada', icon: 'log-in' },
      { key: 'check_out', label: 'Salida', icon: 'log-out' },
      { key: 'worked', label: 'Tiempo total', icon: 'timer' },
      { key: 'late', label: 'Retraso', icon: 'clock' },
      { key: 'unscored_note', label: 'Motivo', icon: 'info' },
      { key: 'check_out_type', label: 'Tipo de salida', icon: 'user-check' },
      { key: 'corrected', label: 'Corregida', icon: 'pencil' },
    ],
  };
  protected readonly actions: TableAction[] = [
    {
      label: 'Ver',
      icon: 'eye',
      variant: 'ghost',
      action: (row: ReportRow) => this.open(row.source),
    },
  ];

  protected onRange(range: DateRangeFilter): void {
    this.range.set(range ?? { start_date: '', end_date: '' });
  }

  protected onFilters(values: FilterValues): void {
    this.person.set(Number(values['person']) || null);
    this.status.set((values['status'] as RowFilter) || null);
  }

  protected open(row: AttendanceRow): void {
    this.modal.set({ row });
  }

  protected register(): void {
    this.modal.set({ row: null });
  }

  protected onCorrected(): void {
    this.modal.set(null);
    this.page$.reload();
    this.live()?.load();
  }

  protected download(): void {
    this.downloads.download(
      this.api.export(this.query()),
      { base: 'asistencia', range: this.range(), dayOnly: true },
      this.exporting,
    );
  }

  private at(iso: string | null): string {
    return iso ? formatPanelDateTime(iso, this.api.timezone()) : EMPTY;
  }
}
