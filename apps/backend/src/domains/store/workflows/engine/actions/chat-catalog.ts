import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { CHAT_SELLABLE_WHERE } from '../../../customers/crm/chat-orders/sellable-catalog.util';
import { variantLabel } from '../../../customers/crm/chat-orders/chat-bookings.service';
import { matchScore } from '../../../customers/crm/chat-orders/chat-order-match.util';
import { resolveComboAvailability } from '../../../inventory/shared/helpers/combo-availability.helper';
import { sellableStockLevelsWhere } from '../../../inventory/shared/helpers/pos-stock-scope.helper';
import {
  ProductLike,
  VariantLike,
  calculateVariantFinalPrice,
  resolveVariantEffectivePrice,
} from '../../../taxes/utils/final-price.util';
import { CatalogPrice, isSaid } from '../workflow-agent-prices.logic';
import { words } from '../workflow-agent-facts.logic';
import { ChatCatalogEntry, chatCatalogEntry, matchBigChatCatalog, queryParts } from './chat-catalog-match.util';

/** Shelf-price fields of a product or variant (same ladder as the POS). */
export const PRICE_SELECT = {
  is_on_sale: true,
  sale_price: true,
  service_pricing_type: true,
  service_duration_minutes: true,
} as const;

const PAGE = 2000;
const MAX_CATALOG_ROWS = 20_000;
const CATALOG_CACHE_TTL_MS = 30_000;
const MAX_CACHED_STORES = 64;
const MAX_VARIANTS = 15;
/** Stays under what the AI reads of a tool (AI_TOOL_DATA_MAX_CHARS), whole. */
const MAX_RESULT_CHARS = 7000;
/** They are made or given when sold: the stock guard of an order skips them. */
const WITHOUT_OWN_STOCK = ['service', 'prepared'];

const catalogCache = new WeakMap<
  object,
  Map<number, { expiresAt: number; entries: ChatCatalogEntry[] }>
>();

const money = (value: number): number => Math.round(value * 100) / 100;

interface SellableVariant extends VariantLike {
  id: number;
  name: string | null;
  sku: string;
  attributes: never;
  track_inventory_override: boolean | null;
}

/** A product as the chat sells it. */
export interface SellableProduct extends ProductLike {
  id: number;
  name: string;
  product_type: string;
  requires_booking: boolean;
  is_combo: boolean;
  pricing_type: string | null;
  price_unit_quantity: number | null;
  track_inventory: boolean;
  product_variants: SellableVariant[];
  stock_levels: Array<{ product_variant_id: number | null; quantity_available: unknown }>;
}

const sellableSelect = (storeId?: number) => ({
  id: true,
  name: true,
  base_price: true,
  product_type: true,
  requires_booking: true,
  is_combo: true,
  pricing_type: true,
  price_unit_quantity: true,
  track_inventory: true,
  ...PRICE_SELECT,
  product_tax_assignments: {
    include: { tax_categories: { include: { tax_rates: true } } },
  },
  product_variants: {
    select: {
      id: true,
      name: true,
      sku: true,
      attributes: true,
      price_override: true,
      track_inventory_override: true,
      ...PRICE_SELECT,
    },
    orderBy: { id: 'asc' as const },
  },
  stock_levels: {
    ...(storeId !== undefined ? { where: sellableStockLevelsWhere(storeId) } : {}),
    select: { product_variant_id: true, quantity_available: true },
  },
});

/** Products of the store by id, only the ones a chat may sell. */
export async function sellableProducts(
  prisma: StorePrismaService,
  ids: readonly number[],
  storeId?: number,
): Promise<Map<number, SellableProduct>> {
  const rows = (await prisma.products.findMany({
    where: { id: { in: [...ids] }, ...CHAT_SELLABLE_WHERE },
    select: sellableSelect(storeId),
  })) as unknown as SellableProduct[];
  return new Map(rows.map((row) => [row.id, row]));
}

/** Price before tax of one unit, as the order stores it. */
export const unitPrice = (product: SellableProduct, variant: SellableVariant | null): number =>
  money(resolveVariantEffectivePrice(variant, product));

export const sellableVariantName = (variant: SellableVariant): string => variantLabel(variant);

/** Sold by weight or by a fraction of its unit: the AI cannot say the quantity. */
export const soldByMeasure = (product: SellableProduct): boolean =>
  product.pricing_type === 'weight' || Number(product.price_unit_quantity ?? 1) > 1;

async function catalogEntries(prisma: StorePrismaService, storeId: number): Promise<ChatCatalogEntry[]> {
  let byStore = catalogCache.get(prisma);
  if (!byStore) {
    byStore = new Map();
    catalogCache.set(prisma, byStore);
  }
  const now = Date.now();
  const cached = byStore.get(storeId);
  if (cached && cached.expiresAt > now) return cached.entries;

  const entries: ChatCatalogEntry[] = [];
  let after = 0;
  for (;;) {
    const remaining = MAX_CATALOG_ROWS - entries.length;
    if (remaining <= 0) break;
    const take = Math.min(PAGE, remaining);
    const rows = await prisma.products.findMany({
      where: { id: { gt: after }, ...CHAT_SELLABLE_WHERE },
      orderBy: { id: 'asc' },
      take,
      select: {
        id: true,
        name: true,
        sku: true,
        product_variants: { select: { name: true, sku: true, attributes: true } },
        product_categories: { select: { categories: { select: { name: true } } } },
      },
    });
    for (const row of rows) {
      entries.push(
        chatCatalogEntry({
          id: row.id,
          name: row.name,
          sku: row.sku,
          variants: row.product_variants.map((v) => ({ name: variantLabel(v), sku: v.sku })),
          categories: row.product_categories.map((c) => c.categories.name),
        }),
      );
    }
    if (rows.length < take || entries.length >= MAX_CATALOG_ROWS) break;
    after = rows[rows.length - 1].id;
    // A big catalog never holds the other requests of the server.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (byStore.size >= MAX_CACHED_STORES) {
    const oldestKey = byStore.keys().next().value;
    if (oldestKey !== undefined) byStore.delete(oldestKey);
  }
  byStore.set(storeId, { expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, entries });
  return entries;
}

async function oversells(prisma: StorePrismaService, storeId: number): Promise<boolean> {
  const row = await prisma.store_settings.findFirst({
    where: { store_id: storeId },
    select: { settings: true },
  });
  const settings = row?.settings as { inventory?: { allow_negative_stock?: unknown } } | null;
  return settings?.inventory?.allow_negative_stock === true;
}

export interface ChatCatalogResult {
  products: Array<Record<string, unknown>>;
  total: number;
  more: number;
}

/**
 * QUI-1547 · Every active product or service that matches what the customer
 * wrote, with the price they will pay (tax included, as the order charges it)
 * and whether there is any. What is sold out is listed last and marked.
 */
export async function searchChatCatalog(
  prisma: StorePrismaService,
  storeId: number,
  query: string,
  limit: number,
): Promise<ChatCatalogResult> {
  const matches = await matchBigChatCatalog(query, await catalogEntries(prisma, storeId));
  // Review r21 (m8): evaluate availability on a wider window before slicing to `limit`
  // so sold-out top hits never hide available products right behind them.
  const candidateLimit = Math.min(matches.length, Math.max(limit * 4, 60));
  const ids = matches.slice(0, candidateLimit).map((m) => m.id);
  if (!ids.length) return { products: [], total: 0, more: 0 };
  const [byId, anyStock] = await Promise.all([
    sellableProducts(prisma, ids, storeId),
    oversells(prisma, storeId),
  ]);
  const rows = ids.map((id) => byId.get(id)).filter((p): p is SellableProduct => !!p);
  const combos = rows.filter((p) => p.is_combo).map((p) => p.id);
  const comboStock = combos.length
    ? await resolveComboAvailability(prisma, storeId, combos, {
        stockLevelsWhere: sellableStockLevelsWhere(storeId),
      })
    : new Map<number, { available: number | null }>();

  const isAvailable = (product: SellableProduct, variant: SellableVariant | null): boolean => {
    if (anyStock || WITHOUT_OWN_STOCK.includes(product.product_type)) return true;
    const combo = comboStock.get(product.id);
    if (combo) return combo.available === null || combo.available > 0;
    if (!(variant?.track_inventory_override ?? product.track_inventory)) return true;
    const units = product.stock_levels
      .filter((level) => (level.product_variant_id ?? null) === (variant?.id ?? null))
      .reduce((sum, level) => sum + Number(level.quantity_available ?? 0), 0);
    return units > 0;
  };
  const products = rows.map((product) => {
    const variants = product.product_variants
      .map((variant, order) => {
        const name = variantLabel(variant);
        return {
          id: variant.id,
          name,
          price: money(calculateVariantFinalPrice(variant, product)),
          available: isAvailable(product, variant),
          score: matchScore(query, `${product.name} ${name}`),
          order,
        };
      })
      .sort((a, b) => Number(b.available) - Number(a.available) || b.score - a.score || a.order - b.order)
      .map(({ id, name, price, available }) => ({ id, name, price, available }));
    return {
      id: product.id,
      name: product.name,
      type: product.product_type === 'service' || product.requires_booking ? 'service' : 'product',
      price: variants.length
        ? Math.min(...variants.map((v) => v.price))
        : money(calculateVariantFinalPrice(null, product)),
      available: variants.length ? variants.some((v) => v.available) : isAvailable(product, null),
      ...(product.requires_booking && {
        needs_booking: true,
        duration_minutes: product.service_duration_minutes ?? null,
      }),
      ...(soldByMeasure(product) && { sold_by_measure: true }),
      variants: variants.slice(0, MAX_VARIANTS),
      ...(variants.length > MAX_VARIANTS && { more_variants: variants.length - MAX_VARIANTS }),
    };
  });
  // Review r22 (m2): the best match of each thing they asked for stays even when it
  // is sold out, or the AI would say that the store does not sell it.
  const best = new Set(ids.slice(0, Math.max(1, queryParts(query).length)));
  const soldOut = products.filter((p) => !p.available);
  const available = products.filter((p) => p.available);
  const kept = soldOut.filter((p) => best.has(p.id)).slice(0, available.length ? limit - 1 : limit);
  const others = soldOut.filter((p) => !kept.includes(p));
  const shown = [...available.slice(0, limit - kept.length), ...kept, ...others].slice(0, limit);
  while (shown.length > 1 && JSON.stringify(shown).length > MAX_RESULT_CHARS) {
    // The last one that is not the best match of something.
    let last = shown.length - 1;
    while (last > 0 && best.has(shown[last].id)) last -= 1;
    shown.splice(last > 0 ? last : shown.length - 1, 1);
  }
  return { products: shown, total: matches.length, more: matches.length - shown.length };
}

/** With more products than these, which one is meant cannot be told. */
const MAX_PRICED = 200;

/**
 * DINERO · Review r24 (m1): what the active products `text` names cost to the
 * customer (tax included), with each of their variants. Empty: none of them, or
 * too many. What is sold by measure has no single price.
 */
export async function chatCatalogPrices(prisma: StorePrismaService, storeId: number, text: string): Promise<CatalogPrice[]> {
  const said = [...new Set(words(text))].filter((word) => /\p{L}{3}/u.test(word));
  const ids = (await catalogEntries(prisma, storeId)).filter(({ name }) => isSaid(name, said)).map(({ id }) => id);
  if (!ids.length || ids.length > MAX_PRICED) return [];
  const rows = [...(await sellableProducts(prisma, ids, storeId)).values()];
  if (rows.some(soldByMeasure)) return [];
  return rows.map((product) => ({
    name: product.name,
    prices: [...new Set((product.product_variants.length ? product.product_variants : [null]).map((variant) => money(calculateVariantFinalPrice(variant, product))))],
  }));
}
