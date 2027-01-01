import type { Prisma } from '@prisma/client';

/**
 * QUI-1527 — orden elegido del listado de productos («Ordenar por» del POS).
 * Módulo hoja: lo importan el DTO y el servicio.
 */
export const PRODUCT_SORTS = [
  'price_asc',
  'price_desc',
  'name_asc',
  'name_desc',
  'best_selling',
  'newest',
] as const;
export type ProductSort = (typeof PRODUCT_SORTS)[number];

/** Órdenes que la base no sabe dar igual que la tarjeta: se calculan aquí. */
export type ComputedProductSort = Exclude<
  ProductSort,
  'best_selling' | 'newest'
>;

export function isComputedSort(sort: ProductSort): sort is ComputedProductSort {
  return sort !== 'best_selling' && sort !== 'newest';
}

export interface ProductSortRow {
  id: number;
  created_at: Date | string | null;
  name?: string;
  price?: number;
}

/** Tildes y mayúsculas no cuentan, y «Talla 2» va antes que «Talla 10». */
const NAME_COLLATOR = new Intl.Collator('es', {
  sensitivity: 'base',
  numeric: true,
});

const timeOf = (row: ProductSortRow): number =>
  row.created_at ? new Date(row.created_at).getTime() : 0;

/** QUI-1535 — sin precio va al final: un 0 no es «lo más barato». */
const withoutPrice = (row: ProductSortRow): number =>
  (row.price ?? 0) > 0 ? 0 : 1;

/** Ids en el orden pedido; a igual precio o nombre, el más reciente primero. */
export function sortProductIds(
  rows: readonly ProductSortRow[],
  sort: ComputedProductSort,
): number[] {
  const direction = sort.endsWith('_desc') ? -1 : 1;
  const byPrice = sort.startsWith('price');
  const compare = byPrice
    ? (a: ProductSortRow, b: ProductSortRow) => (a.price ?? 0) - (b.price ?? 0)
    : (a: ProductSortRow, b: ProductSortRow) =>
        NAME_COLLATOR.compare((a.name ?? '').trim(), (b.name ?? '').trim());
  return [...rows]
    .sort(
      (a, b) =>
        (byPrice ? withoutPrice(a) - withoutPrice(b) : 0) ||
        direction * compare(a, b) ||
        timeOf(b) - timeOf(a) ||
        b.id - a.id,
    )
    .map((row) => row.id);
}

const NEWEST: Prisma.productsOrderByWithRelationInput[] = [
  { created_at: { sort: 'desc', nulls: 'last' } },
  { id: 'desc' },
];

/**
 * Orden de la base: exacto para «más recientes»; aproximado (precio base sin
 * impuestos ni ofertas) para catálogos demasiado grandes para calcularlo.
 */
export function productSortOrderBy(
  sort: ProductSort,
): Prisma.productsOrderByWithRelationInput[] {
  switch (sort) {
    case 'price_asc':
      return [{ base_price: 'asc' }, ...NEWEST];
    case 'price_desc':
      return [{ base_price: 'desc' }, ...NEWEST];
    case 'name_asc':
      return [{ name: 'asc' }, ...NEWEST];
    case 'name_desc':
      return [{ name: 'desc' }, ...NEWEST];
    default:
      return NEWEST;
  }
}

/** Lo mínimo para calcular el precio que muestra la fila del producto. */
export const PRODUCT_PRICE_SORT_SELECT = {
  id: true,
  created_at: true,
  base_price: true,
  is_on_sale: true,
  sale_price: true,
  product_type: true,
  service_pricing_type: true,
  service_duration_minutes: true,
  product_categories: { select: { category_id: true } },
  product_tax_assignments: {
    select: {
      is_inclusive: true,
      tax_categories: {
        select: {
          is_inclusive: true,
          tax_rates: { select: { rate: true, is_inclusive: true } },
        },
      },
    },
  },
  product_variants: {
    select: {
      is_on_sale: true,
      sale_price: true,
      price_override: true,
      service_pricing_type: true,
      service_duration_minutes: true,
    },
  },
} satisfies Prisma.productsSelect;
