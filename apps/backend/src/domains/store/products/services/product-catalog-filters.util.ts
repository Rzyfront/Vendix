import type { Prisma } from '@prisma/client';
import { NEVER_SELLABLE_WHERE } from './product-usage-nature.util';

/**
 * QUI-1410 — filtros de catálogo de varios valores (edición masiva).
 *
 * Una sola casa para las DOS formas del mismo filtro: el `where` de Prisma
 * (listado, `/ids`) y su espejo SQL (búsqueda con texto). Si viven separadas,
 * «Seleccionar todos los del filtro» puede tomar productos que la lista no
 * muestra. Todo filtro nuevo se agrega aquí, en las tres funciones.
 *
 * Reglas: valores de un mismo filtro se unen (cualquiera de ellos); filtros
 * distintos se combinan (todos a la vez). Vacío o ausente = no filtra.
 */
export const CATALOG_CHANNELS = ['pos', 'ecommerce', 'pos_only'] as const;
export type CatalogChannel = (typeof CATALOG_CHANNELS)[number];

export const CATALOG_KDS_DELIVERY = ['inherit', 'yes', 'no'] as const;
export type CatalogKdsDelivery = (typeof CATALOG_KDS_DELIVERY)[number];

export const CATALOG_USES = ['sellable', 'ingredient', 'internal_use'] as const;
export type CatalogUse = (typeof CATALOG_USES)[number];

/** Archivado = eliminado (QUI-1097): nunca se ofrece como filtro múltiple. */
export const CATALOG_STATES = ['active', 'inactive'] as const;
export const CATALOG_PRODUCT_TYPES = ['physical', 'service', 'prepared'] as const;

/** Subconjunto de `ProductQueryDto` que leen estos filtros. */
export interface CatalogFilterQuery {
  readonly brand_ids?: readonly number[];
  readonly without_brand?: boolean;
  readonly product_types?: readonly string[];
  readonly states?: readonly string[];
  readonly channels?: readonly string[];
  readonly tax_category_ids?: readonly number[];
  readonly without_tax?: boolean;
  readonly price_tier_ids?: readonly number[];
  readonly without_price_tier?: boolean;
  readonly kds_ids?: readonly number[];
  readonly without_kds?: boolean;
  readonly kds_delivery_modes?: readonly string[];
  readonly uses?: readonly string[];
  readonly has_stock?: boolean;
  readonly is_on_sale?: boolean;
  readonly has_image?: boolean;
}

type Where = Prisma.productsWhereInput;

const filled = <T>(values: readonly T[] | undefined): T[] => [
  ...(values ?? []),
];
const anyOf = (options: Where[]): Where =>
  options.length === 1 ? options[0] : { OR: options };

/** Vendible en caja: mismo criterio que la rejilla del Punto de venta. */
const POS_WHERE: Where = {
  is_sellable: true,
  NOT: NEVER_SELLABLE_WHERE,
  lodging_unit_type: { is: null },
};

/**
 * Existencias como las muestra el listado: con variantes cuentan solo las de
 * las variantes; sin variantes, las del producto.
 */
const IN_STOCK_WHERE: Where = {
  OR: [
    {
      product_variants: { none: {} },
      stock_levels: { some: { quantity_available: { gt: 0 } } },
    },
    {
      product_variants: { some: {} },
      stock_levels: {
        some: {
          product_variant_id: { not: null },
          quantity_available: { gt: 0 },
        },
      },
    },
  ],
};

const CHANNEL_WHERE: Record<CatalogChannel, Where> = {
  pos: POS_WHERE,
  ecommerce: { available_for_ecommerce: true },
  pos_only: { ...POS_WHERE, available_for_ecommerce: false },
};
const KDS_DELIVERY_WHERE: Record<CatalogKdsDelivery, Where> = {
  inherit: { kds_delivery: null },
  yes: { kds_delivery: true },
  no: { kds_delivery: false },
};
const USE_WHERE: Record<CatalogUse, Where> = {
  sellable: { is_sellable: true, usage_nature: 'sale' },
  ingredient: { is_ingredient: true },
  internal_use: { usage_nature: 'internal_use' },
};

/** Condiciones AND para `products.findMany`. */
export function catalogFilterWhere(query: CatalogFilterQuery): Where[] {
  const and: Where[] = [];

  const brandIds = filled(query.brand_ids);
  if (brandIds.length) {
    and.push(
      anyOf([
        { brand_id: { in: brandIds } },
        ...(query.without_brand ? [{ brand_id: null }] : []),
      ]),
    );
  }
  const types = filled(query.product_types);
  if (types.length) {
    and.push({ product_type: { in: types } } as Where);
  }
  const states = filled(query.states);
  if (states.length) {
    and.push({ state: { in: states } } as Where);
  }
  const channels = filled(query.channels) as CatalogChannel[];
  if (channels.length) {
    and.push(anyOf(channels.map((channel) => CHANNEL_WHERE[channel])));
  }
  const taxes = filled(query.tax_category_ids);
  if (taxes.length || query.without_tax) {
    and.push(
      anyOf([
        ...(taxes.length
          ? [
              {
                product_tax_assignments: {
                  some: { tax_category_id: { in: taxes } },
                },
              },
            ]
          : []),
        ...(query.without_tax
          ? [{ product_tax_assignments: { none: {} } }]
          : []),
      ]),
    );
  }
  const tiers = filled(query.price_tier_ids);
  if (tiers.length || query.without_price_tier) {
    and.push(
      anyOf([
        ...(tiers.length
          ? [
              {
                product_price_tier_assignments: {
                  some: { price_tier_id: { in: tiers } },
                },
              },
            ]
          : []),
        ...(query.without_price_tier
          ? [{ product_price_tier_assignments: { none: {} } }]
          : []),
      ]),
    );
  }
  const kds = filled(query.kds_ids);
  if (kds.length || query.without_kds) {
    and.push(
      anyOf([
        ...(kds.length ? [{ kds_id: { in: kds } }] : []),
        ...(query.without_kds ? [{ kds_id: null }] : []),
      ]),
    );
  }
  const delivery = filled(query.kds_delivery_modes) as CatalogKdsDelivery[];
  if (delivery.length) {
    and.push(anyOf(delivery.map((mode) => KDS_DELIVERY_WHERE[mode])));
  }
  const uses = filled(query.uses) as CatalogUse[];
  if (uses.length) {
    and.push(anyOf(uses.map((use) => USE_WHERE[use])));
  }
  if (query.has_stock === true) and.push(IN_STOCK_WHERE);
  // «Sin existencias» = agotado: solo tiene sentido en lo que lleva inventario.
  if (query.has_stock === false) {
    and.push({ track_inventory: true, NOT: IN_STOCK_WHERE });
  }
  if (query.is_on_sale !== undefined) {
    and.push({ is_on_sale: query.is_on_sale });
  }
  if (query.has_image !== undefined) {
    and.push({
      product_images: query.has_image ? { some: {} } : { none: {} },
    });
  }
  return and;
}

const EXISTS_VARIANT = `EXISTS (SELECT 1 FROM public.product_variants cfv WHERE cfv.product_id = p.id)`;
const SQL_POS = `(p.is_sellable = true AND p.usage_nature = 'sale' AND NOT EXISTS (SELECT 1 FROM public.lodging_unit_types cfl WHERE cfl.product_id = p.id))`;
const SQL_IN_STOCK = `EXISTS (SELECT 1 FROM public.stock_levels cfs WHERE cfs.product_id = p.id AND cfs.quantity_available > 0 AND (cfs.product_variant_id IS NOT NULL OR NOT ${EXISTS_VARIANT}))`;

const CHANNEL_SQL: Record<CatalogChannel, string> = {
  pos: SQL_POS,
  ecommerce: `p.available_for_ecommerce = true`,
  pos_only: `(${SQL_POS} AND p.available_for_ecommerce = false)`,
};
const KDS_DELIVERY_SQL: Record<CatalogKdsDelivery, string> = {
  inherit: `p.kds_delivery IS NULL`,
  yes: `p.kds_delivery = true`,
  no: `p.kds_delivery = false`,
};
const USE_SQL: Record<CatalogUse, string> = {
  sellable: `(p.is_sellable = true AND p.usage_nature = 'sale')`,
  ingredient: `p.is_ingredient = true`,
  internal_use: `p.usage_nature = 'internal_use'`,
};

const invalid = (message: string): never => {
  throw new Error(`[CatalogFilter] ${message}`);
};
const ids = (values: readonly number[], field: string): number[] =>
  values.map((id) =>
    Number.isInteger(id) && id > 0
      ? id
      : invalid(`${field} debe tener enteros positivos`),
  );
const allowed = (
  values: readonly string[],
  allowlist: readonly string[],
  field: string,
): string[] =>
  values.map((value) =>
    allowlist.includes(value)
      ? value
      : invalid(`${field} inválido: ${String(value)}`),
  );
const orSql = (parts: string[]): string =>
  parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`;

/**
 * Espejo SQL de `catalogFilterWhere` sobre `products p`. `push` registra el
 * valor y devuelve su `$n`: ningún valor se interpola.
 */
export function catalogFilterSql(
  query: CatalogFilterQuery,
  push: (value: unknown) => string,
): string[] {
  const and: string[] = [];
  const intArray = (values: readonly number[], field: string) =>
    `ANY(${push(ids(values, field))}::int[])`;
  const textArray = (
    values: readonly string[],
    allowlist: readonly string[],
    field: string,
  ) => `ANY(${push(allowed(values, allowlist, field))}::text[])`;

  if (query.brand_ids?.length) {
    and.push(
      orSql([
        `p.brand_id = ${intArray(query.brand_ids, 'brand_ids')}`,
        ...(query.without_brand ? [`p.brand_id IS NULL`] : []),
      ]),
    );
  }
  if (query.product_types?.length) {
    and.push(
      `p.product_type::text = ${textArray(query.product_types, CATALOG_PRODUCT_TYPES, 'product_types')}`,
    );
  }
  if (query.states?.length) {
    and.push(
      `p.state::text = ${textArray(query.states, CATALOG_STATES, 'states')}`,
    );
  }
  if (query.channels?.length) {
    const channels = allowed(query.channels, CATALOG_CHANNELS, 'channels');
    and.push(orSql(channels.map((c) => CHANNEL_SQL[c as CatalogChannel])));
  }
  const related = (
    table: string,
    column: string,
    values: readonly number[] | undefined,
    without: boolean | undefined,
    field: string,
  ) => {
    if (!values?.length && !without) return;
    and.push(
      orSql([
        ...(values?.length
          ? [
              `EXISTS (SELECT 1 FROM public.${table} cfa WHERE cfa.product_id = p.id AND cfa.${column} = ${intArray(values, field)})`,
            ]
          : []),
        ...(without
          ? [
              `NOT EXISTS (SELECT 1 FROM public.${table} cfa WHERE cfa.product_id = p.id)`,
            ]
          : []),
      ]),
    );
  };
  related(
    'product_tax_assignments',
    'tax_category_id',
    query.tax_category_ids,
    query.without_tax,
    'tax_category_ids',
  );
  related(
    'product_price_tier_assignments',
    'price_tier_id',
    query.price_tier_ids,
    query.without_price_tier,
    'price_tier_ids',
  );
  if (query.kds_ids?.length || query.without_kds) {
    and.push(
      orSql([
        ...(query.kds_ids?.length
          ? [`p.kds_id = ${intArray(query.kds_ids, 'kds_ids')}`]
          : []),
        ...(query.without_kds ? [`p.kds_id IS NULL`] : []),
      ]),
    );
  }
  if (query.kds_delivery_modes?.length) {
    const modes = allowed(
      query.kds_delivery_modes,
      CATALOG_KDS_DELIVERY,
      'kds_delivery_modes',
    );
    and.push(
      orSql(modes.map((m) => KDS_DELIVERY_SQL[m as CatalogKdsDelivery])),
    );
  }
  if (query.uses?.length) {
    const uses = allowed(query.uses, CATALOG_USES, 'uses');
    and.push(orSql(uses.map((u) => USE_SQL[u as CatalogUse])));
  }
  if (query.has_stock === true) and.push(SQL_IN_STOCK);
  if (query.has_stock === false) {
    and.push(`(p.track_inventory = true AND NOT ${SQL_IN_STOCK})`);
  }
  if (query.is_on_sale !== undefined) {
    and.push(`p.is_on_sale = ${push(query.is_on_sale)}::boolean`);
  }
  if (query.has_image !== undefined) {
    and.push(
      `${query.has_image ? '' : 'NOT '}EXISTS (SELECT 1 FROM public.product_images cfi WHERE cfi.product_id = p.id)`,
    );
  }
  return and;
}

/** Sufijo de la clave de caché; vacío cuando no hay ninguno activo. */
export function catalogFilterCacheKey(query: CatalogFilterQuery): string {
  const list = (tag: string, values?: readonly (string | number)[]) =>
    values?.length ? `|${tag}:${[...values].map(String).sort().join(',')}` : '';
  const flag = (tag: string, value?: boolean) =>
    value === undefined ? '' : `|${tag}:${value ? 1 : 0}`;
  return (
    list('bs', query.brand_ids) +
    list('pt', query.product_types) +
    list('ss', query.states) +
    list('ch', query.channels) +
    list('tx', query.tax_category_ids) +
    (query.without_tax ? '|wt' : '') +
    list('pr', query.price_tier_ids) +
    (query.without_price_tier ? '|wp' : '') +
    list('ks', query.kds_ids) +
    (query.without_kds ? '|wk' : '') +
    list('kd', query.kds_delivery_modes) +
    list('us', query.uses) +
    flag('st', query.has_stock) +
    flag('os', query.is_on_sale) +
    flag('im', query.has_image)
  );
}
