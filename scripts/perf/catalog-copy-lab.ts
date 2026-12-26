// Lo que mide `measure-catalog-copy.mjs`, que lo empaqueta y le da una base recién creada.
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { Client } from 'pg';
import { RequestContextService } from '../../apps/backend/src/common/context/request-context.service';
import { CatalogCopyService } from '../../apps/backend/src/domains/ecommerce/catalog/catalog-copy.service';
import { CatalogService } from '../../apps/backend/src/domains/ecommerce/catalog/catalog.service';
import { StorefrontPriceService } from '../../apps/backend/src/domains/ecommerce/shared/services/storefront-price.service';
import { MenuAvailabilityCheckerService } from '../../apps/backend/src/domains/store/menus/menu-availability-checker.service';
import { PriceResolverService } from '../../apps/backend/src/domains/store/products/services/price-resolver.service';
import { PromotionEngineService } from '../../apps/backend/src/domains/store/promotions/promotion-engine/promotion-engine.service';
import { EcommercePrismaService } from '../../apps/backend/src/prisma/services/ecommerce-prisma.service';
import { GlobalPrismaService } from '../../apps/backend/src/prisma/services/global-prisma.service';
import { StorePrismaService } from '../../apps/backend/src/prisma/services/store-prisma.service';

const PRODUCTS = Number(process.env.PRODUCTS);
const RUNS = Number(process.env.RUNS);
const SECTIONS = 10;

let queries = 0;
const query = Client.prototype.query;
Client.prototype.query = function (this: Client, ...args: any[]) {
  queries += 1;
  return (query as any).apply(this, args);
} as any;

const median = (list: number[]) => [...list].sort((a, b) => a - b)[list.length >> 1];

async function main() {
  const global = new GlobalPrismaService();
  const db = global.withoutScope();
  const ecommerce = new EcommercePrismaService();
  const store = new StorePrismaService();
  const saved = new Map<string, string>();
  // Redis en memoria: en producción se suma ese viaje.
  const redis = {
    mget: async (keys: string[]) => keys.map((key) => saved.get(key) ?? null),
    pipeline: () => {
      const batch = { set: (key: string, value: string) => (saved.set(key, value), batch), exec: async () => [] };
      return batch;
    },
  };
  const s3 = { signUrl: async (key?: string) => key, signThumbnailUrl: async (key?: string) => key };
  const noCache = { get: async () => undefined, set: async () => undefined };
  const catalog = (copy?: CatalogCopyService) =>
    new CatalogService(
      ecommerce, store, s3 as any, new PriceResolverService(), new StorefrontPriceService(new PriceResolverService()),
      new PromotionEngineService(store), new MenuAvailabilityCheckerService(store), noCache as any,
      { isKillSwitchOn: () => true } as any, copy,
    );

  const organization = await db.organizations.create({ data: { name: 'Medición', slug: 'medicion', email: 'medicion@example.com' } });
  const organization_id = organization.id;
  const { id: store_id } = await db.stores.create({
    data: { name: 'Medición', slug: 'medicion', organization_id, industries: ['restaurant'] },
  });
  await db.store_settings.create({ data: { store_id, settings: { ecommerce: { catalog: { allow_reviews: true } } } } });
  const category = await db.categories.create({ data: { store_id, name: 'Platos', slug: 'platos' } });
  const tax = await db.tax_categories.create({ data: { store_id, name: 'IVA' } });
  await db.tax_rates.create({ data: { tax_category_id: tax.id, store_id, rate: 0.19, name: 'IVA 19' } });
  const location = await db.inventory_locations.create({ data: { organization_id, store_id, name: 'Bodega', code: 'B1' } });
  const menu = await db.menus.create({ data: { store_id, name: 'Carta' } });
  const sections: { id: number }[] = [];
  for (let i = 0; i < SECTIONS; i++) {
    sections.push(await db.menu_sections.create({ data: { store_id, menu_id: menu.id, name: `Sección ${i}`, sort_order: i } }));
  }
  let first = 0;
  for (let i = 0; i < PRODUCTS; i++) {
    const { id: product_id } = await db.products.create({
      data: {
        store_id, name: `Plato ${i}`, slug: `plato-${i}`, description: 'Descripción del plato. '.repeat(6), base_price: 10000 + i,
        state: 'active', available_for_ecommerce: true, is_sellable: true, track_inventory: true, stock_quantity: 50,
      },
    });
    first ||= product_id;
    await db.product_images.create({ data: { product_id, image_url: `foto-${i}.webp`, is_main: true } });
    await db.product_categories.create({ data: { product_id, category_id: category.id } });
    await db.product_tax_assignments.create({ data: { product_id, tax_category_id: tax.id } });
    await db.stock_levels.create({ data: { product_id, location_id: location.id, quantity_on_hand: 50, quantity_available: 50 } });
    await db.menu_section_items.create({ data: { menu_section_id: sections[i % SECTIONS].id, product_id } });
  }
  await db.$executeRawUnsafe('ANALYZE');

  const direct = catalog();
  const copied = catalog(new CatalogCopyService(global, redis as any, { get: () => undefined } as any));
  const screens: [string, (service: CatalogService) => Promise<unknown>][] = [
    [`Cartas, ${PRODUCTS} productos`, (service) => service.getPublicMenus()],
    ['Lista de 20 productos', (service) => service.getProducts({ page: 1, limit: 20 } as any)],
    ['Ficha de un producto', (service) => service.getProductBySlug('plato-0')],
  ];
  const visit = async (ask: () => Promise<unknown>) => {
    queries = 0;
    const start = performance.now();
    const body = await RequestContextService.run({ store_id, organization_id, is_super_admin: false, is_owner: false }, ask);
    return { ms: performance.now() - start, queries, body };
  };
  const many = async (ask: () => Promise<unknown>, before = async () => {}) => {
    const visits: Awaited<ReturnType<typeof visit>>[] = [];
    // Las 5 primeras calientan el proceso y no cuentan.
    for (let i = 0; i < RUNS + 5; i++) {
      await before();
      visits.push(await visit(ask));
    }
    const counted = visits.slice(5);
    return { ms: +median(counted.map((v) => v.ms)).toFixed(1), queries: median(counted.map((v) => v.queries)), body: visits.at(-1)!.body };
  };
  /** Lo que recibe el navegador, sin la hora de la respuesta. */
  const sent = (body: any) => JSON.stringify({ ...body, now: null });

  const rows: Record<string, Record<string, number>> = {};
  for (const [name, ask] of screens) {
    const without = await many(() => ask(direct));
    const withCopy = await many(() => ask(copied));
    if (sent(without.body) !== sent(withCopy.body)) throw new Error(`${name}: la respuesta cambia con la copia`);
    let price = 20000;
    const edited = await many(() => ask(copied), async () => {
      await db.products.update({ where: { id: first }, data: { base_price: (price += 1) } });
    });
    rows[name] = { consultas_sin: without.queries, consultas_con: withCopy.queries, ms_sin: without.ms, ms_con: withCopy.ms, ms_tras_editar: edited.ms };
  }
  if (saved.size === 0) throw new Error('No se usó la copia');
  writeFileSync(process.env.OUT!, JSON.stringify(rows));
  await Promise.all([global.$disconnect(), ecommerce.$disconnect(), store.$disconnect()]);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
