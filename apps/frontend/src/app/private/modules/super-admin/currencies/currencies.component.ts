import {Component, OnInit, inject, signal,
  DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';


import {
  Currency,
  CurrencyQueryDto,
  CurrencyStats,
  CurrencyState} from './interfaces';
import { CurrenciesService } from './services/currencies.service';
import {
  CurrencyCreateModalComponent,
  CurrencyEditModalComponent} from './components/index';

// Import components from shared
import {
  TableComponent,
  TableColumn,
  TableAction,
  ListSearchBarComponent,
  ButtonComponent,
  StatsComponent,
  SelectorComponent,
  SelectorOption,
  DialogService,
  ToastService,
  ResponsiveDataViewComponent,
  ItemListCardConfig,
  PaginationComponent,
  EmptyStateComponent,
  CardComponent} from '../../../../shared/components/index';

import {
  ReactiveFormsModule,
  FormBuilder,
  FormGroup} from '@angular/forms';
import { initialPageSize } from '../../../../shared/utils/panel-reading.util';

@Component({
  selector: 'app-currencies',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    CurrencyCreateModalComponent,
    CurrencyEditModalComponent,
    EmptyStateComponent,
    ResponsiveDataViewComponent,
    ListSearchBarComponent,
    ButtonComponent,
    StatsComponent,
    SelectorComponent,
    PaginationComponent,
    CardComponent
],
  templateUrl: './currencies.component.html',
  styleUrls: ['./currencies.component.css']})
export class CurrenciesComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  // Services
  private currenciesService = inject(CurrenciesService);
  private fb = inject(FormBuilder);
  private dialogService = inject(DialogService);
  private toastService = inject(ToastService);

  // State
  currencies = signal<Currency[]>([]);
  currencyStats = signal<CurrencyStats | null>(null);
  isLoading = signal<boolean>(false);
  selectedCurrency = signal<Currency | null>(null);

  // Modal state
  showCreateModal = signal<boolean>(false);
  showEditModal = signal<boolean>(false);
  isSubmitting = signal<boolean>(false);

  // Pagination
  pagination = { page: 1, limit: initialPageSize(10), total: 0, totalPages: 0 };
// Form for filters
  filterForm: FormGroup = this.fb.group({
    search: [''],
    state: ['']});

  // Table configuration
  tableColumns: TableColumn[] = [
    { key: 'code', label: 'Código', sortable: true, priority: 1 },
    { key: 'name', label: 'Nombre', sortable: true, priority: 2 },
    { key: 'symbol', label: 'Símbolo', sortable: true, priority: 2 },
    { key: 'decimal_places', label: 'Decimales', sortable: true, priority: 3 },
    {
      key: 'format_style',
      label: 'Formato',
      sortable: true,
      priority: 3,
      transform: (value: string) => {
        const map: Record<string, string> = {
          'comma_dot': '1,234.56',
          'dot_comma': '1.234,56',
          'space_comma': '1 234,56'};
        return map[value] || value;
      }},
    {
      key: 'state',
      label: 'Estado',
      sortable: true,
      badge: true,
      priority: 2,
      badgeConfig: {
        type: 'status',
        size: 'sm'},
      transform: (value: string) => this.formatState(value)},
  ];

  // Card configuration for mobile
  cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleKey: 'code',
    badgeKey: 'state',
    badgeConfig: { type: 'status', size: 'sm' },
    badgeTransform: (value: string) => this.formatState(value),
    detailKeys: [
      { key: 'symbol', label: 'Símbolo' },
      { key: 'decimal_places', label: 'Decimales' },
    ]};

  tableActions: TableAction[] = [
    {
      label: 'Editar',
      icon: 'edit',
      opensDetail: true,
      action: (currency: Currency) => this.editCurrency(currency),
      variant: 'info'},
    {
      label: 'Eliminar',
      icon: 'trash-2',
      action: (currency: Currency) => this.confirmDelete(currency),
      variant: 'danger'},
  ];

  // Selector options mapping
  stateOptions: SelectorOption[] = [
    { value: '', label: 'Todos los estados' },
    { value: CurrencyState.ACTIVE, label: 'Activas' },
    { value: CurrencyState.INACTIVE, label: 'Inactivas' },
    { value: CurrencyState.DEPRECATED, label: 'Obsoletas' },
  ];

  constructor() {}

  ngOnInit(): void {
    this.refreshCurrencies();

    // Subscribe to form changes
    this.filterForm.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.pagination.page = 1;
        this.loadCurrencies();
      });
  }
loadCurrencies(): void {
    this.isLoading.set(true);
    const filters = this.filterForm.value;
    const query: CurrencyQueryDto = {
      page: this.pagination.page,
      limit: this.pagination.limit,
      search: filters.search || undefined,
      state: filters.state || undefined};

    this.currenciesService
      .getCurrencies(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.currencies.set(response.data || []);
          if (response.meta) {
            this.pagination.total = response.meta.total || 0;
            this.pagination.totalPages =
              response.meta.total_pages ||
              Math.ceil(this.pagination.total / this.pagination.limit);
          }
        },
        error: (error) => {
          console.error('Error loading currencies:', error);
          this.currencies.set([]);
          this.toastService.error('Error al cargar monedas');
        }})
      .add(() => {
        this.isLoading.set(false);
      });
  }

  loadCurrencyStats(): void {
    this.currenciesService
      .getCurrencyStats()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          if (response.success && response.data) {
            this.currencyStats.set(response.data);
          }
        },
        error: (error) => {
          console.error('Error loading currency stats:', error);
        }});
  }

  onSearchChange(searchTerm: string): void {
    this.filterForm.patchValue({ search: searchTerm });
  }

  onPageChange(page: number): void {
    this.pagination.page = page;
    this.loadCurrencies();
  }

  onSortChange(column: string, direction: 'asc' | 'desc' | null): void {
    // Implementation can be added here if service supports sorting
    this.loadCurrencies();
  }

  refreshCurrencies(): void {
    this.loadCurrencies();
    this.loadCurrencyStats();
  }

  // Modal methods
  openCreateModal(): void {
    this.showCreateModal.set(true);
  }

  createCurrency(currencyData: any): void {
    this.isSubmitting.set(true);
    this.currenciesService
      .createCurrency(currencyData)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.showCreateModal.set(false);
          this.refreshCurrencies();
          this.toastService.success('Moneda creada exitosamente');
        },
        error: (error) => {
          console.error('Error creating currency:', error);
          this.toastService.error(
            error.error?.message || 'Error al crear la moneda',
          );
        }})
      .add(() => {
        this.isSubmitting.set(false);
      });
  }

  editCurrency(currency: Currency): void {
    this.selectedCurrency.set(currency);
    this.showEditModal.set(true);
  }

  updateCurrency(currencyData: any): void {
    const currentCurrency = this.selectedCurrency();
    if (!currentCurrency) return;

    this.isSubmitting.set(true);
    this.currenciesService
      .updateCurrency(currentCurrency.code, currencyData)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.showEditModal.set(false);
          this.selectedCurrency.set(null);
          this.refreshCurrencies();
          this.toastService.success('Moneda actualizada exitosamente');
        },
        error: (error) => {
          console.error('Error updating currency:', error);
          this.toastService.error(
            error.error?.message || 'Error al actualizar la moneda',
          );
        }})
      .add(() => {
        this.isSubmitting.set(false);
      });
  }

  confirmDelete(currency: Currency): void {
    this.dialogService
      .confirm({
        title: 'Eliminar Moneda',
        message: `¿Estás seguro de que deseas eliminar la moneda "${currency.code}"? Esta acción no se puede deshacer.`,
        confirmText: 'Eliminar',
        cancelText: 'Cancelar',
        confirmVariant: 'danger'})
      .then((confirmed) => {
        if (confirmed) {
          this.deleteCurrency(currency.code);
        }
      });
  }

  deleteCurrency(code: string): void {
    this.currenciesService
      .deleteCurrency(code)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.refreshCurrencies();
          this.toastService.success('Moneda eliminada exitosamente');
        },
        error: (error) => {
          console.error('Error deleting currency:', error);
          this.toastService.error(
            error.error?.message || 'Error al eliminar la moneda',
          );
        }});
  }

  formatState(state: string): string {
    const stateMap: Record<string, string> = {
      [CurrencyState.ACTIVE]: 'Activa',
      [CurrencyState.INACTIVE]: 'Inactiva',
      [CurrencyState.DEPRECATED]: 'Obsoleta'};
    return stateMap[state] || state;
  }
}
