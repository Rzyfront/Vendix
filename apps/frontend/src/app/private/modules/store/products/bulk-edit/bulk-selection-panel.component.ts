/**
 * Panel izquierdo de la edición masiva: buscar, filtrar y seleccionar (QUI-567).
 *
 * ## Quién es dueño de la selección
 *
 * El `Set` de ids seleccionados NO vive aquí: llega como `model` desde la
 * página. Por eso la selección sobrevive a cambiar de página y de filtro — este
 * componente solo pinta la página actual y escribe sobre la señal del padre. Es
 * también lo que permite que el stack de la derecha muestre productos que ya no
 * están en la página cargada.
 *
 * ## Las cuatro acciones de selección múltiple
 *
 * 1. **Seleccionar la página visible** — se resuelve en el cliente contra los
 *    ids de la página. Tri-estado (ninguno / algunos / todos).
 * 2. **Seleccionar los N resultados del filtro** — la resuelve la PÁGINA, porque
 *    requiere `GET /store/products/ids`: seleccionar "todo" no puede significar
 *    "todo lo que cargué", tiene que significar "todo lo que el filtro
 *    devuelve".
 * 3. **Invertir la selección de la página** — cliente.
 * 4. **Limpiar** — cliente.
 *
 * `ResponsiveDataViewComponent` hace pass-through de `selectable`/`rowIdKey`/
 * `selectedIds` a la tabla y a la lista de cards, pero NO duplica los helpers
 * (`headerSelectionState`, `toggleAllVisible`). Se derivan aquí, y además es lo
 * correcto: la lista de cards móvil no tiene fila de cabecera donde colgar un
 * checkbox maestro, así que "seleccionar la página" tiene que ser un botón del
 * panel y no un `<th>`.
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  model,
  output,
} from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';

import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
  InputsearchComponent,
  PaginationComponent,
  MultiSelectorComponent,
  ResponsiveDataViewComponent,
  ScrollableTabsComponent,
  SelectorComponent,
  type ItemListCardConfig,
  type MultiSelectorOption,
  type ScrollableTab,
  type SelectorOption,
  type TableColumn,
} from '../../../../../shared/components/index';
// `RowSelectionState` no está re-exportado por el barrel de `shared/components`;
// su fuente es `table.component.ts`, que además es donde vive la semántica
// tri-estado que este panel replica para la página visible.
import type { RowSelectionState } from '../../../../../shared/components/table/table.component';
import { ImportRunChipComponent } from '../../settings/imports/components/import-result-links/import-run-chip.component';
import { Product, ProductState } from '../interfaces';
import { BulkCatalogFiltersComponent } from './bulk-catalog-filters.component';
import {
  EMPTY_BULK_FILTER_CATALOGS,
  EMPTY_BULK_SELECTION_FILTERS,
  WITHOUT_VALUE,
  hasActiveBulkFilters,
  type BulkFilterCatalogs,
  type BulkSelectionFilters,
} from './bulk-catalog-filters.util';
import { BULK_EDIT_PRODUCT_TYPE_LABELS } from './bulk-editable-fields.constant';

export { EMPTY_BULK_SELECTION_FILTERS, type BulkSelectionFilters };

/** Id de «Todas»: ninguna categoría elegida. */
export const ALL_CATEGORIES_TAB = 'all';
/** Id de «Sin categoría», en la fila y en el buscador de categorías. */
export const WITHOUT_CATEGORY_VALUE = WITHOUT_VALUE;
/** Con más categorías que estas, además de la fila se ofrece el buscador. */
export const CATEGORY_SEARCH_THRESHOLD = 8;

/** Estado de la carga de categorías para el filtro. */
export type BulkCategoriesStatus = 'loading' | 'ready' | 'error';

/** Etiqueta humana de un `product_type` crudo. Tolera nulos y valores nuevos. */
function describeProductType(value: unknown): string {
  const key = String(value ?? 'physical') as keyof typeof BULK_EDIT_PRODUCT_TYPE_LABELS;
  return BULK_EDIT_PRODUCT_TYPE_LABELS[key] ?? String(value ?? '—');
}

/**
 * QUI-1097 — «Archivado» = eliminado: la edición masiva no lo lista ni lo
 * ofrece como filtro (igual que el listado de productos).
 */
export const BULK_SELECTION_STATE_OPTIONS: SelectorOption[] = [
  { value: '', label: 'Todos los estados' },
  { value: ProductState.ACTIVE, label: 'Activo' },
  { value: ProductState.INACTIVE, label: 'Inactivo' },
];

@Component({
  selector: 'app-bulk-selection-panel',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ReactiveFormsModule,
    AlertBannerComponent,
    BulkCatalogFiltersComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    ImportRunChipComponent,
    InputsearchComponent,
    MultiSelectorComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
    ScrollableTabsComponent,
    SelectorComponent,
  ],
  templateUrl: './bulk-selection-panel.component.html',
})
export class BulkSelectionPanelComponent {
  /** Página actual de resultados. */
  readonly products = input<Product[]>([]);
  /** `true` mientras la página se está trayendo del backend. */
  readonly fetching = input<boolean>(false);
  /** `true` mientras se resuelven los ids de "seleccionar todo el filtro". */
  readonly pickingAll = input<boolean>(false);
  /** Total de productos que satisfacen el filtro (viene de `meta.total`). */
  readonly total = input<number>(0);
  readonly page = input<number>(1);
  readonly limit = input<number>(20);
  readonly totalPages = input<number>(0);
  /**
   * `true` cuando `GET /store/products/ids` recortó el resultado por su tope.
   * Se dice en voz alta: truncar en silencio una selección de "todos" es la
   * clase de mentira que hace que el operador crea que editó lo que no editó.
   */
  readonly capped = input<boolean>(false);
  /** Tope de ids del endpoint de ids, para redactar el aviso de recorte. */
  readonly cappedLimit = input<number>(0);
  /** Categorías de la tienda (`value` = id), las mismas del campo «Categorías». */
  readonly categoryOptions = input<SelectorOption[]>([]);
  readonly categoriesStatus = input<BulkCategoriesStatus>('ready');

  /** QUI-1410 — listas de la tienda para «Más filtros» (las categorías aparte). */
  readonly filterCatalogs = input<BulkFilterCatalogs>(
    EMPTY_BULK_FILTER_CATALOGS,
  );

  /** Selección compartida. La página es la dueña. */
  readonly selectedIds = model<Set<string | number>>(new Set<string | number>());
  /** Filtros. La página los usa para recargar. */
  readonly filters = model<BulkSelectionFilters>({
    ...EMPTY_BULK_SELECTION_FILTERS,
  });

  /** Pide a la página que resuelva los ids del filtro completo. */
  readonly selectAllFiltered = output<void>();
  readonly pageChanged = output<number>();
  readonly refreshRequested = output<void>();
  readonly retryCategories = output<void>();

  /**
   * `app-inputsearch` y `app-selector` son CVAs sin input `value`: la ÚNICA
   * forma de escribirles desde código es a través de Angular Forms. Este
   * `FormGroup` local existe para eso — para que "Quitar filtros" pueda vaciar
   * de verdad los controles en vez de dejarlos mostrando un filtro que ya
   * no se está aplicando. La fuente de verdad para el padre sigue siendo el
   * `model` `filters`, que se actualiza desde los `(…Change)` de cada control.
   */
  readonly filterForm = new FormGroup({
    search: new FormControl<string>('', { nonNullable: true }),
    state: new FormControl<string>('', { nonNullable: true }),
    categories: new FormControl<(string | number)[]>([], { nonNullable: true }),
  });

  readonly stateOptions = BULK_SELECTION_STATE_OPTIONS;

  /** Los que este panel ya ofrece a la vista. */
  readonly quickFilters = ['state', 'category_ids'] as const;

  readonly allFilterCatalogs = computed<BulkFilterCatalogs>(() => ({
    ...this.filterCatalogs(),
    categories: this.categoryOptions(),
  }));

  /** «Todas · Sin categoría | categorías», para filtrar con un toque. */
  readonly categoryTabs = computed<ScrollableTab[]>(() => [
    { id: ALL_CATEGORIES_TAB, label: 'Todas' },
    { id: WITHOUT_CATEGORY_VALUE, label: 'Sin categoría' },
    ...this.categoryOptions().map((option, index) => ({
      id: String(option.value),
      label: option.label,
      truncate: true,
      dividerBefore: index === 0,
    })),
  ]);

  /** Lo elegido, con la forma de valor del buscador de categorías. */
  readonly selectedCategoryValues = computed<(string | number)[]>(() => {
    const { category_ids, without_category } = this.filters();
    return without_category
      ? [WITHOUT_CATEGORY_VALUE, ...category_ids]
      : [...category_ids];
  });

  readonly activeCategoryTabs = computed<string[]>(() =>
    this.selectedCategoryValues().map(String),
  );

  /** «Todas» solo se ve activa cuando no hay ninguna categoría elegida. */
  readonly activeCategoryTab = computed<string>(() =>
    this.activeCategoryTabs().length ? '' : ALL_CATEGORIES_TAB,
  );

  readonly showCategorySearch = computed<boolean>(
    () => this.categoryOptions().length > CATEGORY_SEARCH_THRESHOLD,
  );

  readonly categorySearchOptions = computed<MultiSelectorOption[]>(() => [
    { value: WITHOUT_CATEGORY_VALUE, label: 'Sin categoría' },
    ...this.categoryOptions().map(({ value, label }) => ({ value, label })),
  ]);

  /** Ids de la página actual. Base de las tres acciones de cliente. */
  readonly pageIds = computed<number[]>(() =>
    this.products().map((product) => product.id),
  );

  /** Tri-estado de "seleccionar la página visible". */
  readonly pageSelectionState = computed<RowSelectionState>(() => {
    const ids = this.pageIds();
    if (ids.length === 0) {
      return 'none';
    }
    const selected = this.selectedIds();
    let hits = 0;
    for (const id of ids) {
      if (selected.has(id)) {
        hits += 1;
      }
    }
    if (hits === 0) {
      return 'none';
    }
    return hits === ids.length ? 'all' : 'some';
  });

  readonly selectedCount = computed<number>(() => this.selectedIds().size);

  readonly hasActiveFilters = computed<boolean>(() =>
    hasActiveBulkFilters(this.filters()),
  );

  readonly columns: TableColumn[] = [
    { key: 'name', label: 'Producto', sortable: false, priority: 1 },
    { key: 'sku', label: 'SKU', sortable: false, priority: 2, defaultValue: '—' },
    {
      key: 'product_type',
      label: 'Tipo',
      sortable: false,
      priority: 3,
      // `app-table` solo corre `transform` si `row[key]` no viene vacío, así que
      // `defaultValue` cubre los productos antiguos sin `product_type`.
      defaultValue: 'Producto Físico',
      transform: (value: any) => describeProductType(value),
    },
    {
      key: 'state',
      label: 'Estado',
      sortable: false,
      priority: 3,
      badge: true,
      // `colorMap` exige hex de 7 caracteres: una clase de Tailwind aquí se
      // pinta como texto crudo en el atributo `style` y el badge sale sin color.
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorMap: {
          active: '#16a34a',
          inactive: '#a1a1aa',
          archived: '#dc2626',
        },
      },
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleKey: 'sku',
    avatarFallbackIcon: 'package',
    avatarShape: 'square',
    badgeKey: 'state',
    badgeConfig: { type: 'status', size: 'sm' },
    detailKeys: [
      { key: 'sku', label: 'SKU', icon: 'barcode' },
      { key: 'product_type', label: 'Tipo', icon: 'layers' },
    ],
  };

  // ───────────────────────────────────────────────────────────────────────────
  // Acciones de selección resueltas en cliente
  // ───────────────────────────────────────────────────────────────────────────

  /** Marca o desmarca la página visible completa (tri-estado). */
  onTogglePage(): void {
    const ids = this.pageIds();
    if (ids.length === 0) {
      return;
    }
    const next = new Set(this.selectedIds());
    if (this.pageSelectionState() === 'all') {
      ids.forEach((id) => next.delete(id));
    } else {
      ids.forEach((id) => next.add(id));
    }
    this.selectedIds.set(next);
  }

  /** Invierte la selección DENTRO de la página visible. */
  onInvertPage(): void {
    const ids = this.pageIds();
    if (ids.length === 0) {
      return;
    }
    const next = new Set(this.selectedIds());
    for (const id of ids) {
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
    }
    this.selectedIds.set(next);
  }

  onClearSelection(): void {
    this.selectedIds.set(new Set<string | number>());
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Filtros
  // ───────────────────────────────────────────────────────────────────────────

  onSearchChange(term: string): void {
    this.filters.set({ ...this.filters(), search: term ?? '' });
  }

  onStateChange(value: string | number | null): void {
    this.filters.set({ ...this.filters(), state: value ? String(value) : '' });
  }

  /** «Más filtros» y sus etiquetas activas; los controles a la vista los siguen. */
  onCatalogFiltersChange(filters: BulkSelectionFilters): void {
    this.filters.set(filters);
    this.filterForm.patchValue({
      state: filters.state,
      categories: this.selectedCategoryValues(),
    });
  }

  /** Un toque agrega la categoría, otro la quita; «Todas» las quita todas. */
  onCategoryTab(id: string): void {
    if (id === ALL_CATEGORIES_TAB) {
      if (this.selectedCategoryValues().length) this.onCategoriesChange([]);
      return;
    }
    const current = this.selectedCategoryValues();
    const next = current.filter((value) => String(value) !== id);
    if (next.length === current.length) {
      next.push(id === WITHOUT_CATEGORY_VALUE ? id : Number(id));
    }
    this.onCategoriesChange(next);
  }

  /** Única escritura del filtro: la fila y el buscador quedan iguales. */
  onCategoriesChange(values: (string | number)[]): void {
    this.filterForm.controls.categories.setValue(values);
    this.filters.set({
      ...this.filters(),
      category_ids: values
        .filter((value) => value !== WITHOUT_CATEGORY_VALUE)
        .map(Number),
      without_category: values.includes(WITHOUT_CATEGORY_VALUE),
    });
  }

  /** Quita el chip «Importación #N»; los demás filtros siguen. */
  onImportRunRemoved(): void {
    this.filters.set({ ...this.filters(), import_run: '' });
  }

  onClearFilters(): void {
    this.filterForm.reset({
      search: '',
      state: '',
      categories: [],
    });
    this.filters.set({ ...EMPTY_BULK_SELECTION_FILTERS });
  }
}
