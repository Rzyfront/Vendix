/**
 * QUI-1410 — filtros para encontrar cualquier grupo de productos. Los usan las
 * tres ediciones masivas (Edición masiva, «Productos de una categoría» y
 * «Productos de una marca»): un filtro nuevo se agrega aquí y sale en las tres.
 *
 * Módulo puro: qué filtros hay, qué valor tienen y cómo se ven al estar activos.
 */
import type { KitchenMode } from '../../../../../core/models/store-settings.interface';
import type { SelectorOption } from '../../../../../shared/components/index';
import type { KdsStation } from '../../restaurant-ops/kds/interfaces';
import type { TaxCategory } from '../interfaces';
import { BULK_EDIT_PRODUCT_TYPE_LABELS } from './bulk-editable-fields.constant';

/** Dentro de un filtro los valores se unen; entre filtros se combinan. */
export interface BulkSelectionFilters {
  search: string;
  state: string;
  product_types: string[];
  /** QUI-1364 — en cualquiera de estas categorías. Vacío = todas. */
  category_ids: number[];
  /** QUI-1364 — «Sin categoría»; se suma a las categorías elegidas. */
  without_category: boolean;
  brand_ids: number[];
  without_brand: boolean;
  channels: string[];
  tax_category_ids: number[];
  without_tax: boolean;
  price_tier_ids: number[];
  without_price_tier: boolean;
  kds_ids: number[];
  without_kds: boolean;
  kds_delivery_modes: string[];
  uses: string[];
  /** `null` = no filtra. */
  has_stock: boolean | null;
  is_on_sale: boolean | null;
  has_image: boolean | null;
  /** «Ver lo importado»: importación que cargó los productos. Vacío = todas. */
  import_run: string;
}

export const EMPTY_BULK_SELECTION_FILTERS: BulkSelectionFilters = {
  search: '',
  state: '',
  product_types: [],
  category_ids: [],
  without_category: false,
  brand_ids: [],
  without_brand: false,
  channels: [],
  tax_category_ids: [],
  without_tax: false,
  price_tier_ids: [],
  without_price_tier: false,
  kds_ids: [],
  without_kds: false,
  kds_delivery_modes: [],
  uses: [],
  has_stock: null,
  is_on_sale: null,
  has_image: null,
  import_run: '',
};

/** Valor de «Sin categoría», «Sin marca»… dentro de su filtro. */
export const WITHOUT_VALUE = 'none';

/** Listas de la tienda con las que se arman los filtros. */
export interface BulkFilterCatalogs {
  categories: readonly SelectorOption[];
  brands: readonly SelectorOption[];
  taxes: readonly SelectorOption[];
  priceTiers: readonly SelectorOption[];
  kdsStations: readonly SelectorOption[];
  /** Estación y entrega por KDS solo existen en tiendas con cocina. */
  hasKitchen: boolean;
  /** QUI-1518 — en Física no hay pantalla: su entrega no se filtra. */
  kitchenMode: KitchenMode;
}

export const EMPTY_BULK_FILTER_CATALOGS: BulkFilterCatalogs = {
  categories: [],
  brands: [],
  taxes: [],
  priceTiers: [],
  kdsStations: [],
  hasKitchen: false,
  kitchenMode: 'virtual',
};

/** Las listas del catálogo; lo demás describe la cocina de la tienda. */
export type BulkFilterListKey = Exclude<
  keyof BulkFilterCatalogs,
  'hasKitchen' | 'kitchenMode'
>;

type ListKey =
  | 'product_types'
  | 'channels'
  | 'kds_delivery_modes'
  | 'uses';
type RelationKey =
  | 'category_ids'
  | 'brand_ids'
  | 'tax_category_ids'
  | 'price_tier_ids'
  | 'kds_ids';
type WithoutKey =
  | 'without_category'
  | 'without_brand'
  | 'without_tax'
  | 'without_price_tier'
  | 'without_kds';
type YesNoKey = 'has_stock' | 'is_on_sale' | 'has_image';

interface FilterDefBase {
  label: string;
  placeholder: string;
  kitchenOnly?: boolean;
  /** Solo con pantalla de cocina (Virtual o Híbrida). */
  screenOnly?: boolean;
}
export type BulkFilterDef =
  | (FilterDefBase & {
      kind: 'state';
      key: 'state';
      options: readonly SelectorOption[];
    })
  | (FilterDefBase & {
      kind: 'list';
      key: ListKey;
      options: readonly SelectorOption[];
    })
  | (FilterDefBase & {
      kind: 'relation';
      key: RelationKey;
      without: WithoutKey;
      withoutLabel: string;
      catalog: BulkFilterListKey;
    })
  | (FilterDefBase & {
      kind: 'yes-no';
      key: YesNoKey;
      yes: string;
      no: string;
    });

export const BULK_FILTER_DEFS: readonly BulkFilterDef[] = [
  {
    kind: 'state',
    key: 'state',
    label: 'Estado',
    placeholder: 'Todos los estados',
    options: [
      { value: 'active', label: 'Activo' },
      { value: 'inactive', label: 'Inactivo' },
    ],
  },
  {
    kind: 'relation',
    key: 'category_ids',
    without: 'without_category',
    withoutLabel: 'Sin categoría',
    catalog: 'categories',
    label: 'Categorías',
    placeholder: 'Todas las categorías',
  },
  {
    kind: 'relation',
    key: 'brand_ids',
    without: 'without_brand',
    withoutLabel: 'Sin marca',
    catalog: 'brands',
    label: 'Marcas',
    placeholder: 'Todas las marcas',
  },
  {
    kind: 'list',
    key: 'product_types',
    label: 'Tipo de producto',
    placeholder: 'Todos los tipos',
    options: Object.entries(BULK_EDIT_PRODUCT_TYPE_LABELS).map(
      ([value, label]) => ({ value, label }),
    ),
  },
  {
    kind: 'list',
    key: 'uses',
    label: 'Uso',
    placeholder: 'Cualquier uso',
    options: [
      { value: 'sellable', label: 'Vendible' },
      { value: 'ingredient', label: 'Insumo' },
      { value: 'internal_use', label: 'Uso interno' },
    ],
  },
  {
    kind: 'list',
    key: 'channels',
    label: 'Dónde se vende',
    placeholder: 'Cualquier canal',
    options: [
      { value: 'pos', label: 'Punto de venta' },
      { value: 'ecommerce', label: 'Tienda en línea' },
      { value: 'pos_only', label: 'Solo punto de venta' },
    ],
  },
  {
    kind: 'relation',
    key: 'tax_category_ids',
    without: 'without_tax',
    withoutLabel: 'Sin impuestos',
    catalog: 'taxes',
    label: 'Impuestos',
    placeholder: 'Cualquier impuesto',
  },
  {
    kind: 'relation',
    key: 'price_tier_ids',
    without: 'without_price_tier',
    withoutLabel: 'Sin tarifas',
    catalog: 'priceTiers',
    label: 'Tarifas',
    placeholder: 'Cualquier tarifa',
  },
  {
    kind: 'relation',
    key: 'kds_ids',
    without: 'without_kds',
    withoutLabel: 'Estación por defecto',
    catalog: 'kdsStations',
    label: 'Estación de cocina',
    placeholder: 'Cualquier estación',
    kitchenOnly: true,
  },
  {
    kind: 'list',
    key: 'kds_delivery_modes',
    label: 'Entrega por KDS',
    placeholder: 'Cualquier entrega',
    kitchenOnly: true,
    screenOnly: true,
    options: [
      { value: 'inherit', label: 'Según la tienda' },
      { value: 'yes', label: 'Sí' },
      { value: 'no', label: 'No' },
    ],
  },
  {
    kind: 'yes-no',
    key: 'has_stock',
    label: 'Existencias',
    placeholder: 'Con y sin existencias',
    yes: 'Con existencias',
    no: 'Sin existencias',
  },
  {
    kind: 'yes-no',
    key: 'is_on_sale',
    label: 'Oferta',
    placeholder: 'Con y sin oferta',
    yes: 'En oferta',
    no: 'Sin oferta',
  },
  {
    kind: 'yes-no',
    key: 'has_image',
    label: 'Foto',
    placeholder: 'Con y sin foto',
    yes: 'Con foto',
    no: 'Sin foto',
  },
];

export type BulkFilterKey = BulkFilterDef['key'];
export type BulkFilterValue = string | number;

/** Filtros que existen para esta tienda. */
export function visibleFilterDefs(
  catalogs: BulkFilterCatalogs,
): readonly BulkFilterDef[] {
  return BULK_FILTER_DEFS.filter(
    (def) =>
      (!def.kitchenOnly || catalogs.hasKitchen) &&
      (!def.screenOnly || catalogs.kitchenMode !== 'physical'),
  );
}

/** Opciones que se ofrecen en un filtro. */
export function filterOptions(
  def: BulkFilterDef,
  catalogs: BulkFilterCatalogs,
): SelectorOption[] {
  switch (def.kind) {
    case 'relation':
      return [
        { value: WITHOUT_VALUE, label: def.withoutLabel },
        ...catalogs[def.catalog].map(({ value, label }) => ({ value, label })),
      ];
    case 'yes-no':
      return [
        { value: 'yes', label: def.yes },
        { value: 'no', label: def.no },
      ];
    default:
      return [...def.options];
  }
}

/** Valores elegidos en un filtro. */
export function filterValues(
  filters: BulkSelectionFilters,
  def: BulkFilterDef,
): BulkFilterValue[] {
  switch (def.kind) {
    case 'state':
      return filters.state ? [filters.state] : [];
    case 'list':
      return [...filters[def.key]];
    case 'relation':
      return [
        ...(filters[def.without] ? [WITHOUT_VALUE] : []),
        ...filters[def.key],
      ];
    case 'yes-no': {
      const value = filters[def.key];
      return value === null ? [] : [value ? 'yes' : 'no'];
    }
  }
}

/** Copia de los filtros con esos valores en uno de ellos. */
export function withFilterValues(
  filters: BulkSelectionFilters,
  def: BulkFilterDef,
  values: readonly BulkFilterValue[],
): BulkSelectionFilters {
  switch (def.kind) {
    case 'state':
      return { ...filters, state: String(values[0] ?? '') };
    case 'list':
      return { ...filters, [def.key]: values.map(String) };
    case 'relation':
      return {
        ...filters,
        [def.key]: values.filter((v) => v !== WITHOUT_VALUE).map(Number),
        [def.without]: values.includes(WITHOUT_VALUE),
      };
    case 'yes-no':
      return {
        ...filters,
        [def.key]: values.length === 0 ? null : values[0] === 'yes',
      };
  }
}

/** Un valor activo, para mostrarlo y quitarlo con un toque. */
export interface ActiveBulkFilter {
  id: string;
  label: string;
  def: BulkFilterDef;
  value: BulkFilterValue;
}

export function activeBulkFilters(
  filters: BulkSelectionFilters,
  catalogs: BulkFilterCatalogs,
): ActiveBulkFilter[] {
  // Sobre TODOS los filtros, no solo los visibles: nada filtra a escondidas.
  return BULK_FILTER_DEFS.flatMap((def) => {
    const options = filterOptions(def, catalogs);
    return filterValues(filters, def).map((value) => {
      const name =
        options.find((o) => String(o.value) === String(value))?.label ??
        String(value);
      return {
        id: `${def.key}:${value}`,
        // «Sí»/«Activo» solos no dicen de qué filtro son.
        label:
          def.kind === 'yes-no' || (def.kind === 'relation' && value === WITHOUT_VALUE)
            ? name
            : `${def.label}: ${name}`,
        def,
        value,
      };
    });
  });
}

export function withoutActiveFilter(
  filters: BulkSelectionFilters,
  active: ActiveBulkFilter,
): BulkSelectionFilters {
  return withFilterValues(
    filters,
    active.def,
    filterValues(filters, active.def).filter((v) => v !== active.value),
  );
}

export function hasActiveBulkFilters(filters: BulkSelectionFilters): boolean {
  return (
    Boolean(filters.search.trim()) ||
    Boolean(filters.import_run) ||
    BULK_FILTER_DEFS.some((def) => filterValues(filters, def).length > 0)
  );
}

/**
 * Estación como opción de filtro. Las inactivas también salen, marcadas: hay que
 * poder encontrar los productos que quedaron en una para moverlos.
 */
export function kdsStationFilterOption(
  station: Pick<KdsStation, 'id' | 'name' | 'is_active' | 'is_default'>,
): SelectorOption {
  const note = !station.is_active
    ? ' (inactiva)'
    : station.is_default
      ? ' (por defecto)'
      : '';
  return { value: station.id, label: `${station.name}${note}` };
}

/** Impuesto como opción: nombre y tarifa. */
export function taxCategoryOption(tax: TaxCategory): SelectorOption {
  const rawRate = tax.rate ?? tax.tax_rates?.[0]?.rate ?? 0;
  const rate = parseFloat(String(rawRate));
  const percent =
    !isNaN(rate) && rate > 0
      ? ` (${rate > 1 ? rate : (rate * 100).toFixed(0)}%)`
      : '';
  return { value: tax.id, label: `${tax.name}${percent}` };
}
