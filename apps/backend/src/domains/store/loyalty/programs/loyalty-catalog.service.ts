import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { S3Service } from '@common/services/s3.service';
import { escapeLike, normalizeSearchText } from '@common/utils/search-text.util';
import { resolveTimezoneCascade } from '@common/utils/store-timezone.util';
import { resolveUserStorePermissions } from '@common/utils/user-store-permissions.util';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { COMPLETED_SALE_STATES } from '../../analytics/analytics-metrics.contract';
import { calculateVariantFinalPrice } from '../../taxes/utils/final-price.util';
import { LOYALTY_MANAGE_PERMISSION } from '../loyalty.constants';
import type { LoyaltyActor } from '../settings/loyalty-actor';
import { estimateReward, type LoyaltyProgramRules, type RewardEstimate, rewardProductName } from './program-rules';

type Tx = Prisma.TransactionClient;

const DAY = 86_400_000;
const SALES_WINDOW_DAYS = 90;
const OPTIONS_SHOWN = 30;
const PRICED = {
  product_variants: { orderBy: { id: 'asc' } },
  product_tax_assignments: { include: { tax_categories: { include: { tax_rates: true } } } },
} satisfies Prisma.productsInclude;
type PricedProduct = Prisma.productsGetPayload<{ include: typeof PRICED }>;

/** Lo que se puede vender: suma sellos aunque se venda por peso. */
const sellable = (store_id: number) =>
  ({ store_id, state: 'active', is_sellable: true }) satisfies Prisma.productsWhereInput;
/** Por peso no: un premio es una unidad. */
const rewardable = (store_id: number) =>
  ({ ...sellable(store_id), pricing_type: 'unit' }) satisfies Prisma.productsWhereInput;

/** Para qué se escoge el producto: ganarlo o que sume sellos. */
export const LOYALTY_PRODUCT_USES = ['reward', 'earn'] as const;
export type LoyaltyProductUse = (typeof LOYALTY_PRODUCT_USES)[number];

export interface LoyaltyProductOption {
  id: number;
  name: string;
  /** Con impuestos. */
  price: number;
  /** Tiene costo registrado. */
  has_cost: boolean;
  variants: Array<{ id: number; name: string; price: number }>;
}

export interface LoyaltyStoreInfo {
  id: number;
  name: string;
  timezone: string;
  logo_url: string | null;
  brand_color: string | null;
}

const priceOf = (product: PricedProduct, variant: PricedProduct['product_variants'][number] | null) =>
  calculateVariantFinalPrice(
    variant as Parameters<typeof calculateVariantFinalPrice>[0],
    product as unknown as Parameters<typeof calculateVariantFinalPrice>[1],
  );

const average = (values: number[]): number | null =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

/** La moneda con que la tienda muestra sus precios. */
export async function storeCurrency(db: Pick<Tx, 'store_settings'>, store_id: number): Promise<string> {
  const row = await db.store_settings.findUnique({ where: { store_id }, select: { settings: true } });
  const settings = row?.settings as { general?: { currency?: string } } | null | undefined;
  return settings?.general?.currency || 'COP';
}

/** Cada palabra en el nombre, con tilde o sin ella: «cafe» encuentra «Café». `null`: sin búsqueda. */
function nameMatches(search: string): Prisma.Sql | null {
  const text = search.trim();
  if (!text) return null;
  const words = (normalizeSearchText(text) || text).split(' ').slice(0, 8);
  return Prisma.join(
    words.map((word) => {
      const pattern = `%${escapeLike(word)}%`;
      return Prisma.sql`public.immutable_unaccent(lower(name)) LIKE public.immutable_unaccent(lower(${pattern}))`;
    }),
    ' AND ',
  );
}

/** Lo que la tarjeta necesita saber de la tienda, sus productos y sus ventas. */
@Injectable()
export class LoyaltyCatalogService {
  private readonly logger = new Logger(LoyaltyCatalogService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly s3: S3Service,
  ) {}

  private get db(): Tx {
    return this.prisma.withoutScope() as unknown as Tx;
  }

  /** El logo sale de la misma parte que el del panel; sin firmar no abre. */
  async store(store_id: number): Promise<LoyaltyStoreInfo> {
    const store = await this.db.stores.findUniqueOrThrow({
      where: { id: store_id },
      select: { id: true, name: true, timezone: true, logo_url: true, store_settings: { select: { settings: true } } },
    });
    const settings = store.store_settings?.settings as {
      general?: { timezone?: string };
      branding?: { primary_color?: string; logo_url?: string | null };
    } | null;
    const logo = settings?.branding?.logo_url || store.logo_url;
    let logo_url: string | null = null;
    try {
      logo_url = (await this.s3.signUrl(logo)) ?? null;
    } catch (error) {
      this.logger.warn(`No se pudo firmar el logo de la tienda ${store_id}: ${String(error)}`);
    }
    return {
      id: store.id,
      name: store.name,
      timezone: resolveTimezoneCascade(store.timezone, settings?.general?.timezone),
      logo_url,
      brand_color: settings?.branding?.primary_color ?? null,
    };
  }

  /** Quien toca otra sede debe poder configurar la fidelidad también allá. */
  async canManage(actor: LoyaltyActor, store_id: number): Promise<boolean> {
    if (actor.store_id === store_id || actor.is_super_admin) return true;
    const granted = await resolveUserStorePermissions(this.prisma as never, actor.user_id, store_id);
    return granted.includes(LOYALTY_MANAGE_PERMISSION);
  }

  /** Una sede desactivada solo se acepta para quitarla. */
  async assertManages(actor: LoyaltyActor, store_id: number, allow_inactive = false): Promise<void> {
    const store = await this.db.stores.findFirst({
      where: {
        id: store_id,
        organization_id: actor.organization_id,
        ...(allow_inactive ? {} : { is_active: true }),
      },
      select: { id: true },
    });
    if (!store || !(await this.canManage(actor, store_id))) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_SHARE_FORBIDDEN);
    }
  }

  /** Con `product_id`, solo ese: buscarlo por nombre puede dejarlo fuera de los 30. */
  async products(
    store_id: number,
    search = '',
    product_id?: number,
    use: LoyaltyProductUse = 'reward',
  ): Promise<LoyaltyProductOption[]> {
    const named = nameMatches(search);
    const found =
      named &&
      (await this.db.$queryRaw<Array<{ id: number }>>(Prisma.sql`
        SELECT id FROM products
         WHERE store_id = ${store_id} AND state = 'active' AND is_sellable
           ${use === 'earn' ? Prisma.empty : Prisma.sql`AND pricing_type = 'unit'`}
           ${product_id ? Prisma.sql`AND id = ${product_id}` : Prisma.empty}
           AND ${named}
         ORDER BY name, id LIMIT ${OPTIONS_SHOWN}`));
    const rows = await this.db.products.findMany({
      where: {
        ...(use === 'earn' ? sellable(store_id) : rewardable(store_id)),
        ...(product_id ? { id: product_id } : {}),
        ...(found ? { AND: { id: { in: found.map(({ id }) => id) } } } : {}),
      },
      include: PRICED,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: OPTIONS_SHOWN,
    });
    return rows.map((product) => ({
      id: product.id,
      name: product.name,
      price: priceOf(product, null),
      has_cost: Number(product.cost_price ?? 0) > 0,
      variants: product.product_variants.map((variant) => ({
        id: variant.id,
        name: variant.name ?? variant.sku,
        price: priceOf(product, variant),
      })),
    }));
  }

  categories(store_id: number, search = ''): Promise<Array<{ id: number; name: string }>> {
    const named = nameMatches(search);
    return this.db.$queryRaw<Array<{ id: number; name: string }>>(Prisma.sql`
      SELECT id, name FROM categories
       WHERE store_id = ${store_id} AND state = 'active' ${named ? Prisma.sql`AND ${named}` : Prisma.empty}
       ORDER BY name, id LIMIT ${OPTIONS_SHOWN}`);
  }

  currency(store_id: number): Promise<string> {
    return storeCurrency(this.db, store_id);
  }

  /** Los nombres de lo escogido en unas reglas, después de comprobar que sirve. */
  async itemNames(store_id: number, rules: LoyaltyProgramRules) {
    await this.assertItems(this.db, store_id, rules);
    const named = { select: { id: true, name: true }, orderBy: { id: 'asc' } } as const;
    const [reward, variant, products, categories] = await Promise.all([
      rules.reward_product_id
        ? this.db.products.findUnique({ where: { id: rules.reward_product_id }, select: { name: true } })
        : null,
      rules.reward_variant_id
        ? this.db.product_variants.findUnique({
            where: { id: rules.reward_variant_id },
            select: { name: true, sku: true },
          })
        : null,
      this.db.products.findMany({ where: { id: { in: rules.earn_product_ids } }, ...named }),
      this.db.categories.findMany({ where: { id: { in: rules.earn_category_ids } }, ...named }),
    ]);
    return {
      reward: rewardProductName(reward, variant),
      earn_products: products.map(({ name }) => name),
      earn_categories: categories.map(({ name }) => name),
    };
  }

  /** Los productos y categorías son de la sede y se pueden vender. */
  async assertItems(
    tx: Tx,
    store_id: number,
    items: {
      reward_product_id: number | null;
      reward_variant_id: number | null;
      earn_product_ids: number[];
      earn_category_ids: number[];
    },
  ): Promise<void> {
    const invalid = (message: string) => new VendixHttpException(ErrorCodes.LOYALTY_RULES_INVALID, message);
    if (items.reward_product_id) {
      const reward = await tx.products.findFirst({
        where: { id: items.reward_product_id, ...rewardable(store_id) },
        select: { product_variants: { select: { id: true } } },
      });
      if (!reward) throw invalid('El producto del premio no está disponible para la venta o se vende por peso.');
      if (items.reward_variant_id && !reward.product_variants.some(({ id }) => id === items.reward_variant_id)) {
        throw invalid('Esa presentación no es del producto que escogiste como premio.');
      }
    }
    const products = [...new Set(items.earn_product_ids)];
    if (products.length) {
      const found = await tx.products.count({ where: { id: { in: products }, store_id } });
      if (found !== products.length) throw invalid('Uno de los productos que suman sello no es de esa tienda.');
    }
    const categories = [...new Set(items.earn_category_ids)];
    if (categories.length) {
      const found = await tx.categories.count({ where: { id: { in: categories }, store_id } });
      if (found !== categories.length) throw invalid('Una de las categorías que suman sello no es de esa tienda.');
    }
  }

  /** Cuánto cuesta cada premio con estas reglas, según las ventas de los últimos 90 días. */
  async estimate(store_id: number, rules: LoyaltyProgramRules, now = new Date()): Promise<RewardEstimate | null> {
    const [average_sale, average_item, reward] = await Promise.all([
      this.averageSale(store_id, rules.min_purchase, now),
      rules.earn_mode === 'product' ? this.averageItem(store_id, rules) : null,
      rules.reward_product_id ? this.rewardCost(store_id, rules.reward_product_id, rules.reward_variant_id) : null,
    ]);
    return estimateReward(rules, { average_sale, average_item, reward });
  }

  /** Productos con impuestos, sin envío ni propina: lo mismo que cuenta para el sello. */
  async averageSale(store_id: number, min_purchase: number, now: Date): Promise<number | null> {
    const [row] = await this.db.$queryRaw<Array<{ average: number | null }>>(Prisma.sql`
      SELECT AVG(base)::float8 AS average
        FROM (SELECT grand_total - COALESCE(shipping_cost, 0) - COALESCE(tip_amount, 0) AS base
                FROM orders
               WHERE store_id = ${store_id}
                 AND state::text IN (${Prisma.join([...COMPLETED_SALE_STATES])})
                 AND created_at >= ${new Date(now.getTime() - SALES_WINDOW_DAYS * DAY)}) sales
       WHERE base > 0 AND base >= ${min_purchase}`);
    return row?.average ?? null;
  }

  private async averageItem(store_id: number, rules: LoyaltyProgramRules): Promise<number | null> {
    const rows = await this.db.products.findMany({
      where: {
        store_id,
        state: 'active',
        OR: [
          { id: { in: rules.earn_product_ids } },
          { product_categories: { some: { category_id: { in: rules.earn_category_ids } } } },
        ],
      },
      include: PRICED,
      take: 200,
    });
    return average(rows.map((product) => priceOf(product, null)).filter((price) => price > 0));
  }

  /** Con «cualquier presentación» se toma la más cara: el costo no debe quedarse corto. */
  private async rewardCost(store_id: number, product_id: number, variant_id: number | null) {
    const product = await this.db.products.findFirst({ where: { id: product_id, store_id }, include: PRICED });
    if (!product) return null;
    const variants = product.product_variants.filter(({ id }) => variant_id == null || id === variant_id);
    const costs = variants.length
      ? variants.map((variant) => Number(variant.cost_price) || Number(product.cost_price ?? 0))
      : [Number(product.cost_price ?? 0)];
    const prices = variants.length
      ? variants.map((variant) => priceOf(product, variant))
      : [priceOf(product, null)];
    const cost = Math.max(...costs);
    return { cost: cost > 0 ? cost : null, price: Math.max(...prices) };
  }
}
