import {
  Component,
  input,
  output,
  inject,
  effect,
  signal,
  computed,
  untracked,
} from '@angular/core';
import { RouterModule } from '@angular/router';

import {
  Product,
  ProductState,
  ProductQueryDto,
  ProductCategory,
  Brand,
} from '../../interfaces';
import {
  ALL_NATURES_TAB,
  CATEGORY_TAB_PREFIX,
  PRODUCT_LIST_DEFAULT_FILTER_VALUES,
  TopCategoriesStatus,
} from './product-list.constants';
import { TopSellingCategory } from '../../services/categories.service';
import { ProductListUrlState } from '../../utils/product-list-url.util';

// Import shared components
import {
  ListSearchBarComponent,
  TableColumn,
  TableAction,
  ResponsiveDataViewComponent,
  ItemListCardConfig,
  FilterConfig,
  DropdownAction,
  FilterValues,
  PaginationComponent,
  EmptyStateComponent,
  CardComponent,
  ImageLightboxComponent,
  ButtonComponent, // FIX QUI-503
  IconComponent,  // FIX QUI-503
  ScrollableTabsComponent,
  ScrollableTab,
} from '../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import {
  FREE_SERVICE_LABEL,
  showsFreeServiceLabel,
} from '../../../../../../shared/utils/free-service.util';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { IMPORT_MENU_ACTION, injectImportEntry } from '../../../../../../shared/services/import-entry';
import { ImportRunChipComponent } from '../../../settings/imports/components/import-result-links/import-run-chip.component';
import { ImportModuleNoticeComponent } from '../../../settings/imports/components/import-module-notice/import-module-notice.component';

// QUI-729 — el filtro tri-estado vive ahora en `app-options-dropdown` como
// una entrada más de `filterConfigs` (label "Productos e insumos"). El
// componente `product-type-chip-filter` queda en disco pero huérfano, sin
// importes ni usos — el usuario decide si eliminarlo.
import {
  effectiveUsageNature,
  ProductUsageNature,
  USAGE_NATURE_COLORS,
  USAGE_NATURE_LABELS,
  USAGE_NATURE_ORDER,
  USAGE_NATURE_TAB_LABELS,
} from '../../utils/usage-nature.util';
import {
  carriesCost,
  formatUnitCost,
  resolveUnitCost,
} from '../../utils/unit-cost.util';
import { resolveProductStockDisplay } from '../../utils/product-stock-display.util';

// Import styles
import './product-list.component.css';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

@Component({
  selector: 'app-product-list',
  standalone: true,
  imports: [
    RouterModule,
    ListSearchBarComponent,
    EmptyStateComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    CardComponent,
    ImageLightboxComponent,
    ButtonComponent, // FIX QUI-503
    IconComponent,   // FIX QUI-503
    ScrollableTabsComponent,
    ImportModuleNoticeComponent,
    ImportRunChipComponent,
  ],
  templateUrl: './product-list.component.html',
})
export class ProductListComponent {
  private currencyService = inject(CurrencyFormatService);
  private readonly authFacade = inject(AuthFacade);
  /** «Importar» (importador); la carga de siempre sigue como «Carga con plantilla» (D4, D11). */
  protected readonly importEntry = injectImportEntry('products');

  readonly products = input<Product[]>([]);
  readonly isLoading = input(false);
  readonly categories = input<ProductCategory[]>([]);
  readonly brands = input<Brand[]>([]);
  readonly paginationData = input({ page: 1, limit: initialPageSize(10), total: 0, totalPages: 0 });

  /**
   * QUI-1331 — búsqueda y filtros leídos de la URL. Al cambiar, el buscador, el
   * menú de opciones y la fila rápida se ponen en ese estado sin emitir nada
   * (el padre ya cargó la lista con él).
   */
  readonly urlState = input<ProductListUrlState | null>(null);

  /** Granular permission flag driven by the parent page (FIX QUI-503). */
  readonly canCreate = input(false);

  /**
   * Granular permission flag for the bulk-edit entry point (QUI-567).
   * Mirrors `canCreate`: the parent derives it from `AuthFacade.hasPermission`
   * (`store:products:bulk_update`). This is UI affordance only — the backend
   * `PermissionsGuard` is the real authorization boundary.
   */
  readonly canBulkEdit = input(false);

  /**
   * QUI-1315 — categorías principales (ya ordenadas por ventas en el backend)
   * que se muestran como filtros rápidos en la misma fila de la naturaleza.
   */
  readonly topCategories = input<ReadonlyArray<Pick<TopSellingCategory, 'id' | 'name'>>>([]);
  /** Carga de las categorías principales: no bloquea la lista en ningún caso. */
  readonly topCategoriesStatus = input<TopCategoriesStatus>('ready');

  /** Contadores de las pestañas (stats del backend). */
  readonly natureCounts = input<Partial<Record<ProductUsageNature, number>> | null>(null);

  /**
   * Pestaña activa: Todos · Venta · Insumos · Uso interno. Filtra en el
   * backend; `all` no manda `usage_nature` (lista todo, como antes).
   */
  readonly activeNature = signal<ProductUsageNature | typeof ALL_NATURES_TAB>('sale');

  readonly natureTabs = computed<ScrollableTab[]>(() => {
    const counts = this.natureCounts();
    const total = counts
      ? USAGE_NATURE_ORDER.reduce((sum, nature) => sum + (counts[nature] ?? 0), 0)
      : undefined;
    return [
      {
        id: ALL_NATURES_TAB,
        label: total !== undefined ? `Todos (${total})` : 'Todos',
      },
      ...USAGE_NATURE_ORDER.map((nature) => ({
        id: nature,
        label:
          counts && counts[nature] !== undefined
            ? `${USAGE_NATURE_TAB_LABELS[nature]} (${counts[nature]})`
            : USAGE_NATURE_TAB_LABELS[nature],
      })),
    ];
  });

  /**
   * QUI-1315 — una sola fila: naturaleza + categorías principales, separadas
   * por una línea. El id de cada categoría lleva el prefijo `cat:`.
   */
  readonly filterTabs = computed<ScrollableTab[]>(() => [
    ...this.natureTabs(),
    ...this.topCategories().map((category, index) => ({
      id: `${CATEGORY_TAB_PREFIX}${category.id}`,
      label: category.name,
      dividerBefore: index === 0,
      truncate: true,
    })),
  ]);

  /** La categoría elegida (en la fila o en el menú) se ve activa en la fila. */
  readonly activeCategoryTabs = computed<string[]>(() => {
    const id = this.selectedCategory();
    return id ? [`${CATEGORY_TAB_PREFIX}${id}`] : [];
  });

  /** `usage_nature` del query para la pestaña activa (`undefined` en Todos). */
  private natureQuery(): ProductUsageNature | undefined {
    const nature = this.activeNature();
    return nature === ALL_NATURES_TAB ? undefined : nature;
  }

  /**
   * Filas con la naturaleza efectiva para el badge (insumo heredado = Insumo)
   * y las existencias ya rotuladas en su unidad (QUI-1459).
   */
  readonly rows = computed(() =>
    this.products().map((p) => ({
      ...p,
      usage_nature_effective: effectiveUsageNature(p),
      stock_display: resolveProductStockDisplay(p),
    })),
  );

  /**
   * QUI-1007 — El costo se muestra en las pestañas donde viven los insumos
   * (Todos · Insumos · Uso interno); Venta queda como estaba. Y solo si la
   * respuesta trae `cost_price`: el backend se lo quita a quien no debe ver
   * dinero (rol cocina, ADR-10), así que la UI no repite la regla de roles.
   */
  readonly showCost = computed(
    () =>
      this.activeNature() !== 'sale' &&
      this.products().some((p) => carriesCost(p)),
  );

  readonly refresh = output<void>();
  readonly search = output<string>();
  readonly filter = output<Partial<ProductQueryDto>>();
  readonly create = output<void>();
  readonly edit = output<Product>();
  readonly delete = output<Product>();
  readonly toggleState = output<Product>();
  readonly bulkUpload = output<void>();
  readonly bulkImageUpload = output<void>();
  readonly bulkEdit = output<void>();
  readonly taxExcel = output<void>();
  readonly downloadCurrentProducts = output<void>();
  readonly sort = output<{ column: string; direction: 'asc' | 'desc' | null }>();
  readonly pageChange = output<number>();
  /** Reintenta la carga de las categorías principales (QUI-1315). */
  readonly retryTopCategories = output<void>();

  searchTerm = '';
  selectedState = '';
  /** Signal: la fila de filtros (QUI-1315) la lee para marcar la categoría. */
  readonly selectedCategory = signal('');
  selectedBrand = '';
  selectedProductType = '';
  /** «Ver lo importado»: la importación que filtra la lista, o vacío. */
  readonly importRun = signal('');
  readonly selectedImageProduct = signal<Product | null>(null);
  readonly imagePreviewOpen = signal(false);

  // Filter configuration for the options dropdown.
  //
  // QUI-729 (signal) — `filterConfigs` es un signal, no un campo plano.
  // Antes era `filterConfigs: FilterConfig[] = [...]` con un truco de
  // reasignacion `[...this.filterConfigs]` (:416) para forzar el re-render
  // del dropdown despues de que `updateFilterOptions()` mutaba los options
  // de category/brand. En Zoneless eso no marca sucio al consumidor
  // porque `[filters]="filterConfigs"` lee el campo una vez; sin un signal
  // detras, el dropdown queda con la referencia inicial aunque el effect
  // del constructor haya mutado los options. Convertirlo a signal elimina
  // el truco y hace que la mutacion + el re-render sean lo mismo.
  readonly filterConfigs = signal<FilterConfig[]>([
    {
      key: 'state',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos los Estados' },
        { value: ProductState.ACTIVE, label: 'Activo' },
        { value: ProductState.INACTIVE, label: 'Inactivo' },
        // Archived is intentionally omitted: «Archivado» = deleted (QUI-1097).
        // It is not listed, filtered, opened for editing or restored.
      ],
    },
    {
      key: 'category_id',
      label: 'Categoría',
      type: 'select',
      options: [],
      placeholder: 'Seleccionar categoría',
    },
    {
      key: 'brand_id',
      label: 'Marca',
      type: 'select',
      options: [],
      placeholder: 'Seleccionar marca',
    },
    {
      key: 'product_type',
      label: 'Tipo de Producto',
      type: 'select',
      options: [
        { value: '', label: 'Todos los Tipos' },
        { value: 'physical', label: 'Producto Físico' },
        { value: 'service', label: 'Servicio' },
      ],
    },
  ]);

  /**
   * Hotelería (R5) — filtro de las noches "Noche – {tipo}" que crea cada tipo
   * de habitación. Solo existe en tiendas con la industria Hotelería.
   */
  private readonly lodgingFilter: FilterConfig = {
    key: 'is_lodging',
    label: 'Hotelería',
    type: 'select',
    options: [
      { value: '', label: 'Todos' },
      { value: 'only', label: 'Solo noches de hotel' },
      { value: 'exclude', label: 'Sin noches de hotel' },
    ],
  };

  readonly visibleFilterConfigs = computed<FilterConfig[]>(() =>
    this.authFacade.isHospitality()
      ? [...this.filterConfigs(), this.lodgingFilter]
      : this.filterConfigs(),
  );

  // Current filter values. Inicia con el default unico del modulo de
  // productos para que el primer render ya llegue filtrado al backend
  // y el badge del dropdown muestre 1 desde el inicio (eso sustituye al
  // banner que quitamos: el badge avisa al usuario que hay un filtro
  // puesto que oculta los insumos).
  readonly filterValues = signal<FilterValues>({
    ...PRODUCT_LIST_DEFAULT_FILTER_VALUES,
  });

  // Dropdown actions for the filter/options dropdown.
  //
  // FIX QUI-503: se filtra POR ACCIÓN, no escondiendo el dropdown completo.
  // Sólo 'create' y 'bulk-upload' crean productos; 'bulk-image-upload' es un
  // update y 'download-current-products' es una exportación, así que un
  // usuario con read+update y sin create seguía necesitando esas dos.
  // `showActions` queda en su default (true) y `OptionsDropdownComponent`
  // oculta la sección solo si la lista queda vacía.
  //
  // QUI-567: 'bulk-edit' es la ÚNICA puerta de entrada a la vista dedicada
  // /admin/products/bulk-edit (no hay entrada en el sidebar), y se gatea con
  // `store:products:bulk_update` — el mismo permiso que exige el backend.
  readonly dropdownActions = computed<DropdownAction[]>(() => {
    const creationActions = new Set(['create', 'bulk-upload']);
    const canCreate = this.canCreate();
    const canBulkEdit = this.canBulkEdit();
    const all: DropdownAction[] = [
      {
        label: 'Nuevo Producto',
        icon: 'plus',
        action: 'create',
        variant: 'primary',
      },
      IMPORT_MENU_ACTION,
      { label: 'Carga con plantilla', icon: 'file-spreadsheet', action: 'bulk-upload' },
      { label: 'Carga de Imágenes', icon: 'image', action: 'bulk-image-upload' },
      { label: 'Edición masiva', icon: 'list-checks', action: 'bulk-edit' },
      { label: 'Impuestos por Excel', icon: 'percent', action: 'tax-excel' },
      {
        label: 'Descargar Plantilla con Productos Actuales',
        icon: 'download',
        action: 'download-current-products',
      },
    ];
    return all.filter((a) => {
      if (a.action === IMPORT_MENU_ACTION.action) return this.importEntry.visible();
      if (a.action === 'bulk-edit' || a.action === 'tax-excel') {
        return canBulkEdit;
      }
      if (creationActions.has(a.action)) return canCreate;
      return true;
    });
  });

  // Table configuration
  private readonly baseTableColumns: TableColumn[] = [
    {
      key: 'image_url',
      label: '', // Empty label for symmetry
      sortable: false,
      width: '50px',
      align: 'center',
      priority: 1,
      type: 'image',
      transform: (value: string) => value || '',
      imageClick: (product: Product, event: MouseEvent) =>
        this.openImagePreview(product, event),
    },
    {
      key: 'name',
      label: 'Nombre',
      sortable: true,
      width: '250px',
      priority: 1,
    },
    { key: 'sku', label: 'SKU', sortable: true, width: '120px', priority: 2 },
    {
      key: 'base_price',
      label: 'Precio',
      sortable: true,
      width: '100px',
      align: 'right',
      priority: 1,
      transform: (value: number, item?: Product) => this.formatListPrice(value, item),
    },
    {
      key: 'stock_display.label',
      label: 'Existencias',
      sortable: false,
      width: '110px',
      align: 'right',
      priority: 1,
      cellStyle: (_value: string, item) => item.stock_display.style,
    },
    {
      key: 'pricing_type',
      label: 'Unidad de medida',
      sortable: false,
      width: '80px',
      align: 'center',
      priority: 3,
      transform: (value: string) => (value === 'weight' ? 'Peso' : 'Unidad'),
    },
    {
      key: 'product_type',
      label: 'Tipo',
      sortable: false,
      width: '100px',
      align: 'center',
      priority: 2,
      badge: true,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorMap: {
          physical: '#3b82f6',
          service: '#8b5cf6',
        },
      },
      transform: (value: string) =>
        value === 'service' ? 'Servicio' : 'Producto',
    },
    {
      key: 'usage_nature_effective',
      label: 'Naturaleza',
      sortable: false,
      width: '110px',
      align: 'center',
      priority: 1,
      badge: true,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorMap: USAGE_NATURE_COLORS,
      },
      transform: (value: ProductUsageNature) =>
        USAGE_NATURE_LABELS[value] ?? USAGE_NATURE_LABELS.sale,
    },
    {
      key: 'state',
      label: 'Estado',
      sortable: true,
      width: '100px',
      align: 'center',
      priority: 1,
      badge: true,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorMap: {
          active: '#22c55e',
          inactive: '#f59e0b',
          archived: '#ef4444',
        },
      },
      transform: (value: ProductState) => this.formatProductState(value),
    },
  ];

  /** QUI-1007 — costo por la unidad del producto (insumo en g → "$ 20 / g"). */
  private readonly costColumn: TableColumn = {
    key: 'cost_price',
    label: 'Costo',
    sortable: false,
    width: '110px',
    align: 'right',
    priority: 2,
    transform: (_value: unknown, item?: Product) => this.formatListCost(item),
  };

  /** Columnas de la pestaña activa: el costo va justo después del precio. */
  readonly tableColumns = computed<TableColumn[]>(() => {
    if (!this.showCost()) return this.baseTableColumns;
    const at =
      this.baseTableColumns.findIndex((c) => c.key === 'base_price') + 1;
    return [
      ...this.baseTableColumns.slice(0, at),
      this.costColumn,
      ...this.baseTableColumns.slice(at),
    ];
  });

  tableActions: TableAction[] = [
    {
      label: 'Editar',
      icon: 'edit',
      action: (product: Product) => this.edit.emit(product),
      variant: 'info',
    },
    {
      label: (product: Product) =>
        product.state === ProductState.ACTIVE ? 'Desactivar' : 'Activar',
      icon: (product: Product) =>
        product.state === ProductState.ACTIVE ? 'toggle-right' : 'toggle-left',
      variant: (product: Product) =>
        product.state === ProductState.ACTIVE ? 'warning' : 'success',
      tooltip: (product: Product) =>
        product.state === ProductState.ACTIVE
          ? 'Desactivar producto'
          : 'Activar producto',
      action: (product: Product) => this.toggleState.emit(product),
    },
    {
      label: 'Eliminar',
      icon: 'trash-2',
      action: (product: Product) => this.delete.emit(product),
      variant: 'danger',
    },
  ];

  // Card Config
  private readonly baseCardConfig: ItemListCardConfig = {
    titleKey: 'name',
    avatarKey: 'image_url',
    avatarClick: (item: Product, event: MouseEvent) =>
      this.openImagePreview(item, event),
    avatarShape: 'square', // Square images for products
    badgeKey: 'state',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: {
        active: '#22c55e',
        inactive: '#f59e0b',
        archived: '#ef4444',
      },
    },
    badgeTransform: (val: any) => this.formatProductState(val),
    footerKey: 'base_price',
    footerLabel: 'Precio',
    footerStyle: 'prominent', // Large price display
    footerTransform: (val: any, item?: Product) =>
      this.formatListPrice(val, item),
    footerSecondary: {
      key: 'stock_display.label',
      label: 'Existencias',
      valueStyle: (item) => item.stock_display.style,
    },
    detailKeys: [
      {
        key: 'sku',
        label: 'SKU',
      },
      {
        key: 'usage_nature_effective',
        label: 'Naturaleza',
        transform: (value: ProductUsageNature) =>
          USAGE_NATURE_LABELS[value] ?? USAGE_NATURE_LABELS.sale,
      },
    ],
  };

  /** Tarjeta móvil: el costo se suma a los detalles donde se muestra. */
  readonly cardConfig = computed<ItemListCardConfig>(() =>
    this.showCost()
      ? {
          ...this.baseCardConfig,
          detailKeys: [
            ...(this.baseCardConfig.detailKeys ?? []),
            {
              key: 'cost_price',
              label: 'Costo',
              transform: (_value: unknown, item?: Product) =>
                this.formatListCost(item),
            },
          ],
        }
      : this.baseCardConfig,
  );

  constructor() {
    effect(() => {
      // Re-run whenever categories or brands input signals change
      this.categories();
      this.brands();
      this.updateFilterOptions();
    });
    effect(() => {
      const state = this.urlState();
      if (state) untracked(() => this.applyUrlState(state));
    });
  }

  private applyUrlState({ search, filters }: ProductListUrlState): void {
    this.searchTerm = search;
    this.selectedState = filters.state ?? '';
    this.selectedCategory.set(filters.category_id?.toString() ?? '');
    this.selectedBrand = filters.brand_id?.toString() ?? '';
    this.selectedProductType = filters.product_type ?? '';
    this.activeNature.set(filters.usage_nature ?? ALL_NATURES_TAB);
    this.importRun.set(filters.import_run ?? '');

    const lodging =
      filters.is_lodging === undefined
        ? ''
        : filters.is_lodging
          ? 'only'
          : 'exclude';
    this.filterValues.set({
      ...PRODUCT_LIST_DEFAULT_FILTER_VALUES,
      ...(this.selectedState && { state: this.selectedState }),
      ...(this.selectedCategory() && { category_id: this.selectedCategory() }),
      ...(this.selectedBrand && { brand_id: this.selectedBrand }),
      ...(this.selectedProductType && {
        product_type: this.selectedProductType,
      }),
      ...(lodging && { is_lodging: lodging }),
    });
  }

  private updateFilterOptions(): void {
    const cats = this.categories();
    const brnds = this.brands();

    // `update()` no rastrea la lectura: si leyéramos `filterConfigs()`
    // acá, el signal sería dependencia del effect que lo escribe y el
    // effect se reprogramaría en bucle. Construimos el nuevo arreglo
    // de forma inmutable — sin mutar el objeto de adentro — y la
    // asignación del signal dispara el re-render del dropdown.
    this.filterConfigs.update((cfgs) =>
      cfgs.map((f) => {
        if (f.key === 'category_id') {
          return {
            ...f,
            options: [
              { value: '', label: 'Todas las Categorías' },
              ...cats.map((cat) => ({
                value: cat.id.toString(),
                label: cat.name,
              })),
            ],
            disabled: cats.length === 0,
            helpText:
              cats.length === 0
                ? 'No hay categorías disponibles'
                : undefined,
          };
        }
        if (f.key === 'brand_id') {
          return {
            ...f,
            options: [
              { value: '', label: 'Todas las Marcas' },
              ...brnds.map((brand) => ({
                value: brand.id.toString(),
                label: brand.name,
              })),
            ],
            disabled: brnds.length === 0,
            helpText:
              brnds.length === 0 ? 'No hay marcas disponibles' : undefined,
          };
        }
        return f;
      }),
    );
  }

  // Event Handlers
  onSearchChange(term: string): void {
    this.searchTerm = term;
    this.search.emit(term);
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set(values);
    this.selectedState = (values['state'] as string) || '';
    this.selectedCategory.set((values['category_id'] as string) || '');
    this.selectedBrand = (values['brand_id'] as string) || '';
    this.selectedProductType = (values['product_type'] as string) || '';
    this.emitQuery();
  }

  /**
   * Construye el `ProductQueryDto` a partir de los filtros del dropdown y de
   * la pestaña de naturaleza activa (siempre presente: Venta por defecto).
   */
  private emitQuery(): void {
    const query: ProductQueryDto = {};

    if (this.selectedState) {
      query.state = this.selectedState as ProductState;
    }
    if (this.selectedCategory()) {
      query.category_id = parseInt(this.selectedCategory(), 10);
    }
    if (this.selectedBrand) {
      query.brand_id = parseInt(this.selectedBrand, 10);
    }
    if (this.selectedProductType) {
      query.product_type = this.selectedProductType as 'physical' | 'service';
    }

    const nature = this.natureQuery();
    if (nature) {
      query.usage_nature = nature;
    }

    const lodging = this.filterValues()['is_lodging'];
    if (lodging === 'only') {
      query.is_lodging = true;
    } else if (lodging === 'exclude') {
      query.is_lodging = false;
    }

    if (this.importRun()) {
      query.import_run = this.importRun();
    }

    this.filter.emit(query);
  }

  /** Quita el chip «Importación #N»; los demás filtros siguen. */
  removeImportRun(): void {
    this.importRun.set('');
    this.emitQuery();
  }

  clearFilters(): void {
    this.searchTerm = '';
    this.selectedState = '';
    this.selectedCategory.set('');
    this.selectedBrand = '';
    this.selectedProductType = '';
    this.importRun.set('');
    // "Limpiar todo" limpia el dropdown pero conserva la pestaña activa.
    this.filterValues.set({ ...PRODUCT_LIST_DEFAULT_FILTER_VALUES });
    this.search.emit('');
    const nature = this.natureQuery();
    this.filter.emit(nature ? { usage_nature: nature } : {});
  }

  /**
   * QUI-1315 — un toque en la fila de filtros. Una categoría usa el mismo
   * filtro `category_id` del menú de opciones (y lo deja marcado allí); tocarla
   * otra vez la quita. «Todos» quita también la categoría. Venta, Insumos y
   * Uso interno la conservan: se combinan, igual que la búsqueda.
   */
  onFilterTabChange(tabId: string): void {
    if (tabId.startsWith(CATEGORY_TAB_PREFIX)) {
      const categoryId = tabId.slice(CATEGORY_TAB_PREFIX.length);
      this.applyCategory(
        this.selectedCategory() === categoryId ? '' : categoryId,
      );
    } else {
      if (tabId === ALL_NATURES_TAB) {
        this.applyCategory('');
      }
      this.activeNature.set(
        tabId as ProductUsageNature | typeof ALL_NATURES_TAB,
      );
    }
    this.emitQuery();
  }

  /** Escribe la categoría en el mismo estado que el menú de opciones. */
  private applyCategory(categoryId: string): void {
    this.selectedCategory.set(categoryId);
    this.filterValues.update((values) => {
      const { category_id: _previous, ...rest } = values;
      return categoryId ? { ...rest, category_id: categoryId } : rest;
    });
  }

  onActionClick(action: string): void {
    switch (action) {
      case 'create':
        this.create.emit();
        break;
      case IMPORT_MENU_ACTION.action:
        this.importEntry.open();
        break;
      case 'bulk-upload':
        this.bulkUpload.emit();
        break;
      case 'bulk-image-upload':
        this.bulkImageUpload.emit();
        break;
      case 'bulk-edit':
        this.bulkEdit.emit();
        break;
      case 'tax-excel':
        this.taxExcel.emit();
        break;
      case 'download-current-products':
        this.downloadCurrentProducts.emit();
        break;
    }
  }

  openImagePreview(product: Product, event?: MouseEvent): void {
    event?.stopPropagation();
    if (!this.getProductImageUrl(product)) {
      return;
    }
    this.selectedImageProduct.set(product);
    this.imagePreviewOpen.set(true);
  }

  closeImagePreview(): void {
    this.imagePreviewOpen.set(false);
    this.selectedImageProduct.set(null);
  }

  // Helper methods
  getProductImageUrl(product: Product): string {
    return product.image_url ?? '';
  }

  getSelectedImageUrl(): string {
    return this.selectedImageProduct()?.image_url ?? '';
  }

  getSelectedImageAlt(): string {
    return this.selectedImageProduct()?.name || 'Imagen del producto';
  }

  formatProductState(state: ProductState): string {
    return state;
  }

  formatCurrency(value: any): string {
    return this.currencyService.format(Number(value) || 0);
  }

  /** QUI-1160: un servicio de $0 se lista «Sin costo», no «$ 0». */
  formatListPrice(value: unknown, item?: Product): string {
    if (
      item &&
      showsFreeServiceLabel({
        product_type: item.product_type,
        price: item.base_price,
        service_pricing_type: item.service_pricing_type,
        requires_booking: item.requires_booking,
        requires_station: item.requires_station,
        rental_pricing_mode: item.rental_pricing_mode,
        has_variants: item.has_variants,
        variant_count: item.variant_count,
      })
    ) {
      return FREE_SERVICE_LABEL;
    }
    return this.formatCurrency(value);
  }

  /** QUI-1007: "$ 20 / g"; «—» cuando el producto no tiene costo registrado. */
  formatListCost(item?: Product): string {
    const cost = resolveUnitCost(item);
    return cost
      ? formatUnitCost(cost, (amount, decimals) =>
          this.currencyService.format(amount, decimals),
        )
      : '—';
  }

  getEmptyStateTitle(): string {
    return this.hasFilters
      ? 'Ningún producto coincide con sus filtros'
      : 'No se encontraron productos';
  }

  getEmptyStateDescription(): string {
    return this.hasFilters
      ? 'Intente ajustar sus términos de búsqueda o filtros'
      : 'Comience creando su primer producto.';
  }

  get hasFilters(): boolean {
    return !!(
      this.searchTerm ||
      this.selectedState ||
      this.selectedCategory() ||
      this.selectedBrand ||
      this.selectedProductType ||
      this.importRun()
    );
  }
}
