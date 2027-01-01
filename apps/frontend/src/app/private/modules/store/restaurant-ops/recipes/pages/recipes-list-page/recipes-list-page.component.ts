import {
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  OnInit,
  signal,
  TemplateRef,
  viewChild,
} from '@angular/core';
import { Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  CardComponent,
  DialogService,
  DropdownAction,
  EmptyStateComponent,
  FilterConfig,
  FilterValues,
  IconComponent,
  ListSearchBarComponent,
  ItemListCardConfig,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  StickyHeaderComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../../../shared/components/index';

import { Recipe, RecipeProductVariant, RecipeStats } from '../../interfaces';
import { RecipesService, RecipeMutationError } from '../../services';
import { AppImageDirective } from '../../../../../../../shared/directives/app-image.directive';
import { ListUrlConfig, ListUrlStateService, lastPageIfEmptied, urlOneOf } from '../../../../../../../shared/services/list-url-state.service';
import { initialPageSize } from '../../../../../../../shared/utils/panel-reading.util';
import { IMPORT_MENU_ACTION, injectImportEntry } from '../../../../../../../shared/services/import-entry';
import { ImportModuleNoticeComponent } from '../../../../settings/imports/components/import-module-notice/import-module-notice.component';

const LIST_URL: ListUrlConfig = {
  path: '/admin/restaurant-ops/recipes',
  rules: { is_active: urlOneOf(['true', 'false']) },
};

@Component({
  selector: 'app-recipes-list-page',
  standalone: true,
  imports: [
    AppImageDirective,
    StickyHeaderComponent,
    StatsComponent,
    CardComponent,
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    EmptyStateComponent,
    ImportModuleNoticeComponent,
    IconComponent,
  ],
  templateUrl: './recipes-list-page.component.html',
  styleUrl: './recipes-list-page.component.scss',
})
export class RecipesListPageComponent implements OnInit {
  private readonly recipesService = inject(RecipesService);
  private readonly toastService = inject(ToastService);
  private readonly dialogService = inject(DialogService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  private readonly listUrl = inject(ListUrlStateService);

  readonly recipes = signal<Recipe[]>([]);

  /**
   * Filas de la lista = receta + `image_url` resuelta. La foto se calcula una
   * vez por carga y no en cada celda: la tabla y la card móvil comparten el
   * mismo valor, y así el avatar (`avatarKey`) no necesita dot notation sobre
   * el array de imágenes.
   *
   * Orden de preferencia: foto marcada `is_main` → `sort_order` → primera.
   */
  readonly rows = computed<(Recipe & { image_url: string | null })[]>(() =>
    this.recipes().map((recipe) => ({
      ...recipe,
      image_url: this.productImage(recipe),
    })),
  );
  /**
   * Tarjetas: conteos de TODA la tienda (`GET /store/recipes/stats`). No se
   * derivan de la página cargada — antes salían de las 10 filas visibles y el
   * total nunca pasaba de 10.
   */
  readonly stats = signal<RecipeStats>({
    total: 0,
    active: 0,
    inactive: 0,
    total_items: 0,
  });

  readonly filters = signal({ page: 1, limit: initialPageSize(10) });
  readonly totalItems = signal(0);
  readonly isLoading = signal(false);

  readonly searchTerm = signal('');
  readonly statusFilter = signal<'all' | 'active' | 'inactive'>('all');
  filterValues: FilterValues = {};

  /**
   * Paso 7 — celda custom de la columna Producto (tabla desktop). Mismo patrón
   * signal-native que `reservation-list` (viewChild + effect): cuando el
   * template resuelve, se enchufa en la columna `product` para pintar el
   * nombre + la sub-línea de variante. La tabla re-renderiza con los datos
   * (carga async posterior), así que el template ya está en su sitio.
   */
  readonly productCellTemplate = viewChild<TemplateRef<any>>(
    'productCellTemplate',
  );

  readonly totalPages = computed(() =>
    Math.ceil(this.totalItems() / this.filters().limit) || 1,
  );

  readonly filterConfigs: FilterConfig[] = [
    {
      key: 'is_active',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todas' },
        { value: 'true', label: 'Activas' },
        { value: 'false', label: 'Inactivas' },
      ],
    },
  ];

  /** «Importar» (importador), al final del menú. */
  protected readonly importEntry = injectImportEntry('recipes');

  readonly dropdownActions = computed<DropdownAction[]>(() => [
    { label: 'Refrescar', icon: 'refresh-cw', action: 'refresh' },
    {
      label: 'Nueva Receta',
      icon: 'plus',
      action: 'create',
      variant: 'primary',
    },
    ...(this.importEntry.visible() ? [IMPORT_MENU_ACTION] : []),
  ]);

  /**
   * Nombre legible de la variante de una receta (paso 7): atributos → name →
   * sku → `#id`. Mismo orden que el picker de `add-items-modal` (QUI-736).
   * Devuelve `null` cuando la receta es base (sin variante).
   */
  variantName(row: Recipe): string | null {
    const variant: RecipeProductVariant | null | undefined =
      row.product_variant;
    if (variant == null) return null;
    const attrs = variant.attributes;
    if (Array.isArray(attrs) && attrs.length > 0) {
      return attrs.map((a) => a.attribute_value).join(' / ');
    }
    if (attrs != null && typeof attrs === 'object') {
      const values = Object.values(attrs).filter(
        (v): v is string | number =>
          typeof v === 'string' || typeof v === 'number',
      );
      if (values.length > 0) return values.join(' / ');
    }
    return variant.name || variant.sku || `Variante #${variant.id}`;
  }

  readonly tableColumns: TableColumn[] = [
    {
      key: 'product',
      label: 'Producto',
      sortable: false,
      priority: 1,
      // Sin template (primer render / SSR): el nombre puro, nunca concatenado
      // con la variante. Con template (ng-template productCellTemplate): el
      // nombre + la sub-línea propia `.recipe-variant-line`.
      transform: (_: unknown, row: Recipe) =>
        row.product?.name ? row.product.name : `Receta #${row.id}`,
    },
    {
      key: 'yield_quantity',
      label: 'Rendimiento',
      sortable: true,
      priority: 2,
      transform: (value: number | string | null, row: Recipe) =>
        `${value ?? 0} ${row.yield_unit || ''}`.trim(),
    },
    {
      // Key must resolve to a real value on the row: app-table gates the cell on
      // getNestedValue(item, key) BEFORE running transform, so a non-existent
      // 'items_count' key rendered "No data" even when the recipe had items.
      // findAll returns `_count: { items }`, so we point at that nested path.
      key: '_count.items',
      label: 'Componentes',
      sortable: false,
      priority: 1,
      defaultValue: '0',
      transform: (_: unknown, row: Recipe) => {
        const count =
          row.items?.length ?? row._count?.items ?? 0;
        return String(count);
      },
    },
    {
      key: 'waste_percent',
      label: 'Merma',
      sortable: true,
      priority: 3,
      transform: (value: number | string | null) =>
        value == null ? '0%' : `${Number(value)}%`,
    },
    {
      key: 'is_active',
      label: 'Estado',
      priority: 1,
      transform: (value: boolean) => (value ? 'Activa' : 'Inactiva'),
      badge: true,
      badgeConfig: { type: 'status' },
    },
  ];

  /**
   * Acciones por fila según `is_active` (ciclo completo del paso 3):
   * - Activa → Editar + Desactivar (soft, `DELETE /:id` → `is_active=false`).
   * - Inactiva → Editar + Reactivar (`POST /:id/restore`) + Eliminar
   *   definitiva (`DELETE /:id/hard`, doble confirmación). El borrado duro
   *   vive solo en inactivas a propósito: primero se desactiva, después se
   *   decide si se destruye. `show` lo respetan la tabla desktop y las cards
   *   móviles (`getVisibleActions` en ambos).
   */
  readonly tableActions = computed<TableAction[]>(() => [
    {
      label: 'Ver receta',
      icon: 'eye',
      variant: 'ghost',
      tooltip: 'Abre la ficha compacta de la receta',
      action: (item: Recipe) => this.viewRecipe(item),
    },
    {
      label: 'Editar',
      icon: 'edit',
      variant: 'info',
      action: (item: Recipe) => this.editRecipe(item),
    },
    {
      label: 'Desactivar',
      icon: 'power',
      variant: 'warning',
      show: (item: Recipe) => item.is_active === true,
      tooltip: 'Desactivar: la receta se conserva y se puede reactivar',
      action: (item: Recipe) => this.confirmDelete(item),
    },
    {
      label: 'Reactivar',
      icon: 'refresh-cw',
      variant: 'success',
      show: (item: Recipe) => item.is_active !== true,
      tooltip: 'Reactivar la receta para producción y costeo',
      action: (item: Recipe) => this.confirmRestore(item),
    },
    {
      label: 'Eliminar definitiva',
      icon: 'trash-2',
      variant: 'danger',
      show: (item: Recipe) => item.is_active !== true,
      tooltip: 'Eliminar definitivamente: no se puede deshacer',
      action: (item: Recipe) => this.confirmHardDelete(item),
    },
  ]);

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'product',
    titleTransform: (row: Recipe) =>
      row.product?.name ? row.product.name : `Receta #${row.id}`,
    subtitleKey: 'yield_quantity',
    // Miniatura del plato en la card móvil; sin foto cae al icono `chef-hat`.
    avatarKey: 'image_url',
    subtitleTransform: (row: Recipe) =>
      `${Number(row.yield_quantity ?? 0)} ${row.yield_unit || ''}`.trim(),
    avatarFallbackIcon: 'chef-hat',
    avatarShape: 'square',
    badgeKey: 'is_active',
    badgeConfig: { type: 'status', size: 'sm' },
    badgeTransform: (val: boolean) => (val ? 'Activa' : 'Inactiva'),
    detailKeys: [
      {
        // Paso 7 (móvil): la variante como fila propia con label, nunca
        // concatenada en el título. Sin variante, `getDetailValue` devuelve
        // '-' sin llamar al transform (convención del shared component).
        key: 'product_variant',
        label: 'Variante',
        icon: 'layers',
        transform: (_v: unknown, row?: Recipe) =>
          (row ? this.variantName(row) : null) ?? '-',
      },
      {
        key: 'waste_percent',
        label: 'Merma',
        icon: 'percent',
        transform: (v: number | string | null) =>
          v == null ? '0%' : `${Number(v)}%`,
      },
      {
        key: 'items_count',
        label: 'Componentes',
        icon: 'list',
        transform: (v: number | string | null, row?: Recipe) => {
          if (row) {
            return String(row.items?.length ?? row._count?.items ?? 0);
          }
          return String(v ?? 0);
        },
      },
    ],
  };

  constructor() {
    // Enchufa la celda custom en la columna `product` en cuanto el template
    // resuelve (patrón copiado de `reservation-list`). Solo muta el campo
    // `template` del objeto columna — no toca signals, no hay loop.
    effect(() => {
      const tpl = this.productCellTemplate();
      if (tpl) {
        const productCol = this.tableColumns.find(
          (col) => col.key === 'product',
        );
        if (productCol) productCol.template = tpl;
      }
    });
  }

  ngOnInit(): void {
    const { search, page, values } = this.listUrl.read(LIST_URL);
    this.searchTerm.set(search);
    this.applyFilterValues(values);
    this.filters.update((f) => ({ ...f, page }));
    this.loadRecipes();
    this.loadStats();
  }

  /** Recarga lista y tarjetas: tras una mutación ambas cambian. */
  reloadAll(): void {
    this.loadRecipes();
    this.loadStats();
  }

  loadRecipes(): void {
    this.isLoading.set(true);

    const query: Record<string, unknown> = {
      page: this.filters().page,
      limit: this.filters().limit,
    };

    if (this.searchTerm()) {
      query['search'] = this.searchTerm();
    }
    if (this.statusFilter() === 'active') {
      query['is_active'] = true;
    } else if (this.statusFilter() === 'inactive') {
      query['is_active'] = false;
    }

    this.recipesService
      .listPaginated(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const data = response.data ?? [];
          const last = lastPageIfEmptied(data.length, response.meta?.total, this.filters().page, this.filters().limit);
          if (last) {
            this.onPageChange(last);
            return;
          }
          this.recipes.set(data);
          // `meta` es plano (`ResponseService.paginated`): `meta.total`.
          this.totalItems.set(response.meta?.total ?? data.length);
          this.isLoading.set(false);
        },
        error: (error: unknown) => {
          this.toastService.error(
            typeof error === 'string'
              ? error
              : 'Error al cargar las recetas',
          );
          this.isLoading.set(false);
        },
      });
  }

  private loadStats(): void {
    this.recipesService
      .getStats()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (data) => this.stats.set(data),
        error: () => {
          // Las tarjetas no son críticas: si fallan quedan en el último valor.
        },
      });
  }

  onSearch(term: string): void {
    this.searchTerm.set(term);
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.saveAndLoad();
  }

  onFilterChange(values: FilterValues): void {
    this.applyFilterValues(values);
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.saveAndLoad();
  }

  private applyFilterValues(values: FilterValues): void {
    this.filterValues = values;
    const isActiveValue = values['is_active'] as string | undefined;
    if (isActiveValue === 'true') {
      this.statusFilter.set('active');
    } else if (isActiveValue === 'false') {
      this.statusFilter.set('inactive');
    } else {
      this.statusFilter.set('all');
    }
  }

  private saveAndLoad(): void {
    this.listUrl.write(LIST_URL, {
      search: this.searchTerm(),
      page: this.filters().page,
      values: this.filterValues,
    });
    this.loadRecipes();
  }

  clearFilters(): void {
    this.searchTerm.set('');
    this.statusFilter.set('all');
    this.filterValues = {};
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.saveAndLoad();
  }

  onPageChange(page: number): void {
    this.filters.update((f) => ({ ...f, page }));
    this.saveAndLoad();
  }

  onActionClick(action: string): void {
    switch (action) {
      case 'create':
        this.createRecipe();
        break;
      case IMPORT_MENU_ACTION.action:
        this.importEntry.open();
        break;
      case 'refresh':
        this.reloadAll();
        break;
    }
  }

  createRecipe(): void {
    this.router.navigate(['/admin/restaurant-ops/recipes/new']);
  }

  /**
   * Abre la receta en modo LECTURA (ficha compacta). La ruta es la misma de
   * siempre; `recipe-form-page` decide el modo: sin `?mode=edit` entra en
   * vista, que es el default pedido (S3).
   */
  viewRecipe(recipe: Recipe): void {
    this.router.navigate(['/admin/restaurant-ops/recipes', recipe.id]);
  }

  /** "Editar" explícito: entra directo al formulario con los inputs abiertos. */
  editRecipe(recipe: Recipe): void {
    this.router.navigate(['/admin/restaurant-ops/recipes', recipe.id, 'edit'], {
      queryParams: { mode: 'edit' },
    });
  }

  onRowClick(recipe: Recipe): void {
    this.viewRecipe(recipe);
  }

  /**
   * Foto del plato para la fila: `is_main` primero, después `sort_order`, y si
   * no hay galería usa `image_url` plana (endpoints que la resuelven).
   * `null` = sin foto; el componente pinta el placeholder, nunca un hueco.
   */
  productImage(recipe: Recipe): string | null {
    const images = recipe.product?.product_images ?? [];
    if (images.length > 0) {
      const main = images.find((img) => img?.is_main) ?? images[0];
      return main?.image_url ?? null;
    }
    return recipe.product?.image_url ?? null;
  }

  confirmDelete(recipe: Recipe): void {
    this.dialogService
      .confirm({
        title: 'Desactivar Receta',
        message: `¿Desactivar la receta de "${recipe.product?.name ?? 'este producto'}"? La receta se conserva y se puede restaurar después.`,
        confirmText: 'Desactivar',
        cancelText: 'Cancelar',
        confirmVariant: 'danger',
      })
      .then((confirmed: boolean) => {
        if (confirmed) {
          this.deleteRecipe(recipe);
        }
      });
  }

  private deleteRecipe(recipe: Recipe): void {
    this.recipesService
      .remove(recipe.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Receta desactivada correctamente');
          this.reloadAll();
        },
        error: (error: unknown) => {
          this.toastService.error(
            typeof error === 'string'
              ? error
              : 'Error al desactivar la receta',
          );
        },
      });
  }

  confirmRestore(recipe: Recipe): void {
    this.dialogService
      .confirm({
        title: 'Reactivar Receta',
        message: `¿Reactivar la receta de "${recipe.product?.name ?? 'este producto'}"? Volverá a estar disponible para producción y costeo.`,
        confirmText: 'Reactivar',
        cancelText: 'Cancelar',
        confirmVariant: 'primary',
      })
      .then((confirmed: boolean) => {
        if (confirmed) {
          this.restoreRecipe(recipe);
        }
      });
  }

  private restoreRecipe(recipe: Recipe): void {
    this.recipesService
      .restore(recipe.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Receta reactivada correctamente');
          this.reloadAll();
        },
        error: (error: unknown) => {
          // `restore` lanza RecipeMutationError: el mensaje ya es UX (el
          // backend nombra el componente con cantidad inválida cuando aplica
          // RECIPE_ACTIVATION_BLOCKED_INVALID_ITEMS).
          const mutation = error as Partial<RecipeMutationError> | null;
          this.toastService.error(
            typeof mutation?.message === 'string' && mutation.message
              ? mutation.message
              : 'Error al reactivar la receta',
            'No se pudo reactivar',
            6000,
          );
        },
      });
  }

  /**
   * Borrado DEFINITIVO con doble confirmación: el primero explica que la
   * acción destruye la receta y sus componentes; el segundo es la red de
   * seguridad contra el tap accidental. Ante RECIPE_HAS_OPEN_TICKETS el toast
   * muestra el bloqueador (ticket u orden abierta) en vez de un genérico.
   */
  confirmHardDelete(recipe: Recipe): void {
    const productName = recipe.product?.name ?? 'este producto';
    this.dialogService
      .confirm({
        title: 'Eliminar Receta Definitivamente',
        message: `¿Eliminar DEFINITIVAMENTE la receta de "${productName}"? Se borrará con todos sus componentes y no se podrá recuperar. Solo procede si no tiene tickets de cocina ni órdenes de producción abiertas.`,
        confirmText: 'Continuar',
        cancelText: 'Cancelar',
        confirmVariant: 'danger',
      })
      .then((firstConfirmed: boolean) => {
        if (!firstConfirmed) return;
        this.dialogService
          .confirm({
            title: 'Confirmar Eliminación Definitiva',
            message:
              'Esta acción no se puede deshacer. ¿Confirmar la eliminación definitiva?',
            confirmText: 'Eliminar definitivamente',
            cancelText: 'Volver',
            confirmVariant: 'danger',
          })
          .then((secondConfirmed: boolean) => {
            if (secondConfirmed) {
              this.hardDeleteRecipe(recipe);
            }
          });
      });
  }

  private hardDeleteRecipe(recipe: Recipe): void {
    this.recipesService
      .hardDelete(recipe.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Receta eliminada definitivamente');
          this.reloadAll();
        },
        error: (error: unknown) => {
          const mutation = error as Partial<RecipeMutationError> | null;
          this.toastService.error(
            typeof mutation?.message === 'string' && mutation.message
              ? mutation.message
              : 'Error al eliminar la receta',
            'No se pudo eliminar',
            6000,
          );
        },
      });
  }

  get hasFilters(): boolean {
    return this.searchTerm().length > 0 || this.statusFilter() !== 'all';
  }

  getEmptyStateTitle(): string {
    return this.hasFilters
      ? 'Ninguna receta coincide con tus filtros'
      : 'Aún no tienes recetas registradas';
  }

  getEmptyStateDescription(): string {
    return this.hasFilters
      ? 'Ajusta los filtros o la búsqueda para encontrar recetas.'
      : 'Crea tu primera receta para empezar a calcular costes y producir lotes.';
  }
}
