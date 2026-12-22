import { Component, computed, inject, input, output, signal } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { switchMap } from 'rxjs';

import { FormsModule } from '@angular/forms';

// Shared Components
import {
  ButtonComponent,
  TableColumn,
  TableAction,
  InputsearchComponent,
  IconComponent,
  ResponsiveDataViewComponent,
  ItemListCardConfig,
  OptionsDropdownComponent,
  FilterConfig,
  DropdownAction,
  FilterValues,
  PaginationComponent,
  EmptyStateComponent,
  CardComponent,
  ImageLightboxComponent,
} from '../../../../../../../../shared/components/index';

// Interfaces
import { ProductCategory } from '../../../../interfaces';
import { AccountMappingDefaultsService } from '../../../../../../../../shared/services/account-mapping-defaults.service';
import {
  DEFAULT_MAPPING_KEYS,
  accountCodeNameLabel,
  defaultAccountBlockedTextFor,
  defaultAccountLabel,
  defaultAccountLabelClass,
  defaultAccountProblemFor,
  inheritedHintFor,
  revenueChannelNoticeFor,
} from '../../../../../../../../shared/utils/account-mapping-defaults.util';

@Component({
  selector: 'app-category-list',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    InputsearchComponent,
    IconComponent,
    OptionsDropdownComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    EmptyStateComponent,
    CardComponent,
    ImageLightboxComponent,
  ],
  templateUrl: './category-list.component.html',
})
export class CategoryListComponent {
  readonly items = input<ProductCategory[]>([]);
  readonly isLoading = input(false);
  readonly totalItems = input(0);
  readonly currentPage = input(1);
  readonly totalPages = input(1);
  readonly limit = input(10);
  readonly canCreate = input(false);
  readonly canUpdate = input(false);
  readonly canDelete = input(false);

  readonly refresh = output<void>();
  readonly search = output<string>();
  readonly filter = output<FilterValues>();
  readonly create = output<void>();
  readonly edit = output<ProductCategory>();
  readonly delete = output<ProductCategory>();
  readonly toggleState = output<ProductCategory>();
  readonly toggleFeatured = output<ProductCategory>();
  readonly manageProducts = output<ProductCategory>();
  readonly sort = output<{
    column: string;
    direction: 'asc' | 'desc' | null;
  }>();
  readonly pageChange = output<number>();

  private readonly mappingDefaults = inject(AccountMappingDefaultsService);
  private readonly mappingRows = toSignal(this.mappingDefaults.storeRows(), {
    initialValue: [],
  });
  /** L46 — cuenta de ingreso que usa el motor cuando la categoría no tiene la suya. */
  readonly defaultAccount = computed(() =>
    inheritedHintFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.revenue),
  );
  /** R4 — la cuenta configurada no sirve (estado bloqueante): el asiento va a la transitoria. */
  readonly defaultAccountProblem = computed(() =>
    defaultAccountProblemFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.revenue),
  );
  private readonly defaultAccountBlockedText = computed(() =>
    defaultAccountBlockedTextFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.revenue),
  );
  /** QUI-1234 — la cuenta por defecto no es la misma en todos los canales de venta. */
  private readonly variesByChannel = computed(
    () => revenueChannelNoticeFor(this.mappingRows()) !== null,
  );
  /** L46 — nombre del plan de cada código de cuenta de las categorías visibles. */
  private readonly accountNames = toSignal(
    toObservable(
      computed(() => this.items().map((c) => c.account_code ?? '')),
    ).pipe(switchMap((codes) => this.mappingDefaults.namesByCode(codes))),
    { initialValue: {} as Record<string, string> },
  );

  /** «413505 · Venta de bebidas», o «Por defecto: 413595 · Otros» sin cuenta propia. */
  accountLabel(code: string | null | undefined): string {
    const trimmed = code?.trim();
    if (trimmed) return accountCodeNameLabel(trimmed, this.accountNames()[trimmed]);
    const label = defaultAccountLabel(this.defaultAccount(), this.defaultAccountBlockedText());
    return this.variesByChannel() ? `${label} (varía por canal)` : label;
  }

  /** Rojo solo si la categoría usa la cuenta por defecto y esa cuenta no sirve. */
  private readonly accountClass = (_label: string, category: ProductCategory): string =>
    defaultAccountLabelClass(category.account_code, this.defaultAccountProblem());

  /**
   * Filas con la cuenta ya rotulada: la tabla de escritorio no llama a
   * `transform` con valor vacío, así que la categoría sin cuenta propia lleva
   * «Por defecto: código · nombre» como valor, igual en escritorio y móvil.
   */
  readonly rows = computed(() =>
    this.items().map((c) => ({ ...c, account_display: this.accountLabel(c.account_code) })),
  );

  searchTerm = signal('');
  selectedStatus = signal('');
  readonly selectedImageCategory = signal<ProductCategory | null>(null);
  readonly imagePreviewOpen = signal(false);

  filterConfigs: FilterConfig[] = [
    {
      key: 'state',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'active', label: 'Activas' },
        { value: 'inactive', label: 'Inactivas' },
      ],
    },
    {
      key: 'is_featured',
      label: 'Destacado',
      type: 'select',
      options: [
        { value: '', label: 'Todas' },
        { value: 'true', label: 'Destacadas' },
        { value: 'false', label: 'No destacadas' },
      ],
    },
  ];

  filterValues: FilterValues = {};

  readonly dropdownActions = computed<DropdownAction[]>(() => {
    const baseActions: DropdownAction[] = [
      { label: 'Refrescar', icon: 'refresh-cw', action: 'refresh' },
    ];
    if (this.canCreate()) {
      baseActions.push({
        label: 'Nueva Categoría',
        icon: 'plus',
        action: 'create',
        variant: 'primary',
      });
    }
    return baseActions;
  });

  tableColumns: TableColumn[] = [
    {
      key: 'image_url',
      label: 'Foto',
      type: 'image',
      width: '80px',
      priority: 3,
      defaultValue: '',
      imageClick: (category: ProductCategory, event: MouseEvent) =>
        this.openImagePreview(category, event),
    },
    { key: 'name', label: 'Nombre', sortable: true, priority: 1 },
    { key: 'slug', label: 'Slug', sortable: true, priority: 3 },
    {
      key: 'description',
      label: 'Descripción',
      defaultValue: '—',
      priority: 4,
    },
    {
      key: 'is_featured',
      label: 'Destacado',
      sortable: true,
      priority: 2,
      transform: (value: boolean) => (value ? 'Destacada' : 'Normal'),
      badge: true,
      badgeConfig: {
        type: 'custom',
        colorMap: {
          true: '#d97706',
          false: '#6b7280',
          Destacada: '#d97706',
          Normal: '#6b7280',
        },
      },
    },
    {
      key: 'product_count',
      label: 'Productos',
      priority: 2,
      defaultValue: '0',
    },
    {
      // r3 H10.4: the revenue account chosen for the category, or the mapping.
      key: 'account_display',
      label: 'Cuenta de ingreso',
      priority: 3,
      cellClass: this.accountClass,
    },
    {
      key: 'state',
      label: 'Estado',
      priority: 1,
      transform: (value: string) =>
        value === 'active' ? 'Activo' : 'Inactivo',
      badge: true,
      badgeConfig: {
        type: 'status',
      },
    },
  ];

  readonly tableActions = computed<TableAction[]>(() => {
    const actions: TableAction[] = [];
    if (this.canUpdate()) {
      actions.push({
        label: 'Editar',
        icon: 'pencil',
        variant: 'info',
        action: (item: ProductCategory) => this.edit.emit(item),
      });
      actions.push({
        label: 'Productos',
        icon: 'package',
        variant: 'primary',
        tooltip: 'Asignar productos a esta categoría',
        action: (item: ProductCategory) => this.manageProducts.emit(item),
      });
      actions.push({
        label: (item: ProductCategory) =>
          item.state === 'active' ? 'Desactivar' : 'Activar',
        icon: (item: ProductCategory) =>
          item.state === 'active' ? 'toggle-right' : 'toggle-left',
        variant: (item: ProductCategory) =>
          item.state === 'active' ? 'warning' : 'success',
        tooltip: (item: ProductCategory) =>
          item.state === 'active'
            ? 'Desactivar categoría'
            : 'Activar categoría',
        action: (item: ProductCategory) => this.toggleState.emit(item),
      });
      actions.push({
        label: (item: ProductCategory) =>
          item.is_featured ? 'Quitar destacado' : 'Destacar',
        icon: 'star',
        variant: (item: ProductCategory) =>
          item.is_featured ? 'muted' : 'warning',
        tooltip: (item: ProductCategory) =>
          item.is_featured
            ? 'Quitar prioridad en el inicio'
            : 'Dar prioridad en el inicio',
        action: (item: ProductCategory) => this.toggleFeatured.emit(item),
      });
    }
    if (this.canDelete()) {
      actions.push({
        label: 'Eliminar',
        icon: 'trash-2',
        variant: 'danger',
        action: (item: ProductCategory) => this.delete.emit(item),
      });
    }
    return actions;
  });

  /** Se recalcula cuando llegan los nombres o el mapeo; el valor memoizado evita reasignar el input en cada ciclo. */
  private readonly cardConfigState = computed<ItemListCardConfig>(() => ({
    titleKey: 'name',
    subtitleKey: 'slug',
    avatarKey: 'image_url',
    avatarClick: (category: ProductCategory, event: MouseEvent) =>
      this.openImagePreview(category, event),
    avatarFallbackIcon: 'layers',
    avatarShape: 'square',
    badgeKey: 'state',
    badgeConfig: { type: 'status', size: 'sm' },
    badgeTransform: (val: string) => (val === 'active' ? 'Activo' : 'Inactivo'),
    detailKeys: [
      { key: 'product_count', label: 'Productos', icon: 'package' },
      {
        key: 'account_display',
        label: 'Cuenta de ingreso',
        icon: 'book-open',
        valueClass: this.accountClass,
      },
      {
        key: 'is_featured',
        label: 'Destacada',
        icon: 'star',
        transform: (value: boolean) => (value ? 'Sí' : 'No'),
      },
      { key: 'description', label: 'Descripción', icon: 'file-text' },
    ],
  }));

  get cardConfig(): ItemListCardConfig {
    return this.cardConfigState();
  }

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

  onActionClick(action: string): void {
    switch (action) {
      case 'create':
        if (!this.canCreate()) return;
        this.create.emit();
        break;
      case 'refresh':
        this.refresh.emit();
        break;
    }
  }

  onRowClick(category: ProductCategory): void {
    if (!this.canUpdate()) return;
    this.edit.emit(category);
  }

  openImagePreview(category: ProductCategory, event?: MouseEvent): void {
    event?.stopPropagation();
    if (!category.image_url) return;
    this.selectedImageCategory.set(category);
    this.imagePreviewOpen.set(true);
  }

  closeImagePreview(): void {
    this.imagePreviewOpen.set(false);
    this.selectedImageCategory.set(null);
  }

  getSelectedImageUrl(): string {
    return this.selectedImageCategory()?.image_url ?? '';
  }

  getSelectedImageAlt(): string {
    return this.selectedImageCategory()?.name || 'Imagen de categoría';
  }

  getEmptyStateTitle(): string {
    return this.hasFilters
      ? 'Ninguna categoría coincide con sus filtros'
      : 'No se encontraron categorías';
  }

  getEmptyStateDescription(): string {
    return this.hasFilters
      ? 'Intente ajustar sus términos de búsqueda o filtros'
      : 'Comience agregando una nueva categoría.';
  }

  get hasFilters(): boolean {
    return !!(
      this.searchTerm() ||
      this.selectedStatus() ||
      this.filterValues['is_featured']
    );
  }
}
