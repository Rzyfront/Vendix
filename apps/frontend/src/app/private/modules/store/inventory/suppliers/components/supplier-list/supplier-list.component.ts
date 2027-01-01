import { Component, OnInit, computed, input, output, signal } from '@angular/core';


// Shared Components
import {
  TableColumn,
  TableAction,
  ListSearchBarComponent,
  ResponsiveDataViewComponent,
  ItemListCardConfig,
  FilterConfig,
  DropdownAction,
  FilterValues,
  PaginationComponent,
  EmptyStateComponent,
  CardComponent,
} from '../../../../../../../shared/components/index';

// Interfaces
import {
  Supplier,
  SupplierState,
  SUPPLIER_STATE_LABELS,
  SUPPLIER_STATE_COLORS,
} from '../../../interfaces';
import { IMPORT_MENU_ACTION, injectImportEntry } from '../../../../../../../shared/services/import-entry';
import { ImportModuleNoticeComponent } from '../../../../settings/imports/components/import-module-notice/import-module-notice.component';

@Component({
  selector: 'app-supplier-list',
  standalone: true,
  imports: [
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    EmptyStateComponent,
    ImportModuleNoticeComponent,
    CardComponent,
  ],
  templateUrl: './supplier-list.component.html',
})
export class SupplierListComponent implements OnInit {
  readonly suppliers = input<Supplier[]>([]);
  readonly isLoading = input(false);
  readonly totalItems = input(0);
  readonly currentPage = input(1);
  readonly totalPages = input(1);
  readonly limit = input(10);
  /**
   * When false, mutation UI (create button, row edit/delete) is hidden.
   * Driven by AuthFacade.operatingScope() in the parent component.
   */
  readonly canMutate = input(true);

  /** QUI-1331 — filtros con los que se vuelve del perfil. Solo cuentan al abrir. */
  readonly initialSearch = input('');
  readonly initialState = input('');

  readonly refresh = output<void>();
  readonly search = output<string>();
  readonly filter = output<FilterValues>();
  readonly create = output<void>();
  readonly edit = output<Supplier>();
  /** QUI-656 — abrir el perfil del proveedor (lectura). */
  readonly view = output<Supplier>();
  readonly delete = output<Supplier>();
  readonly sort = output<{
    column: string;
    direction: 'asc' | 'desc' | null;
  }>();
  readonly pageChange = output<number>();

  searchTerm = signal('');
  selectedStatus = signal('');

  // Filter configuration for the options dropdown.
  // "Todos" no incluye archivados — el backend los excluye salvo pedido
  // explícito, así que "Archivados" es la única forma de verlos.
  filterConfigs: FilterConfig[] = [
    {
      key: 'state',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'active', label: 'Activos' },
        { value: 'inactive', label: 'Inactivos' },
        { value: 'archived', label: 'Archivados' },
      ],
    },
  ];

  // Current filter values
  filterValues: FilterValues = {};

  /** Importador. */
  private readonly importEntry = injectImportEntry('suppliers');

  /** «Importar» crea proveedores: en modo solo lectura no sale. */
  protected readonly canImport = computed(() => this.canMutate() && this.importEntry.visible());

  // Dropdown actions — "Nuevo Proveedor" is hidden when mutations are disabled.
  readonly dropdownActions = computed<DropdownAction[]>(() => {
    const baseActions: DropdownAction[] = [
      { label: 'Refrescar', icon: 'refresh-cw', action: 'refresh' },
    ];
    if (this.canMutate()) {
      baseActions.push({
        label: 'Nuevo Proveedor',
        icon: 'plus',
        action: 'create',
        variant: 'primary',
      });
    }
    if (this.canImport()) baseActions.push(IMPORT_MENU_ACTION);
    return baseActions;
  });

  // Table Configuration
  tableColumns: TableColumn[] = [
    {
      key: 'code',
      label: 'Código',
      sortable: true,
      width: '100px',
      priority: 3,
    },
    { key: 'name', label: 'Nombre', sortable: true, priority: 1 },
    {
      key: 'contact_person',
      label: 'Contacto',
      defaultValue: '-',
      priority: 2,
    },
    { key: 'email', label: 'Email', defaultValue: '-', priority: 2 },
    { key: 'phone', label: 'Teléfono', defaultValue: '-', priority: 3 },
    {
      key: 'state',
      label: 'Estado',
      priority: 1,
      transform: (value: SupplierState) => SUPPLIER_STATE_LABELS[value] ?? '-',
      badge: true,
      badgeConfig: {
        // `custom` + colorMap porque `status` solo distingue dos estados.
        // El lookup usa el valor crudo del enum, no la etiqueta traducida.
        type: 'custom',
        colorMap: SUPPLIER_STATE_COLORS,
      },
    },
  ];

  // Row-level actions — empty when mutations are disabled (read-only mode).
  readonly tableActions = computed<TableAction[]>(() => {
    if (!this.canMutate()) return [];
    return [
      {
        label: 'Editar',
        icon: 'edit',
        variant: 'info',
        action: (item: Supplier) => this.edit.emit(item),
      },
      {
        label: 'Eliminar',
        icon: 'trash-2',
        variant: 'danger',
        action: (item: Supplier) => this.delete.emit(item),
      },
    ];
  });

  // Card Config for mobile - enhanced with avatar fallback
  cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleKey: 'contact_person',
    avatarFallbackIcon: 'building-2',
    avatarShape: 'square',
    badgeKey: 'state',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: SUPPLIER_STATE_COLORS,
    },
    badgeTransform: (val: SupplierState) => SUPPLIER_STATE_LABELS[val] ?? '-',
    detailKeys: [
      { key: 'code', label: 'Código', icon: 'hash' },
      { key: 'email', label: 'Email', icon: 'mail' },
    ],
    footerKey: 'phone',
    footerLabel: 'Teléfono',
  };

  ngOnInit(): void {
    this.searchTerm.set(this.initialSearch());
    this.selectedStatus.set(this.initialState());
    if (this.initialState()) this.filterValues = { state: this.initialState() };
  }

  // Event Handlers
  onSearchChange(term: string): void {
    this.searchTerm.set(term);
    this.search.emit(term);
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues = values;
    this.selectedStatus.set((values['state'] as string) || '');
    this.filter.emit(values);
  }

  clearFilters(): void {
    this.searchTerm.set('');
    this.selectedStatus.set('');
    this.filterValues = {};
    this.search.emit('');
    this.filter.emit({});
  }

  protected openImport(): void {
    if (this.canImport()) this.importEntry.open();
  }

  onActionClick(action: string): void {
    switch (action) {
      case 'create':
        if (!this.canMutate()) return;
        this.create.emit();
        break;
      case IMPORT_MENU_ACTION.action:
        this.openImport();
        break;
      case 'refresh':
        this.refresh.emit();
        break;
    }
  }

  /**
   * QUI-656 — el click en la fila abre el PERFIL, no el modal de edición.
   *
   * Antes abría edición y quedaba muerto en modo solo-lectura: quien solo puede
   * leer no obtenía nada al hacer click. El perfil es lectura, así que responde
   * para todos; editar sigue disponible en la acción explícita de la fila.
   */
  onRowClick(supplier: Supplier): void {
    this.view.emit(supplier);
  }

  // Helper methods
  getEmptyStateTitle(): string {
    return this.hasFilters
      ? 'Ningún proveedor coincide con sus filtros'
      : 'No se encontraron proveedores';
  }

  getEmptyStateDescription(): string {
    return this.hasFilters
      ? 'Intente ajustar sus términos de búsqueda o filtros'
      : 'Comience agregando un nuevo proveedor.';
  }

  get hasFilters(): boolean {
    return !!(this.searchTerm() || this.selectedStatus());
  }
}
