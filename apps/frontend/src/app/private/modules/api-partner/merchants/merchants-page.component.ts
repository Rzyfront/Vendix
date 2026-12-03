import { Component, DestroyRef, computed, inject, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { catchError, of, Subject, switchMap } from 'rxjs';
import {
  CardComponent,
  EmptyStateComponent,
  InputsearchComponent,
  ItemListCardConfig,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StickyHeaderComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../shared/components/index';
import { PartnerMerchantsService } from '../services/partner-merchants.service';
import type { CreatedMerchant, MerchantListItem } from '../interfaces/partner.interface';
import { AddMerchantModalComponent } from './add-merchant-modal.component';
import {
  formatCutoff,
  MERCHANT_STATUS_LABEL,
  MerchantStatusTone,
  merchantStatus,
  PAY_TO_EMIT_NOTICE,
} from './merchant-status.util';

type MerchantRow = MerchantListItem & {
  nit_label: string;
  status_key: string;
  status_text: string;
  cutoff_label: string;
};

/**
 * «Comercios» (S4, B1, B2, D10): every comercio of the partner, searchable by
 * NIT or name, with its status and its cut-off date (P31). No limit of
 * comercios, no document counter (H1).
 */
@Component({
  selector: 'app-partner-merchants-page',
  standalone: true,
  imports: [
    FormsModule,
    StickyHeaderComponent,
    CardComponent,
    InputsearchComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    EmptyStateComponent,
    AddMerchantModalComponent,
  ],
  template: `
    <div class="w-full overflow-x-hidden">
      <app-sticky-header
        title="Comercios"
        subtitle="Los comercios a los que les facturas"
        icon="store"
        [actions]="[{ id: 'create', label: 'Agregar comercio', icon: 'plus', variant: 'primary' }]"
        (actionClicked)="openCreate()"
      />

      <app-card [responsive]="true" [padding]="false" overflow="visible">
        <div
          class="sticky top-header-tabs z-10 bg-background px-2 py-1.5 md:static md:bg-transparent md:px-6 md:py-4 md:border-b md:border-border"
        >
          <div class="flex flex-col gap-2 md:flex-row md:justify-between md:items-center md:gap-4">
            <h2 class="text-sm font-bold text-text-secondary tracking-wide md:text-lg md:font-semibold md:text-text-primary">
              Comercios ({{ totalItems() }})
            </h2>
            <app-inputsearch
              class="w-full md:w-72"
              size="sm"
              placeholder="Buscar por NIT o nombre"
              [debounceTime]="300"
              [ngModel]="search()"
              (ngModelChange)="onSearch($event)"
            />
          </div>
        </div>

        @if (!loading() && rows().length === 0) {
          <app-empty-state
            icon="store"
            [title]="search() ? 'Sin resultados' : 'Aún no tienes comercios'"
            [description]="
              search()
                ? 'Ningún comercio coincide con ese NIT o nombre.'
                : 'Agrega tu primer comercio para configurar su DIAN y su emisión.'
            "
            actionButtonText="Agregar comercio"
            [showActionButton]="!search()"
            (actionClick)="openCreate()"
          />
        } @else {
          <div class="px-2 pb-2 pt-3 md:p-4">
            <app-responsive-data-view
              [data]="rows()"
              [columns]="columns"
              [cardConfig]="cardConfig"
              [actions]="actions"
              [loading]="loading()"
              emptyMessage="Sin comercios"
              emptyIcon="store"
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

    <app-add-merchant-modal [(isOpen)]="createOpen" (created)="onCreated($event)" />
  `,
})
export class PartnerMerchantsPageComponent implements OnInit {
  private readonly merchants = inject(PartnerMerchantsService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly items = signal<MerchantListItem[]>([]);
  readonly loading = signal(false);
  readonly search = signal('');
  readonly filters = signal({ page: 1, limit: 10 });
  readonly totalItems = signal(0);
  readonly createOpen = signal(false);

  readonly totalPages = computed(
    () => Math.ceil(this.totalItems() / this.filters().limit) || 1,
  );

  readonly rows = computed<MerchantRow[]>(() =>
    this.items().map((m) => {
      const status = merchantStatus(m.status_label, m.current_period_end);
      return {
        ...m,
        nit_label: m.nit ? (m.dv ? `${m.nit}-${m.dv}` : m.nit) : '—',
        status_key: status.tone,
        status_text: status.label,
        cutoff_label: m.current_period_end ? formatCutoff(m.current_period_end) : '—',
      };
    }),
  );

  readonly columns: TableColumn[] = [
    { key: 'name', label: 'Comercio', priority: 1 },
    { key: 'nit_label', label: 'NIT', priority: 1, width: '150px' },
    {
      key: 'status_key',
      label: 'Estado',
      priority: 1,
      badge: true,
      badgeConfig: { type: 'status' },
      transform: (_v: unknown, row?: MerchantRow) => row?.status_text ?? '',
    },
    { key: 'plan_name', label: 'Plan', priority: 3, defaultValue: '—' },
    { key: 'cutoff_label', label: 'Corte', priority: 2, width: '170px' },
  ];

  readonly actions: TableAction[] = [
    { label: 'Abrir ficha', icon: 'eye', variant: 'info', action: (row: MerchantRow) => this.open(row) },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleKey: 'nit_label',
    avatarFallbackIcon: 'store',
    avatarShape: 'square',
    badgeKey: 'status_key',
    badgeConfig: { type: 'status', size: 'sm' },
    badgeTransform: (tone: MerchantStatusTone) => MERCHANT_STATUS_LABEL[tone] ?? '',
    detailKeys: [{ key: 'cutoff_label', label: 'Corte', icon: 'calendar-clock' }],
  };

  /**
   * Each load cancels the previous request (switchMap), so a late answer of
   * an older search term never overwrites the newest one.
   */
  private readonly reload$ = new Subject<void>();

  constructor() {
    this.reload$
      .pipe(
        switchMap(() => {
          const { page, limit } = this.filters();
          return this.merchants.list({ q: this.search(), page, limit }).pipe(
            catchError((err) => {
              this.toast.error(err?.error?.message || 'No se pudieron cargar los comercios');
              return of(null);
            }),
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => {
        this.items.set(res?.data ?? []);
        this.totalItems.set(res ? (res.meta?.total ?? res.data?.length ?? 0) : 0);
        this.loading.set(false);
      });
  }

  ngOnInit(): void {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.reload$.next();
  }

  onSearch(term: string): void {
    this.search.set(term ?? '');
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.load();
  }

  onPageChange(page: number): void {
    this.filters.update((f) => ({ ...f, page }));
    this.load();
  }

  openCreate(): void {
    this.createOpen.set(true);
  }

  onCreated(merchant: CreatedMerchant): void {
    // K9: a new comercio is not paid yet; the ficha shows how to pay it.
    this.toast.success(`Comercio agregado. ${PAY_TO_EMIT_NOTICE}`);
    void this.router.navigate(['/admin/merchants', merchant.id]);
  }

  open(row: MerchantListItem): void {
    void this.router.navigate(['/admin/merchants', row.id]);
  }
}
