import { Component, DestroyRef, computed, effect, inject, input, model, output, signal, untracked, viewChild } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  EmptyStateComponent,
  IconComponent,
  InputsearchComponent,
  PaginationComponent,
  SelectorComponent,
  SpinnerComponent,
  type SelectorOption,
} from '../../../../../../shared/components';
import { DateRangeFilterComponent } from '../../../../../../shared/components/date-range-filter/date-range-filter.component';
import type { DateRangeFilter } from '../../../../../../shared/interfaces/date-range-filter.interface';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';
import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import {
  CampaignChannel,
  CampaignHistoryStatus,
  CrmCampaign,
  CrmSegment,
} from '../shared/crm-segments.interface';
import { formatColombiaDateTime, formatDateTime } from '../shared/crm.utils';
import {
  CAMPAIGN_CHANNEL_COPY,
  CAMPAIGN_CHANNEL_ICONS,
  CAMPAIGN_CHANNEL_LABELS,
  CAMPAIGN_STATUS_META,
  campaignChannels,
  campaignSenderLabel,
  formatUsd,
} from './segments.utils';

/** While a send of the page is going out its figures move: read again this often. */
const LIVE_MS = 15_000;

/**
 * «Historial de envíos» (QUI-1482): every send, apart from the saved
 * campaigns, with who sent it, to whom, its results and its cost.
 */
@Component({
  selector: 'app-crm-campaign-history',
  standalone: true,
  imports: [
    BadgeComponent,
    ButtonComponent,
    DateRangeFilterComponent,
    EmptyStateComponent,
    IconComponent,
    InputsearchComponent,
    PaginationComponent,
    SelectorComponent,
    SpinnerComponent,
  ],
  template: `
    <div class="mb-4 flex flex-col gap-3" data-testid="history-filters">
      <app-inputsearch
        placeholder="Buscar por campaña o cliente..."
        ariaLabel="Buscar envíos por campaña o cliente"
        [debounceTime]="300"
        (searchChange)="setSearch($event)"
      ></app-inputsearch>
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4 xl:items-end">
        <app-selector
          ariaLabel="Filtrar por canal"
          [options]="channelOptions()"
          [value]="channel()"
          (valueChange)="setChannel($event)"
        ></app-selector>
        <app-selector
          ariaLabel="Filtrar por estado"
          [options]="statusOptions"
          [value]="status()"
          (valueChange)="setStatus($event)"
        ></app-selector>
        <app-selector
          ariaLabel="Filtrar por segmento"
          searchPlaceholder="Buscar segmento"
          [searchable]="true"
          [options]="segmentOptions()"
          [value]="segmentId() ?? ''"
          (valueChange)="setSegment($event)"
        ></app-selector>
        <vendix-date-range-filter
          [calendar]="true"
          [emptyWhenUnset]="true"
          presetRange="fullPeriod"
          [value]="range()"
          (valueChange)="setRange($event)"
        ></vendix-date-range-filter>
      </div>
      @if (filtered()) {
        <div class="flex flex-wrap items-center justify-between gap-2 text-sm text-[var(--color-text-secondary)]">
          <span aria-live="polite">{{ total() }} {{ total() === 1 ? 'envío' : 'envíos' }} con estos filtros</span>
          <app-button variant="ghost" size="sm" (clicked)="clearFilters()">
            <app-icon name="x" [size]="14" slot="icon"></app-icon>
            Quitar filtros
          </app-button>
        </div>
      }
    </div>

    @if (error()) {
      <app-empty-state
        icon="alert-triangle"
        title="No pudimos cargar el historial"
        [description]="error()!"
        [showActionButton]="false"
        [showRefreshButton]="true"
        (refreshClick)="load()"
      ></app-empty-state>
    } @else if (loading() && !rows().length) {
      <div class="flex justify-center py-10"><app-spinner></app-spinner></div>
    } @else if (!rows().length) {
      <app-empty-state
        icon="history"
        [title]="filtered() ? 'Sin resultados' : 'Aún no hay envíos'"
        [description]="
          filtered()
            ? 'Ningún envío coincide con la búsqueda y los filtros.'
            : 'Aquí queda cada campaña que envíes o programes, con sus resultados.'
        "
        [showActionButton]="false"
      ></app-empty-state>
    } @else {
      <ul class="flex flex-col divide-y divide-[var(--color-border)]" role="list" [attr.aria-busy]="loading()">
        @for (row of rows(); track row.id) {
          <li>
            <button
              type="button"
              data-testid="history-row"
              class="flex w-full min-w-0 flex-col gap-2 rounded-xl py-3 text-left hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] md:px-2"
              (click)="opened.emit(row.id)"
            >
              <span class="flex w-full items-start justify-between gap-3">
                <span class="min-w-0">
                  <span class="block break-words text-sm font-semibold text-[var(--color-text-primary)]">{{ row.name }}</span>
                  <span class="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[var(--color-text-secondary)]">
                    <span class="inline-flex items-center gap-1">
                      <app-icon [name]="channelIcons[row.channel]" [size]="12"></app-icon>
                      {{ channelLabels[row.channel] }}
                    </span>
                    <span class="inline-flex items-center gap-1">
                      <app-icon name="calendar" [size]="12"></app-icon>
                      {{ when(row) }}
                    </span>
                    @if (sender(row); as name) {
                      <span class="inline-flex min-w-0 items-center gap-1">
                        <app-icon name="user" [size]="12" class="shrink-0"></app-icon>
                        <span class="break-words">{{ row.status === 'scheduled' ? 'Programó' : 'Envió' }}: {{ name }}</span>
                      </span>
                    }
                    <span class="inline-flex min-w-0 items-center gap-1">
                      <app-icon name="users" [size]="12" class="shrink-0"></app-icon>
                      <span class="break-words">{{ segmentNames(row) }}</span>
                    </span>
                  </span>
                </span>
                <app-badge class="shrink-0" [variant]="statusMeta[row.status].variant">{{ statusMeta[row.status].label }}</app-badge>
              </span>
              <span class="grid w-full grid-cols-3 gap-x-3 gap-y-1 text-xs text-[var(--color-text-secondary)] sm:flex sm:flex-wrap sm:gap-x-5">
                @for (figure of figures(row); track figure.label) {
                  <span [class.text-error]="figure.bad">
                    <strong class="text-sm" [class.text-text-primary]="!figure.bad">{{ figure.value }}</strong>
                    {{ figure.label }}
                  </span>
                }
              </span>
              @if (row.waiting_until) {
                <span class="text-xs text-[var(--color-text-secondary)]">
                  Lo que falta sale el {{ colombiaTime(row.waiting_until) }}, por el horario legal de publicidad.
                </span>
              }
              @if (row.failure_reason) {
                <span class="text-xs text-[var(--color-error)]">No salió: {{ row.failure_reason }}</span>
              }
            </button>
          </li>
        }
      </ul>
      @if (totalPages() > 1) {
        <div class="mt-4 flex justify-center">
          <app-pagination
            [currentPage]="page()"
            [totalPages]="totalPages()"
            [total]="total()"
            [limit]="limit"
            infoStyle="page"
            (pageChange)="page.set($event)"
          ></app-pagination>
        </div>
      }
    }
  `,
})
export class CampaignHistoryComponent {
  private readonly api = inject(CrmSegmentsService);
  private readonly gate = inject(AccessGateService);
  private readonly searchBox = viewChild(InputsearchComponent);

  readonly segments = input<CrmSegment[]>([]);
  /** Segment filter; a segment row opens the history with it set. */
  readonly segmentId = model<number | null>(null);
  /** Changes when a send was made, moved or cancelled elsewhere on the page. */
  readonly version = input(0);
  readonly opened = output<number>();

  protected readonly limit = initialPageSize(25);
  protected readonly rows = signal<CrmCampaign[]>([]);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly page = signal(1);
  protected readonly total = signal(0);
  protected readonly totalPages = signal(1);

  protected readonly search = signal('');
  protected readonly channel = signal<CampaignChannel | ''>('');
  protected readonly status = signal<CampaignHistoryStatus | ''>('');
  protected readonly range = signal<DateRangeFilter | undefined>(undefined);
  protected readonly filtered = computed(
    () => !!(this.search() || this.channel() || this.status() || this.range() || this.segmentId()),
  );

  protected readonly colombiaTime = formatColombiaDateTime;
  protected readonly channelIcons = CAMPAIGN_CHANNEL_ICONS;
  protected readonly channelLabels = CAMPAIGN_CHANNEL_LABELS;
  protected readonly statusMeta = CAMPAIGN_STATUS_META;
  protected readonly sender = (row: CrmCampaign) => campaignSenderLabel(row.sent_by);

  protected readonly channelOptions = computed<SelectorOption[]>(() => [
    { value: '', label: 'Todos los canales' },
    ...campaignChannels(this.gate.loyaltyAvailable()).map((value) => ({ value, label: CAMPAIGN_CHANNEL_LABELS[value] })),
  ]);
  protected readonly statusOptions: SelectorOption[] = [
    { value: '', label: 'Todos los estados' },
    ...(['scheduled', 'sending', 'sent', 'failed', 'cancelled'] as const).map((value) => ({
      value,
      label: CAMPAIGN_STATUS_META[value].label,
    })),
  ];
  protected readonly segmentOptions = computed<SelectorOption[]>(() => [
    { value: '', label: 'Todos los segmentos' },
    ...this.segments().map((segment) => ({ value: segment.id, label: segment.name })),
  ]);

  private seq = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    let segment = untracked(this.segmentId);
    effect(() => {
      this.page();
      this.search();
      this.channel();
      this.status();
      this.range();
      this.version();
      const wanted = this.segmentId();
      untracked(() => {
        // The segment also changes from outside: the list starts again.
        if (wanted !== segment) {
          segment = wanted;
          this.page.set(1);
        }
        void this.load();
      });
    });
    inject(DestroyRef).onDestroy(() => {
      this.seq += 1;
      clearTimeout(this.timer);
    });
  }

  protected setSearch(value: string): void {
    const search = (value ?? '').trim();
    if (search === this.search()) return;
    this.search.set(search);
    this.page.set(1);
  }

  protected setChannel(value: string | number | null): void {
    this.channel.set((value ?? '') as CampaignChannel | '');
    this.page.set(1);
  }

  protected setStatus(value: string | number | null): void {
    this.status.set((value ?? '') as CampaignHistoryStatus | '');
    this.page.set(1);
  }

  protected setSegment(value: string | number | null): void {
    this.segmentId.set(value ? Number(value) : null);
  }

  protected setRange(value: DateRangeFilter): void {
    this.range.set(value?.start_date || value?.end_date ? value : undefined);
    this.page.set(1);
  }

  protected clearFilters(): void {
    // Also drops a search still waiting its debounce.
    this.searchBox()?.setValue('');
    this.search.set('');
    this.channel.set('');
    this.status.set('');
    this.range.set(undefined);
    this.segmentId.set(null);
    this.page.set(1);
  }

  protected when(row: CrmCampaign): string {
    if (row.status === 'scheduled') return `Sale el ${formatDateTime(row.scheduled_at)}`;
    return formatDateTime(row.started_at || row.scheduled_at || row.created_at);
  }

  protected segmentNames(row: CrmCampaign): string {
    return row.segments.length ? row.segments.map((segment) => segment.name).join(', ') : 'Segmentos eliminados';
  }

  private readLabel(row: CrmCampaign): string {
    const { one, many } = CAMPAIGN_CHANNEL_COPY[row.channel].read;
    return row.recipients_read === 1 ? one : many;
  }

  protected figures(row: CrmCampaign): Array<{ label: string; value: string | number; bad?: boolean }> {
    const cost = {
      label: row.cost_is_estimated ? 'costo estimado' : 'costo',
      value: formatUsd(row.cost),
    };
    // Nobody received it yet: zeros would read as a failure.
    if (row.status === 'scheduled') return [cost];
    const copy = CAMPAIGN_CHANNEL_COPY[row.channel];
    return [
      { label: row.recipients_total === 1 ? 'destinatario' : 'destinatarios', value: row.recipients_total },
      { label: row.recipients_sent === 1 ? copy.sent.one : copy.sent.many, value: row.recipients_sent },
      ...(copy.arrivals
        ? [{ label: row.recipients_delivered === 1 ? 'entregado' : 'entregados', value: row.recipients_delivered ?? 0 }]
        : []),
      ...(copy.reads
        ? [{ label: this.readLabel(row), value: row.recipients_read ?? 0 }]
        : []),
      { label: row.recipients_failed === 1 ? 'fallido' : 'fallidos', value: row.recipients_failed, bad: row.recipients_failed > 0 },
      ...(row.recipients_pending ? [{ label: 'en proceso', value: row.recipients_pending }] : []),
      cost,
    ];
  }

  async load(): Promise<void> {
    const seq = ++this.seq;
    clearTimeout(this.timer);
    this.loading.set(true);
    this.error.set(null);
    try {
      const result = await firstValueFrom(
        this.api.campaignHistory({
          page: this.page(),
          limit: this.limit,
          search: this.search(),
          channel: this.channel(),
          status: this.status(),
          segment_id: this.segmentId(),
          date_from: this.range()?.start_date,
          date_to: this.range()?.end_date,
        }),
      );
      if (seq !== this.seq) return;
      this.rows.set(result.data);
      this.total.set(result.total);
      this.totalPages.set(result.totalPages);
    } catch (error) {
      if (seq !== this.seq) return;
      this.rows.set([]);
      this.error.set(parseApiError(error).userMessage);
    } finally {
      if (seq === this.seq) {
        this.loading.set(false);
        this.follow();
      }
    }
  }

  private follow(): void {
    if (!this.rows().some((row) => row.status === 'sending')) return;
    this.timer = setTimeout(() => (document.hidden ? this.follow() : void this.load()), LIVE_MS);
  }
}
