import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { resolveProductLowStockThreshold } from '../../inventory/shared/helpers/low-stock-threshold.helper';
import { mergeStoreSettingsWithDefaults } from '../../settings/defaults/default-store-settings';
import { PURCHASE_UOM_RELATIONS_SELECT } from './purchase-uom-factor.util';

/**
 * Lo que necesita `create_purchase_orders` para armar varias órdenes de una
 * vez: productos (o los que están por agotarse), proveedores, bodega, último
 * costo y lo que ya viene en camino. Solo lecturas, y siempre las mismas pocas
 * consultas sin importar cuántos productos vengan.
 *
 * Todo sale acotado a la tienda: `create()` valida proveedor y bodega por
 * organización y no revisa de qué tienda es el producto, así que lo ajeno
 * tiene que quedarse por fuera aquí.
 */

/** Techo del universo de stock bajo; el mismo del reporte por proveedor. */
const LOW_STOCK_UNIVERSE = 10_000;
/** Órdenes recientes donde se busca el último costo de cada proveedor. */
const RECENT_ORDERS = 300;

const PRODUCT_SELECT = {
  id: true,
  name: true,
  sku: true,
  state: true,
  cost_price: true,
  is_ingredient: true,
  stock_uom_id: true,
  purchase_uom_id: true,
  purchase_to_stock_factor: true,
  ...PURCHASE_UOM_RELATIONS_SELECT,
  product_variants: {
    orderBy: { id: 'asc' as const },
    select: { id: true, name: true, sku: true, cost_price: true },
  },
};

export interface BulkPurchaseStock {
  product_id: number;
  product_variant_id: number | null;
  /** Disponible en las bodegas de la tienda, en unidad de inventario. */
  available: number;
  /** Cuánto conviene pedir, en unidad de inventario. */
  needed: number;
}

export interface BulkPurchaseContext {
  products: any[];
  low_stock: BulkPurchaseStock[];
  locations: Array<{ id: number; name: string; is_default: boolean }>;
  suppliers: Array<{ id: number; name: string; state: string }>;
  /** Proveedor preferido primero; luego el más barato. */
  supplier_links: Array<{
    product_id: number;
    supplier_id: number;
    /** Por unidad de inventario. */
    cost_per_unit: number | null;
    min_order_qty: number | null;
  }>;
  /** Último costo sin impuestos, por unidad de COMPRA. */
  last_costs: Array<{
    supplier_id: number;
    product_id: number;
    product_variant_id: number | null;
    unit_price: number;
  }>;
  /** Órdenes sin terminar que ya traen el producto. */
  on_order: Array<{
    purchase_order_id: number;
    order_number: string;
    product_id: number;
    product_variant_id: number | null;
  }>;
}

const toNumber = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * Cuánto pedir: la cantidad de reorden que definió la tienda; si no hay, hasta
 * el stock máximo; si tampoco, hasta el doble del mínimo.
 */
export function neededQuantity(
  product: { reorder_quantity?: unknown; max_stock_level?: unknown },
  threshold: number,
  available: number,
): number {
  const reorder = toNumber(product.reorder_quantity) ?? 0;
  if (reorder > 0) return reorder;
  const max = toNumber(product.max_stock_level) ?? 0;
  const target = max > threshold ? max : Math.max(threshold * 2, 1);
  return Math.max(target - available, 1);
}

async function readLowStock(
  prisma: StorePrismaService,
  categoryId: number | null,
): Promise<BulkPurchaseStock[]> {
  const [settingsRow, products] = await Promise.all([
    prisma.store_settings.findFirst({ select: { settings: true } }),
    prisma.products.findMany({
      where: {
        state: 'active',
        track_inventory: true,
        ...(categoryId && {
          product_categories: { some: { category_id: categoryId } },
        }),
      },
      select: {
        id: true,
        min_stock_level: true,
        reorder_point: true,
        max_stock_level: true,
        reorder_quantity: true,
        product_variants: {
          select: { id: true, track_inventory_override: true },
        },
      },
      take: LOW_STOCK_UNIVERSE,
    }),
  ]);
  if (!products.length) return [];
  const settings = mergeStoreSettingsWithDefaults(settingsRow?.settings as any);
  const levels = await prisma.stock_levels.findMany({
    where: {
      product_id: { in: products.map((row) => row.id) },
      inventory_locations: { is_central_warehouse: false },
    },
    select: {
      product_id: true,
      product_variant_id: true,
      quantity_available: true,
    },
  });
  const available = new Map<string, number>();
  for (const level of levels) {
    const key = `${level.product_id}:${level.product_variant_id ?? 0}`;
    available.set(
      key,
      (available.get(key) ?? 0) + Number(level.quantity_available ?? 0),
    );
  }
  return products
    .flatMap((product) => {
      const threshold = resolveProductLowStockThreshold(settings, product);
      // Con variantes se repone cada variante: la orden no acepta la línea base.
      const units: Array<number | null> = product.product_variants.length
        ? product.product_variants
            .filter((row) => row.track_inventory_override !== false)
            .map((row) => row.id)
        : [null];
      return units.flatMap((variantId) => {
        const stock = available.get(`${product.id}:${variantId ?? 0}`) ?? 0;
        if (stock > threshold) return [];
        return [
          {
            product_id: product.id,
            product_variant_id: variantId,
            available: stock,
            needed: neededQuantity(product, threshold, stock),
            urgency: threshold > 0 ? stock / threshold : stock,
          },
        ];
      });
    })
    .sort((a, b) => a.urgency - b.urgency || a.product_id - b.product_id)
    .map(({ urgency: _urgency, ...row }) => row);
}

export async function loadBulkPurchaseContext(
  prisma: StorePrismaService,
  params: {
    store_id: number;
    product_ids?: number[];
    supplier_ids?: number[];
    low_stock?: { category_id: number | null };
  },
): Promise<BulkPurchaseContext> {
  const lowStock = params.low_stock
    ? await readLowStock(prisma, params.low_stock.category_id)
    : [];
  const ids = [
    ...new Set([
      ...(params.product_ids ?? []),
      ...lowStock.map((row) => row.product_id),
    ]),
  ];

  const [products, store, locations, links] = await Promise.all([
    prisma.products.findMany({
      where: { id: { in: ids } },
      select: PRODUCT_SELECT,
    }),
    prisma.stores.findFirst({
      where: { id: params.store_id },
      select: { default_location_id: true },
    }),
    prisma.inventory_locations.findMany({
      where: { store_id: params.store_id, is_active: true },
      select: {
        id: true,
        name: true,
        is_default: true,
        is_central_warehouse: true,
      },
      orderBy: { id: 'asc' },
    }),
    prisma.supplier_products.findMany({
      where: {
        product_id: { in: ids },
        suppliers: {
          state: 'active',
          supplier_category: 'goods',
          OR: [{ store_id: params.store_id }, { store_id: null }],
        },
      },
      select: {
        product_id: true,
        supplier_id: true,
        cost_per_unit: true,
        min_order_qty: true,
      },
      orderBy: [
        { is_preferred: 'desc' },
        { cost_per_unit: { sort: 'asc', nulls: 'last' } },
        { id: 'asc' },
      ],
    }),
  ]);

  const supplierIds = [
    ...new Set([
      ...(params.supplier_ids ?? []),
      ...links.map((row) => row.supplier_id),
    ]),
  ];
  const linesOfThese = {
    where: { product_id: { in: ids } },
    select: {
      product_id: true,
      product_variant_id: true,
      unit_price_net: true,
      unit_cost: true,
    },
  };
  const [suppliers, recent, open] = await Promise.all([
    prisma.suppliers.findMany({
      where: {
        id: { in: supplierIds },
        OR: [{ store_id: params.store_id }, { store_id: null }],
      },
      select: { id: true, name: true, state: true },
    }),
    prisma.purchase_orders.findMany({
      where: {
        supplier_id: { in: supplierIds },
        status: { in: ['approved', 'partial', 'received'] },
        purchase_order_items: { some: { product_id: { in: ids } } },
      },
      select: { supplier_id: true, purchase_order_items: linesOfThese },
      orderBy: { id: 'desc' },
      take: RECENT_ORDERS,
    }),
    prisma.purchase_orders.findMany({
      where: {
        status: { in: ['draft', 'approved', 'partial'] },
        purchase_order_items: { some: { product_id: { in: ids } } },
      },
      select: {
        id: true,
        order_number: true,
        purchase_order_items: linesOfThese,
      },
      orderBy: { id: 'asc' },
    }),
  ]);

  return {
    products,
    low_stock: lowStock,
    locations: locations.map((row) => ({
      id: row.id,
      name: row.name,
      is_default: store?.default_location_id
        ? row.id === store.default_location_id
        : row.is_default,
    })),
    suppliers: suppliers.map((row) => ({
      id: row.id,
      name: row.name,
      state: String(row.state),
    })),
    supplier_links: links.map((row) => ({
      product_id: row.product_id,
      supplier_id: row.supplier_id,
      cost_per_unit: toNumber(row.cost_per_unit),
      min_order_qty: row.min_order_qty,
    })),
    // De la más reciente a la más vieja: gana la primera que aparezca.
    last_costs: recent.flatMap((order) =>
      order.purchase_order_items.flatMap((line) => {
        const price = toNumber(line.unit_price_net) ?? toNumber(line.unit_cost);
        return price && price > 0
          ? [
              {
                supplier_id: order.supplier_id,
                product_id: line.product_id,
                product_variant_id: line.product_variant_id,
                unit_price: price,
              },
            ]
          : [];
      }),
    ),
    on_order: open.flatMap((order) =>
      order.purchase_order_items.map((line) => ({
        purchase_order_id: order.id,
        order_number: order.order_number,
        product_id: line.product_id,
        product_variant_id: line.product_variant_id,
      })),
    ),
  };
}
