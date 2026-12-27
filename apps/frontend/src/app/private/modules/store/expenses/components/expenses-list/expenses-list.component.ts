import {
  Component,
  TemplateRef,
  computed,
  effect,
  inject,
  signal,
  input,
  output,
  viewChild,
} from '@angular/core';

import { Store } from '@ngrx/store';
import { toSignal } from '@angular/core/rxjs-interop';

import { Expense } from '../../interfaces/expense.interface';
import * as ExpensesActions from '../../state/actions/expenses.actions';
import {
  selectSearch,
  selectStateFilter,
  selectDateFrom,
  selectDateTo,
  selectExpensesMeta,
  selectPage,
} from '../../state/selectors/expenses.selectors';

import {
  ListSearchBarComponent,
  ButtonComponent,
  TableColumn,
  TableAction,
  ResponsiveDataViewComponent,
  ItemListCardConfig,
  FilterConfig,
  DropdownAction,
  FilterValues,
  IconComponent,
  PaginationComponent,
  EmptyStateComponent,
  CardComponent,
} from '../../../../../../shared/components/index';
import { ExpenseReceiptModalComponent } from '../expense-receipt/expense-receipt-modal.component';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { IMPORT_MENU_ACTION, injectImportEntry } from '../../../../../../shared/services/import-entry';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';
import { ImportModuleNoticeComponent } from '../../../settings/imports/components/import-module-notice/import-module-notice.component';

@Component({
  selector: 'app-expenses-list',
  standalone: true,
  imports: [
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    EmptyStateComponent,
    CardComponent,
    ImportModuleNoticeComponent,
    IconComponent,
    ExpenseReceiptModalComponent,
  ],
  templateUrl: './expenses-list.component.html',
})
export class ExpensesListComponent {
  readonly expenses = input<Expense[]>([]);
  readonly loading = input<boolean>(false);

  readonly create = output<void>();
  readonly edit = output<Expense>();
  readonly categories = output<void>();
  readonly scan = output<void>();
  readonly refresh = output<void>();

  private store = inject(Store);
  private currencyService = inject(CurrencyFormatService);
  /** «Importar» (importador); «Escanear Factura» sigue igual (D4, D11). */
  protected readonly importEntry = injectImportEntry('expenses');

  // Signals from store for current filter values
  readonly search = toSignal(this.store.select(selectSearch), {
    initialValue: '',
  });
  readonly stateFilter = toSignal(this.store.select(selectStateFilter), {
    initialValue: '',
  });
  readonly dateFrom = toSignal(this.store.select(selectDateFrom), {
    initialValue: '',
  });
  readonly dateTo = toSignal(this.store.select(selectDateTo), {
    initialValue: '',
  });
  readonly meta = toSignal(this.store.select(selectExpensesMeta), {
    initialValue: null,
  });
  readonly page = toSignal(this.store.select(selectPage), { initialValue: 1 });

  // Local tracking for template binding
  // Arranca con lo que hay en el store (sobrevive al salir y volver): si no,
  // la lista quedaba filtrada sin que la pantalla lo mostrara.
  readonly searchTerm = signal(this.search());
  readonly filterValues = signal<FilterValues>(this.storeFilterValues());

  constructor() {
    // Los filtros también se quitan desde fuera (al guardar un gasto, Vexi).
    effect(() => this.searchTerm.set(this.search()));
    effect(() => {
      if (!this.stateFilter() && !this.dateFrom() && !this.dateTo()) {
        this.filterValues.set({});
      }
    });
  }

  private storeFilterValues(): FilterValues {
    const values: FilterValues = {};
    if (this.stateFilter()) values['state'] = this.stateFilter();
    if (this.dateFrom()) values['date_from'] = this.dateFrom();
    if (this.dateTo()) values['date_to'] = this.dateTo();
    return values;
  }

  // Filter configuration for the options dropdown
  filterConfigs: FilterConfig[] = [
    {
      key: 'state',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos los Estados' },
        { value: 'pending', label: 'Pendiente' },
        { value: 'approved', label: 'Aprobado' },
        { value: 'paid', label: 'Pagado' },
        { value: 'rejected', label: 'Rechazado' },
        { value: 'cancelled', label: 'Cancelado' },
        { value: 'refunded', label: 'Reembolsado' },
      ],
    },
    {
      key: 'date',
      label: 'Fecha',
      type: 'date-range',
      calendar: true,
      emptyWhenUnset: true,
      startKey: 'date_from',
      endKey: 'date_to',
    },
  ];

  // Dropdown actions
  readonly dropdownActions = computed<DropdownAction[]>(() => [
    { label: 'Categorías', icon: 'folder', action: 'categories' },
    {
      label: 'Escanear Factura',
      icon: 'scan-line',
      action: 'scan',
      variant: 'primary',
    },
    {
      label: 'Nuevo Gasto',
      icon: 'plus',
      action: 'create',
      variant: 'primary',
    },
    ...(this.importEntry.visible() ? [IMPORT_MENU_ACTION] : []),
  ]);

  // Table actions
  tableActions: TableAction[] = [
    {
      label: 'Editar',
      icon: 'edit',
      variant: 'info',
      action: (row: Expense) => this.edit.emit(row),
    },
  ];

  // En celular no hay columnas: el comprobante se abre desde un botón más.
  mobileActions: TableAction[] = [
    ...this.tableActions,
    {
      label: 'Ver comprobante',
      icon: 'paperclip',
      variant: 'primary',
      show: (row: Expense) => !!row.receipt_url,
      action: (row: Expense) => this.openReceipt(row),
    },
  ];

  private readonly receiptCell = viewChild<TemplateRef<unknown>>('receiptCell');
  readonly receiptOpen = signal(false);
  readonly receiptExpenseId = signal<number | null>(null);

  // Table columns
  readonly columns = computed<TableColumn[]>(() => [
    { key: 'description', label: 'Descripción', sortable: true, priority: 1 },
    {
      key: 'amount',
      label: 'Monto',
      sortable: true,
      align: 'right',
      priority: 1,
      transform: (val: any) => this.currencyService.format(Number(val) || 0),
    },
    {
      key: 'expense_date',
      label: 'Fecha',
      sortable: true,
      align: 'center',
      priority: 2,
      transform: (val: any) => (val ? formatDateOnlyUTC(val) : ''),
    },
    {
      key: 'expense_categories.name',
      label: 'Categoría',
      defaultValue: 'Sin categoría',
      priority: 2,
    },
    {
      key: 'state',
      label: 'Estado',
      align: 'center',
      priority: 1,
      badge: true,
      badgeConfig: {
        type: 'status',
        size: 'sm',
        colorMap: {
          pending: 'warn',
          approved: 'success',
          rejected: 'danger',
          paid: 'info',
          cancelled: 'default',
          refunded: 'warn',
        },
      },
      transform: (val: any) => this.getStateLabel(val),
    },
    {
      key: 'receipt_url',
      label: 'Comprobante',
      align: 'center',
      priority: 1,
      template: this.receiptCell(),
    },
  ]);

  // Card Config for mobile
  cardConfig: ItemListCardConfig = {
    titleKey: 'description',
    subtitleTransform: (item: any) =>
      item?.expense_categories?.name || 'Sin categoría',
    badgeKey: 'state',
    badgeConfig: {
      type: 'status',
      colorMap: {
        pending: 'warn',
        approved: 'success',
        rejected: 'danger',
        paid: 'info',
        cancelled: 'default',
      },
    },
    badgeTransform: (val: any) => this.getStateLabel(val),
    footerKey: 'amount',
    footerLabel: 'Monto',
    footerStyle: 'prominent',
    footerTransform: (val: any) =>
      this.currencyService.format(Number(val) || 0),
    detailKeys: [
      {
        key: 'expense_date',
        label: 'Fecha',
        icon: 'calendar',
        transform: (val: any) => (val ? formatDateOnlyUTC(val) : '-'),
      },
      {
        key: 'receipt_url',
        label: 'Comprobante',
        icon: 'paperclip',
        defaultValue: 'Falta',
        transform: (val: any) => (val ? 'Adjunto' : 'Falta'),
      },
    ],
  };

  // Event handlers — dispatch NgRx actions instead of local state
  onSearchChange(term: string): void {
    this.searchTerm.set(term);
    this.store.dispatch(ExpensesActions.setSearch({ search: term }));
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set({ ...values });
    const stateFilter = (values['state'] as string) || '';
    const dateFrom = (values['date_from'] as string) || '';
    const dateTo = (values['date_to'] as string) || '';
    // Only dispatch what changed to avoid duplicate list reloads
    if (stateFilter !== this.stateFilter()) {
      this.store.dispatch(ExpensesActions.setStateFilter({ stateFilter }));
    }
    if (dateFrom !== this.dateFrom() || dateTo !== this.dateTo()) {
      this.store.dispatch(ExpensesActions.setDateRange({ dateFrom, dateTo }));
    }
  }

  onClearFilters(): void {
    this.searchTerm.set('');
    this.filterValues.set({});
    this.store.dispatch(ExpensesActions.clearFilters());
  }

  onActionClick(action: string): void {
    switch (action) {
      case 'create':
        this.create.emit(undefined);
        break;
      case 'categories':
        this.categories.emit(undefined);
        break;
      case 'scan':
        this.scan.emit(undefined);
        break;
      case IMPORT_MENU_ACTION.action:
        this.importEntry.open();
        break;
    }
  }

  onRowClick(expense: Expense): void {
    this.edit.emit(expense);
  }

  openReceipt(expense: Expense): void {
    this.receiptExpenseId.set(expense.id);
    this.receiptOpen.set(true);
  }

  onPageChange(page: number): void {
    this.store.dispatch(ExpensesActions.setPage({ page }));
  }

  // Helpers
  getStateLabel(state: string): string {
    const labels: Record<string, string> = {
      pending: 'Pendiente',
      approved: 'Aprobado',
      rejected: 'Rechazado',
      paid: 'Pagado',
      cancelled: 'Cancelado',
      refunded: 'Reembolsado',
    };
    return labels[state] || state;
  }

  get hasFilters(): boolean {
    const values = this.filterValues();
    return !!(
      this.searchTerm() ||
      values['state'] ||
      values['date_from'] ||
      values['date_to']
    );
  }

  getEmptyStateTitle(): string {
    return this.hasFilters
      ? 'Ningún gasto coincide con sus filtros'
      : 'No hay gastos registrados';
  }

  getEmptyStateDescription(): string {
    return this.hasFilters
      ? 'Intente ajustar sus términos de búsqueda o filtros'
      : 'Comience creando su primer gasto.';
  }
}
