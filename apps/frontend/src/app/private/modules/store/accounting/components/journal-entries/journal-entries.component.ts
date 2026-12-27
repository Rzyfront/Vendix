import { Component, DestroyRef, TemplateRef, inject, computed, signal, viewChild } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { environment } from '../../../../../../../environments/environment';
import { AccountingService } from '../../services/accounting.service';
import { Store } from '@ngrx/store';
import { Observable, map } from 'rxjs';

import { JournalEntry } from '../../interfaces/accounting.interface';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  selectEntries,
  selectEntriesLoading,
  selectEntriesMeta,
  selectPage,
  selectAdvancedFilters,
} from '../../state/selectors/accounting.selectors';
import {
  EMPTY_ADVANCED_FILTERS,
  JournalEntryAdvancedFilters,
  JournalEntryAdvancedFiltersComponent,
} from './journal-entry-advanced-filters/journal-entry-advanced-filters.component';
import { ACCOUNTING_FILTER_LABELS, ENTRY_TYPE_OPTIONS } from '../shared/accounting-filter.labels';
import * as AccountingActions from '../../state/actions/accounting.actions';
import { JournalEntryCreateComponent } from './journal-entry-create/journal-entry-create.component';
import { JournalEntryDetailComponent } from './journal-entry-detail/journal-entry-detail.component';
import { EntrySourceLinkComponent } from './entry-source-link/entry-source-link.component';
import {
  CardComponent,
  ListSearchBarComponent,
  StatsComponent,
  ResponsiveDataViewComponent,
  PaginationComponent,
  TableColumn,
  TableAction,
  ItemListCardConfig,
  FilterConfig,
  DropdownAction,
  FilterValues,
} from '../../../../../../shared/components/index';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';
import { openDocumentFromQuery } from '../../../../../../shared/utils/open-document-from-query.util';
import { reloadOnPageSizeChange } from '../../../../../../shared/utils/panel-reading.util';
import { injectImportEntry } from '../../../../../../shared/services/import-entry';
import { ImportButtonComponent } from '../../../settings/imports/components/import-button/import-button.component';
import { ImportModuleNoticeComponent } from '../../../settings/imports/components/import-module-notice/import-module-notice.component';

interface EntryStats {
  total: number;
  draft: number;
  posted: number;
  voided: number;
}

@Component({
  selector: 'vendix-journal-entries',
  standalone: true,
  imports: [
    CardComponent,
    ListSearchBarComponent,
    StatsComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    JournalEntryCreateComponent,
    JournalEntryDetailComponent,
    EntrySourceLinkComponent,
    JournalEntryAdvancedFiltersComponent,
    ImportButtonComponent,
    ImportModuleNoticeComponent,
  ],
  template: `
    <div class="w-full">
      <!-- Stats: Sticky on mobile, static on desktop -->
      <div
        class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent"
      >
        @if (stats(); as stats) {
          <app-stats
            title="Total Asientos"
            [value]="stats.total"
            smallText="Registros en el período"
            iconName="file-text"
            iconBgColor="bg-blue-100"
            iconColor="text-blue-600"
            [clickable]="false"
          ></app-stats>
          <app-stats
            title="Borradores"
            [value]="stats.draft"
            smallText="Pendientes de contabilizar"
            iconName="edit"
            iconBgColor="bg-amber-100"
            iconColor="text-amber-600"
            [clickable]="false"
          ></app-stats>
          <app-stats
            title="Contabilizados"
            [value]="stats.posted"
            smallText="Registrados en libros"
            iconName="check-circle"
            iconBgColor="bg-emerald-100"
            iconColor="text-emerald-600"
            [clickable]="false"
          ></app-stats>
          <app-stats
            title="Anulados"
            [value]="stats.voided"
            smallText="Asientos revertidos"
            iconName="x-circle"
            iconBgColor="bg-red-100"
            iconColor="text-red-600"
            [clickable]="false"
          ></app-stats>
          <!-- FT1 · RT1.4: calidad de datos -->
          <app-stats
            title="Sin documento origen"
            [value]="without_source_count()"
            smallText="Asientos sin documento enlazado"
            iconName="alert-triangle"
            iconBgColor="bg-gray-100"
            iconColor="text-gray-600"
            [clickable]="true"
            (click)="filterWithoutSource()"
          ></app-stats>
        }
      </div>

      <!-- Unified Container: Search Header + Data -->
      <app-card [responsive]="true" [padding]="false">
        <!-- Search Header -->
        <app-list-search-bar
          label="Asientos contables"
          placeholder="Buscar asientos..."
          (searchChange)="onSearchChange($event)"
          [filters]="filter_configs()"
          [filterValues]="filter_values()"
          [actions]="dropdown_actions"
          (filterChange)="onFilterChange($event)"
          (actionClick)="onActionClick($event)"
        >
          @if (importEntry.visible()) {
            <app-import-button (launch)="importEntry.open()" />
          }
          <ng-container ngProjectAs="[barBelow]">
            <!-- FT2 · RT2.1: tercero, cuenta, número de documento, fechas y montos -->
            <div class="mt-2">
              <vendix-journal-entry-advanced-filters
                scope="store"
                [filters]="advanced_filters()"
                (filtersChange)="onAdvancedFiltersChange($event)"
              ></vendix-journal-entry-advanced-filters>
            </div>
          </ng-container>
        </app-list-search-bar>

        @if (importEntry.visible()) {
          <app-import-module-notice
            target="journal_entries"
            [canImport]="true"
            (launch)="importEntry.open()"
          />
        }

        <!-- Data Content -->
        <div class="relative p-2 md:p-4">
          <app-responsive-data-view
            [data]="entries() || []"
            [columns]="columns()"
            [cardConfig]="card_config"
            [actions]="table_actions"
            [loading]="loading()"
            emptyMessage="No se encontraron asientos contables"
            emptyIcon="file-text"
            (rowClick)="onRowClick($event)"
          ></app-responsive-data-view>

          <!-- Pagination -->
          @if (meta(); as meta) {
            @if (meta && meta.totalPages > 1) {
              <div class="mt-4 border-t border-border pt-4">
                <app-pagination
                  [currentPage]="page()"
                  [totalPages]="meta.totalPages"
                  [total]="meta.total"
                  (pageChange)="onPageChange($event)"
                ></app-pagination>
              </div>
            }
          }
        </div>
      </app-card>

      <!-- FT1 · RT1.2: origen con enlace al documento en la lista -->
      <ng-template #sourceCell let-row>
        <vendix-entry-source-link [source]="row.source" />
      </ng-template>

      <!-- Create Modal -->
      <vendix-journal-entry-create
        [(isOpen)]="is_create_modal_open"
      ></vendix-journal-entry-create>

      <!-- Detail Modal -->
      <vendix-journal-entry-detail
        [(isOpen)]="is_detail_modal_open"
        [entry]="selected_entry()"
      ></vendix-journal-entry-detail>
    </div>
  `,
})
export class JournalEntriesComponent {
  /** «Importar» (importador), a la izquierda de «Nuevo Asiento». */
  protected readonly importEntry = injectImportEntry('journal_entries');

  private store = inject(Store);
  private http = inject(HttpClient);
  private currencyService = inject(CurrencyFormatService);
  private accountingService = inject(AccountingService);
  private destroyRef = inject(DestroyRef);

  /** FT1 · RT1.4: asientos «Sin documento origen» (reporte de calidad de datos). */
  readonly without_source_count = signal(0);

  // State via toSignal
  readonly entries = toSignal(this.store.select(selectEntries), {
    initialValue: [] as JournalEntry[],
  });
  readonly loading = toSignal(this.store.select(selectEntriesLoading), {
    initialValue: false,
  });
  readonly meta = toSignal(this.store.select(selectEntriesMeta), {
    initialValue: null,
  });
  readonly page = toSignal(this.store.select(selectPage), { initialValue: 1 });
  readonly advanced_filters = toSignal(this.store.select(selectAdvancedFilters), {
    initialValue: { ...EMPTY_ADVANCED_FILTERS } as JournalEntryAdvancedFilters,
  });

  // Stats computed from entries
  readonly stats = computed(() => {
    const entries = this.entries();
    return {
      total: entries.length,
      draft: entries.filter((e) => e.status === 'draft').length,
      posted: entries.filter((e) => e.status === 'posted').length,
      voided: entries.filter((e) => e.status === 'voided').length,
    };
  });

  readonly is_create_modal_open = signal(false);
  readonly is_detail_modal_open = signal(false);
  readonly selected_entry = signal<JournalEntry | null>(null);
  readonly filter_values = signal<FilterValues>({});

  /** FT1 · RT1.4: tipos de documento origen (del backend, sin duplicar etiquetas). */
  private readonly source_document_type_options = signal<Array<{ value: string; label: string }>>([]);
  /** FV6 fix2 (P2-4): centros de costo de la tienda para el filtro (por código, nunca id). */
  private readonly cost_center_options = signal<Array<{ value: string; label: string }>>([]);

  readonly filter_configs = computed<FilterConfig[]>(() => [
    {
      key: 'source_status',
      label: 'Origen',
      type: 'select',
      options: [
        { value: '', label: 'Todos los orígenes' },
        { value: 'without_source', label: 'Sin documento origen' },
        { value: 'manual', label: 'Manual' },
      ],
    },
    {
      key: 'source_document_type',
      label: 'Tipo de documento',
      type: 'select',
      options: [{ value: '', label: 'Todos los documentos' }, ...this.source_document_type_options()],
    },
    {
      key: 'entry_type',
      label: ACCOUNTING_FILTER_LABELS.entry_type,
      type: 'select',
      options: [{ value: '', label: ACCOUNTING_FILTER_LABELS.entry_type_all }, ...ENTRY_TYPE_OPTIONS],
    },
    {
      key: 'cost_center',
      label: ACCOUNTING_FILTER_LABELS.cost_center,
      type: 'select',
      options: [
        { value: '', label: ACCOUNTING_FILTER_LABELS.cost_center_any },
        ...this.cost_center_options(),
      ],
    },
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos los Estados' },
        { value: 'draft', label: 'Borrador' },
        { value: 'posted', label: 'Contabilizado' },
        { value: 'voided', label: 'Anulado' },
      ],
    },
  ]);

  dropdown_actions: DropdownAction[] = [
    {
      label: 'Nuevo Asiento',
      icon: 'plus',
      action: 'create',
      variant: 'primary',
    },
  ];

  table_actions: TableAction[] = [
    {
      label: 'Ver',
      icon: 'eye',
      variant: 'primary',
      action: (row: JournalEntry) => this.viewEntry(row),
    },
  ];

  private readonly source_cell = viewChild<TemplateRef<unknown>>('sourceCell');

  readonly columns = computed<TableColumn[]>(() => [
    { key: 'entry_number', label: 'Número', sortable: true, priority: 1 },
    {
      key: 'entry_date',
      label: 'Fecha',
      sortable: true,
      priority: 1,
      transform: (val: any) => (val ? formatDateOnlyUTC(val) : ''),
    },
    {
      key: 'entry_type',
      label: 'Tipo',
      priority: 2,
      transform: (_val: any, row?: JournalEntry) => row?.entry_type_label || 'Otro',
    },
    {
      key: 'source',
      label: 'Origen',
      priority: 2,
      template: this.source_cell(),
      transform: (val: any) => val?.display || 'Sin documento origen',
    },
    {
      key: 'source.third_party.name',
      label: 'Tercero',
      priority: 3,
      defaultValue: '—',
    },
    {
      key: 'cost_center',
      label: ACCOUNTING_FILTER_LABELS.cost_center,
      priority: 3,
      defaultValue: '—',
      transform: (_val: any, row?: JournalEntry) => this.getCostCentersLabel(row),
    },
    { key: 'description', label: 'Descripción', sortable: true, priority: 2 },
    {
      key: 'total_debit',
      label: 'Débito',
      sortable: true,
      align: 'right',
      priority: 1,
      transform: (val: any) => this.currencyService.format(Number(val) || 0),
    },
    {
      key: 'total_credit',
      label: 'Crédito',
      sortable: true,
      align: 'right',
      priority: 1,
      transform: (val: any) => this.currencyService.format(Number(val) || 0),
    },
    {
      key: 'status',
      label: 'Estado',
      align: 'center',
      priority: 1,
      badge: true,
      badgeConfig: {
        type: 'status',
      },
      transform: (val: any) => this.getStatusLabel(val),
    },
  ]);

  card_config: ItemListCardConfig = {
    titleKey: 'entry_number',
    subtitleKey: 'description',
    badgeKey: 'status',
    badgeConfig: {
      type: 'status',
      colorMap: {
        draft: 'warn',
        posted: 'success',
        voided: 'danger',
      },
    },
    badgeTransform: (val: any) => this.getStatusLabel(val),
    footerKey: 'total_debit',
    footerLabel: 'Total',
    footerStyle: 'prominent',
    footerTransform: (val: any) =>
      this.currencyService.format(Number(val) || 0),
    detailKeys: [
      {
        key: 'entry_date',
        label: 'Fecha',
        icon: 'calendar',
        transform: (val: any) => (val ? formatDateOnlyUTC(val) : '-'),
      },
      {
        key: 'entry_type_label',
        label: 'Tipo',
        icon: 'tag',
      },
      {
        key: 'source',
        label: 'Origen',
        icon: 'file-text',
        transform: (val: any) => val?.display || 'Sin documento origen',
      },
      {
        key: 'lines',
        label: ACCOUNTING_FILTER_LABELS.cost_center,
        icon: 'layers',
        transform: (_val: any, row?: JournalEntry) => this.getCostCentersLabel(row),
      },
    ],
  };

  constructor() {
    this.store.dispatch(AccountingActions.loadEntries());
    // Deep link of the undo of an import: `?entryId=` opens that entry.
    openDocumentFromQuery('entryId', (id) => this.accountingService.getJournalEntry(id), (entry) => this.viewEntry(entry));
    reloadOnPageSizeChange(() => this.store.dispatch(AccountingActions.loadEntries()));
    this.accountingService
      .getEntrySourceSummary()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.without_source_count.set(response.data?.without_source ?? 0),
        error: () => this.without_source_count.set(0),
      });
    this.accountingService
      .getSourceDocumentTypes()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.source_document_type_options.set(response.data ?? []),
        error: () => this.source_document_type_options.set([]),
      });
    this.http
      .get<{ data: Array<{ code: string; name: string; is_active: boolean }> }>(
        `${environment.apiUrl}/store/payroll/cost-centers`,
        { params: { include_inactive: 'true' } },
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) =>
          this.cost_center_options.set(
            (response?.data ?? []).map((c) => ({
              value: c.code,
              label: c.is_active
                ? c.name
                : `${c.name} (${ACCOUNTING_FILTER_LABELS.cost_center_inactive})`,
            })),
          ),
        error: () => this.cost_center_options.set([]),
      });
  }

  filterWithoutSource(): void {
    this.filter_values.set({ ...this.filter_values(), source_status: 'without_source' });
    this.store.dispatch(
      AccountingActions.setSourceStatusFilter({ source_status_filter: 'without_source' }),
    );
  }

  onSearchChange(term: string): void {
    this.store.dispatch(AccountingActions.setSearch({ search: term }));
  }

  onFilterChange(values: FilterValues): void {
    const updatedValues = { ...values };
    this.filter_values.set(updatedValues);
    const status_filter = (values['status'] as string) || '';
    this.store.dispatch(AccountingActions.setStatusFilter({ status_filter }));
    const source_status_filter = ((values['source_status'] as string) || '') as
      | ''
      | 'without_source'
      | 'manual';
    this.store.dispatch(AccountingActions.setSourceStatusFilter({ source_status_filter }));
    const source_document_type_filter = (values['source_document_type'] as string) || '';
    this.store.dispatch(AccountingActions.setSourceDocumentTypeFilter({ source_document_type_filter }));
    const entry_type_filter = (values['entry_type'] as string) || '';
    this.store.dispatch(AccountingActions.setEntryTypeFilter({ entry_type_filter }));
    const cost_center = String(values['cost_center'] ?? '').trim().toUpperCase();
    const current_advanced = this.advanced_filters();
    if ((current_advanced.cost_center ?? '') !== cost_center) {
      this.store.dispatch(
        AccountingActions.setAdvancedFilters({
          filters: { ...current_advanced, cost_center },
        }),
      );
    }
  }

  /** FT2 · RT2.1: filtros del panel «Más filtros». */
  onAdvancedFiltersChange(filters: JournalEntryAdvancedFilters): void {
    this.filter_values.set({
      ...this.filter_values(),
      cost_center: filters.cost_center ?? '',
    });
    this.store.dispatch(AccountingActions.setAdvancedFilters({ filters }));
  }

  /** FV6 fix2 (P2-4): centros de costo presentes en las líneas del asiento (por nombre, nunca ids). */
  getCostCentersLabel(entry?: JournalEntry): string {
    const names: string[] = [];
    const seen = new Set<string>();
    for (const line of entry?.lines ?? []) {
      const name = line.cost_center?.name?.trim();
      const key = line.cost_center?.code?.trim().toUpperCase() || name;
      if (!name || !key || seen.has(key)) continue;
      seen.add(key);
      names.push(name);
    }
    return names.length > 0 ? names.join(', ') : '—';
  }

  onActionClick(action: string): void {
    if (action === 'create') {
      this.is_create_modal_open.set(true);
    }
  }

  onRowClick(entry: JournalEntry): void {
    this.viewEntry(entry);
  }

  viewEntry(entry: JournalEntry): void {
    this.selected_entry.set(entry);
    this.is_detail_modal_open.set(true);
  }

  onPageChange(page: number): void {
    this.store.dispatch(AccountingActions.setPage({ page }));
  }

  getStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      draft: 'Borrador',
      posted: 'Contabilizado',
      voided: 'Anulado',
    };
    return labels[status] || status;
  }
}
