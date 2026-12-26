import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import {
  CardComponent,
  EmptyStateComponent,
  DateRangePickerComponent,
  ItemListCardConfig,
  PaginationComponent,
  ResponsiveDataViewComponent,
  SelectorComponent,
  StickyHeaderComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../shared/components/index';
import type { SelectorOption } from '../../../../shared/components/selector/selector.component';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { PartnerDocumentsService } from '../services/partner-documents.service';
import { PartnerMerchantsService } from '../services/partner-merchants.service';
import type {
  MerchantListItem,
  PartnerDocument,
  PartnerDocumentFilters,
} from '../interfaces/partner.interface';
import { formatCutoff } from '../merchants/merchant-status.util';
import {
  DIAN_STATUS_BADGE,
  DIAN_STATUS_LABEL,
  DIAN_STATUS_OPTIONS,
  DOCUMENT_TYPE_LABEL,
  DOCUMENT_TYPE_OPTIONS,
} from './document-labels.util';
import { ListUrlConfig, ListUrlStateService, lastPageIfEmptied, urlDate, urlId, urlOneOf } from '../../../../shared/services/list-url-state.service';
import { initialPageSize } from '../../../../shared/utils/panel-reading.util';

export type DocumentRow = PartnerDocument & {
  type_text: string;
  dian_key: string;
  dian_text: string;
  date_text: string;
  total_text: string;
  number_text: string;
};

const ALL: SelectorOption = { value: '', label: 'Todos' };

const LIST_URL: ListUrlConfig = {
  path: '/admin/documents',
  rules: {
    store_id: urlId(),
    invoice_type: urlOneOf(DOCUMENT_TYPE_OPTIONS.map((o) => String(o.value))),
    dian_status: urlOneOf(DIAN_STATUS_OPTIONS.map((o) => String(o.value))),
    date_from: urlDate(),
    date_to: urlDate(),
  },
};

/**
 * «Documentos» (S17, H12): what every comercio emitted through the API, with
 * filters by comercio, type, DIAN status and dates. Read only: no counter
 * (H1) and no accounting (H12). Test-key documents are simulated and never
 * stored, so this list is production only (P26 = A).
 */
@Component({
  selector: 'app-partner-documents-page',
  standalone: true,
  imports: [
    StickyHeaderComponent,
    CardComponent,
    SelectorComponent,
    DateRangePickerComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    EmptyStateComponent,
  ],
  template: `
    <div class="w-full overflow-x-hidden">
      <app-sticky-header
        title="Documentos"
        subtitle="Lo que tus comercios emitieron ante la DIAN"
        icon="file-text"
      />

      <div class="space-y-4 p-2 md:p-4">
        <app-card [responsive]="true" overflow="visible">
          <div class="grid gap-3 md:grid-cols-4" data-testid="documents-filters">
            <app-selector
              label="Comercio"
              [options]="merchantOptions()"
              [value]="filters().store_id ?? ''"
              [searchable]="true"
              (valueChange)="setFilter('store_id', $event ? +$event : null)"
            />
            <app-selector
              label="Tipo"
              [options]="typeOptions"
              [value]="filters().invoice_type ?? ''"
              (valueChange)="setFilter('invoice_type', $event ? '' + $event : null)"
            />
            <app-selector
              label="Estado DIAN"
              [options]="dianOptions"
              [value]="filters().dian_status ?? ''"
              (valueChange)="setFilter('dian_status', $event ? '' + $event : null)"
            />
            <app-date-range-picker
              label="Fechas"
              [block]="true"
              [withTime]="true"
              [initialFrom]="filters().date_from ?? null"
              [initialTo]="filters().date_to ?? null"
              (dateRangeChange)="setDates($event)"
            />
          </div>
        </app-card>

        <app-card [responsive]="true" [padding]="false">
          @if (!loading() && rows().length === 0) {
            <app-empty-state
              icon="file-text"
              title="Sin documentos"
              description="Cuando tus comercios emitan por la API, sus documentos aparecen aquí."
              [showActionButton]="false"
            />
          } @else {
            <div class="px-2 pb-2 pt-3 md:p-4">
              <app-responsive-data-view
                [data]="rows()"
                [columns]="columns"
                [cardConfig]="cardConfig"
                [actions]="actions"
                [loading]="loading()"
                emptyMessage="Sin documentos"
                emptyIcon="file-text"
                (rowClick)="open($event)"
              />
              <app-pagination
                [currentPage]="filters().page"
                [totalPages]="totalPages()"
                [total]="totalItems()"
                [limit]="filters().limit"
                (pageChange)="onPageChange($event)"
              />
            </div>
          }
        </app-card>
      </div>
    </div>
  `,
})
export class PartnerDocumentsPageComponent implements OnInit {
  private readonly documents = inject(PartnerDocumentsService);
  private readonly merchants = inject(PartnerMerchantsService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly listUrl = inject(ListUrlStateService);
  private readonly destroyRef = inject(DestroyRef);

  readonly items = signal<PartnerDocument[]>([]);
  readonly merchantList = signal<MerchantListItem[]>([]);
  readonly loading = signal(false);
  readonly totalItems = signal(0);
  readonly filters = signal<PartnerDocumentFilters>({ page: 1, limit: initialPageSize(10) });

  readonly typeOptions = [ALL, ...DOCUMENT_TYPE_OPTIONS];
  readonly dianOptions = [ALL, ...DIAN_STATUS_OPTIONS];
  readonly merchantOptions = computed<SelectorOption[]>(() => [
    ALL,
    ...this.merchantList().map((m) => ({ value: m.id, label: m.name })),
  ]);
  readonly totalPages = computed(() => Math.ceil(this.totalItems() / this.filters().limit) || 1);

  readonly rows = computed<DocumentRow[]>(() =>
    this.items().map((d) => ({
      ...d,
      type_text: DOCUMENT_TYPE_LABEL[d.invoice_type] ?? d.invoice_type,
      dian_key: DIAN_STATUS_BADGE[d.dian_status] ?? 'inactive',
      dian_text: DIAN_STATUS_LABEL[d.dian_status] ?? d.dian_status,
      date_text: formatCutoff(d.issue_date),
      total_text: this.currency.format(d.total_amount),
      number_text: d.number || '—',
    })),
  );

  readonly columns: TableColumn[] = [
    { key: 'date_text', label: 'Fecha', priority: 2, width: '160px' },
    { key: 'store_name', label: 'Comercio', priority: 1, defaultValue: '—' },
    { key: 'type_text', label: 'Tipo', priority: 2 },
    { key: 'number_text', label: 'Número', priority: 1, width: '140px' },
    {
      key: 'dian_key',
      label: 'Estado DIAN',
      priority: 1,
      width: '130px',
      badge: true,
      badgeConfig: { type: 'status' },
      transform: (_v: unknown, row?: DocumentRow) => row?.dian_text ?? '',
    },
    { key: 'total_text', label: 'Total', priority: 1, width: '140px' },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'number_text',
    subtitleKey: 'store_name',
    avatarFallbackIcon: 'file-text',
    avatarShape: 'square',
    badgeKey: 'dian_status',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: {
        pending: '#d97706',
        accepted: '#16a34a',
        rejected: '#dc2626',
        error: '#dc2626',
        not_applicable: '#6b7280',
      },
    },
    badgeTransform: (value: string) => DIAN_STATUS_LABEL[value] ?? value,
    detailKeys: [
      { key: 'type_text', label: 'Tipo', icon: 'file' },
      { key: 'date_text', label: 'Fecha', icon: 'calendar' },
      { key: 'total_text', label: 'Total', icon: 'banknote' },
    ],
  };

  readonly actions: TableAction[] = [
    { label: 'Ver detalle', icon: 'eye', variant: 'info', action: (row: DocumentRow) => this.open(row) },
  ];

  ngOnInit(): void {
    this.currency.loadCurrency();
    const { page, values } = this.listUrl.read(LIST_URL);
    const { store_id, ...rest } = values;
    this.filters.update((f) => ({
      ...f,
      ...(rest as Partial<PartnerDocumentFilters>),
      ...(store_id ? { store_id: Number(store_id) } : {}),
      page,
    }));
    this.merchants
      .list({ q: '', page: 1, limit: 100 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (res) => this.merchantList.set(res.data ?? []), error: () => undefined });
    this.load();
  }

  setFilter<K extends 'store_id' | 'invoice_type' | 'dian_status'>(
    key: K,
    value: PartnerDocumentFilters[K] | null,
  ): void {
    if ((this.filters()[key] ?? null) === (value ?? null)) return;
    this.filters.update((f) => ({ ...f, [key]: value, page: 1 }));
    this.saveAndLoad();
  }

  /** Sólo «Desde», sólo «Hasta», ambos o ninguno, con hora opcional: una sola carga. */
  setDates({ from, to }: { from: string | null; to: string | null }): void {
    this.filters.update((f) => ({ ...f, date_from: from, date_to: to, page: 1 }));
    this.saveAndLoad();
  }

  onPageChange(page: number): void {
    this.filters.update((f) => ({ ...f, page }));
    this.saveAndLoad();
  }

  private saveAndLoad(): void {
    const { page, store_id, invoice_type, dian_status, date_from, date_to } = this.filters();
    this.listUrl.write(LIST_URL, {
      search: '',
      page,
      values: {
        store_id: store_id ? String(store_id) : null,
        invoice_type: invoice_type ?? null,
        dian_status: dian_status ?? null,
        date_from: date_from ?? null,
        date_to: date_to ?? null,
      },
    });
    this.load();
  }

  open(row: PartnerDocument): void {
    void this.router.navigate(['/admin/documents', row.id]);
  }

  load(): void {
    this.loading.set(true);
    this.documents
      .list(this.filters())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const last = lastPageIfEmptied(res.data?.length ?? 0, res.meta?.total, this.filters().page, this.filters().limit);
          if (last) {
            this.onPageChange(last);
            return;
          }
          this.items.set(res.data ?? []);
          this.totalItems.set(res.meta?.total ?? res.data?.length ?? 0);
          this.loading.set(false);
        },
        error: (err) => {
          this.items.set([]);
          this.totalItems.set(0);
          this.loading.set(false);
          this.toast.error(err?.error?.message || 'No se pudieron cargar los documentos');
        },
      });
  }
}
