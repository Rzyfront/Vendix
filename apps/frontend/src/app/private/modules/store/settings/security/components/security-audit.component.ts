import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';
import { OptionsDropdownComponent } from '../../../../../../shared/components/options-dropdown/options-dropdown.component';
import {
  FilterConfig,
  FilterValues,
} from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { PaginationComponent } from '../../../../../../shared/components/pagination/pagination.component';
import {
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  TableColumn,
} from '../../../../../../shared/components/responsive-data-view/responsive-data-view.component';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import { StoreSecurityService } from '../services/store-security.service';
import {
  AUDIT_FILTER_ACTIONS,
  AuditEntry,
  SECURITY_PAGE_LIMIT,
  SecurityMeta,
  SecurityPerson,
  auditActionLabel,
  auditSubject,
  securityLoadError,
} from '../store-security.interface';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

/** Quién cambió qué y cuándo en la tienda. */
@Component({
  selector: 'app-security-audit',
  standalone: true,
  imports: [
    CardComponent,
    EmptyStateComponent,
    OptionsDropdownComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
  ],
  template: `
    <app-card [responsive]="true" [padding]="false">
      <div
        class="flex items-center justify-between gap-2 px-2 py-2 md:border-b md:border-border md:px-6 md:py-4"
      >
        <h2 class="text-sm font-semibold text-text-primary md:text-lg">
          Auditoría
        </h2>
        <app-options-dropdown
          [adaptive]="true"
          [filters]="filterConfigs()"
          [filterValues]="filterValues()"
          (filterChange)="onFilterChange($event)"
        ></app-options-dropdown>
      </div>

      <div class="px-2 pb-2 pt-3 md:p-4">
        @if (error(); as message) {
          <app-empty-state
            mode="error"
            size="sm"
            icon="shield-alert"
            [title]="message"
            (retry)="load()"
          ></app-empty-state>
        } @else {
          <app-responsive-data-view
            [data]="rows()"
            [columns]="columns"
            [cardConfig]="cardConfig"
            [loading]="loading()"
            emptyMessage="No hay movimientos con estos filtros"
            emptyIcon="history"
          ></app-responsive-data-view>
          <app-pagination
            [currentPage]="currentPage()"
            [totalPages]="totalPages()"
            [total]="totalItems()"
            [limit]="limit"
            (pageChange)="onPageChange($event)"
          ></app-pagination>
        }
      </div>
    </app-card>
  `,
  styles: [`:host { display: block; width: 100%; }`],
})
export class SecurityAuditComponent {
  private readonly security = inject(StoreSecurityService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);
  private request: Subscription | null = null;

  readonly limit = initialPageSize(SECURITY_PAGE_LIMIT);
  readonly rows = signal<AuditEntry[]>([]);
  readonly people = signal<SecurityPerson[]>([]);
  readonly meta = signal<SecurityMeta>({});
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly currentPage = signal(1);
  readonly filterValues = signal<FilterValues>({});
  readonly totalItems = computed(() => this.meta().total ?? 0);
  readonly totalPages = computed(() => Math.ceil(this.totalItems() / this.limit));

  readonly filterConfigs = computed<FilterConfig[]>(() => [
    {
      key: 'user_id',
      label: 'Persona',
      type: 'select',
      placeholder: 'Todas',
      options: this.people().map(({ id, name }) => ({
        value: String(id),
        label: name,
      })),
    },
    {
      key: 'action',
      label: 'Acción',
      type: 'select',
      placeholder: 'Todas',
      options: AUDIT_FILTER_ACTIONS.map((value) => ({
        value,
        label: auditActionLabel(value),
      })),
    },
    {
      key: 'date',
      label: 'Fecha',
      type: 'date-range',
      startKey: 'date_from',
      endKey: 'date_to',
      timezone: this.settings.timezone(),
      calendar: true,
      withTime: true,
      emptyWhenUnset: true,
    },
  ]);

  private readonly when = (value: string): string =>
    formatPanelDateTime(value, this.settings.timezone());
  private readonly subject = (_: unknown, row: AuditEntry): string =>
    auditSubject(row);
  private readonly orDash = (value: string | null): string => value || '—';

  readonly columns: TableColumn[] = [
    { key: 'user_name', label: 'Persona' },
    { key: 'action', label: 'Acción', transform: auditActionLabel },
    { key: 'resource', label: 'Dónde', transform: this.subject },
    { key: 'created_at', label: 'Fecha', transform: this.when },
    { key: 'ip_address', label: 'IP', transform: this.orDash },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'user_name',
    subtitleKey: 'action',
    subtitleTransform: (row: AuditEntry) =>
      `${auditActionLabel(row.action, row)} · ${auditSubject(row)}`,
    detailKeys: [
      { key: 'created_at', label: 'Fecha', icon: 'clock', transform: this.when },
      { key: 'ip_address', label: 'IP', icon: 'map-pin', transform: this.orDash },
    ],
  };

  constructor() {
    this.security
      .people()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (people) => this.people.set(people),
        // Sin la lista el filtro queda en «Todas»; la auditoría sigue.
        error: () => this.people.set([]),
      });
    this.load();
  }

  load(): void {
    const filters = this.filterValues();
    const text = (key: string): string | undefined => {
      const value = filters[key];
      return typeof value === 'string' && value ? value : undefined;
    };
    this.request?.unsubscribe();
    this.loading.set(true);
    this.error.set(null);
    this.request = this.security
      .audit({
        page: this.currentPage(),
        limit: this.limit,
        user_id: text('user_id'),
        action: text('action'),
        date_from: text('date_from'),
        date_to: text('date_to'),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data, meta }) => {
          this.rows.set(data);
          this.meta.set(meta);
          this.loading.set(false);
        },
        error: (err: unknown) => {
          this.rows.set([]);
          this.meta.set({});
          this.loading.set(false);
          this.error.set(securityLoadError(err));
        },
      });
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set(values);
    this.currentPage.set(1);
    this.load();
  }

  onPageChange(page: number): void {
    this.currentPage.set(page);
    this.load();
  }
}
