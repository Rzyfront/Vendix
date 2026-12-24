import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import * as request from 'supertest';
import { RequestContextInterceptor } from '@common/interceptors/request-context.interceptor';
import { PublicImagesService } from '@common/public-images/public-images.service';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { EcommercePrismaService } from '../../../prisma/services/ecommerce-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../testing/destructive-e2e.guard';
import { PriceResolverService } from '../../store/products/services/price-resolver.service';
import { StorefrontPriceService } from '../shared/services/storefront-price.service';
import { PromotionEngineService } from '../../store/promotions/promotion-engine/promotion-engine.service';
import { MenuAvailabilityCheckerService } from '../../store/menus/menu-availability-checker.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CatalogController } from './catalog.controller';
import { CatalogService } from './catalog.service';
import { CATALOG_COPY_TABLES, CatalogCopyService } from './catalog-copy.service';
import { ServicePlanPublicService } from './service-plan-public.service';

/**
 * Como dueño de tienda, quiero que al guardar un cambio mi tienda lo muestre en
 * la siguiente visita; como cliente, quiero ver existencias y precios de ahora.
 *
 * El aviso lo da la base al confirmarse el cambio: solo Postgres real lo prueba.
 */
describeDestructiveE2E('Copia del catálogo contra Postgres real', () => {
  jest.setTimeout(120_000);
  const run = Date.now();
  const global = new GlobalPrismaService();
  // Cliente sin ámbito y con todas las tablas: hace de panel, API o proceso.
  const db = global['baseClient'];
  const ecommerce = new EcommercePrismaService();
  const storePrisma = new StorePrismaService();
  const saved = new Map<string, string>();
  const redis = {
    mget: async (keys: string[]) => keys.map((key) => saved.get(key) ?? null),
    pipeline: () => {
      const batch = {
        set: (key: string, value: string) => (saved.set(key, value), batch),
        exec: async () => [],
      };
      return batch;
    },
  };
  const s3 = {
    signUrl: async (key?: string) => (key ? `https://fotos.test/${key}` : key),
    signThumbnailUrl: async (key?: string) => (key ? `https://fotos.test/thumb/${key}` : key),
  };
  const noCache = { get: async () => undefined, set: async () => undefined };
  const copies = new CatalogCopyService(global, redis as any, { get: () => undefined } as any);
  const catalogWith = (copy?: CatalogCopyService) =>
    new CatalogService(
      ecommerce,
      storePrisma,
      s3 as any,
      new PriceResolverService(),
      new StorefrontPriceService(new PriceResolverService()),
      new PromotionEngineService(storePrisma),
      new MenuAvailabilityCheckerService(storePrisma),
      noCache as any,
      { isKillSwitchOn: () => true } as any,
      copy,
    );
  const withCopy = catalogWith(copies);
  const direct = catalogWith();

  type Shop = Awaited<ReturnType<typeof seedShop>>;
  let organization_id: number;
  let user_id: number;
  let shop: Shop;
  let other: Shop;

  const as = <T>(store: Shop, ask: () => Promise<T>): Promise<T> =>
    RequestContextService.run(
      { store_id: store.id, organization_id, is_super_admin: false, is_owner: false },
      ask,
    );
  /** Lo que recibe el navegador. */
  const sent = (value: unknown) => JSON.parse(JSON.stringify(value));
  const list = (store: Shop, service = withCopy) =>
    as(store, () => service.getProducts({ page: 1, limit: 20, include_variants: true } as any)).then(sent);
  const detail = (store: Shop, service = withCopy) =>
    as(store, () => service.getProductBySlug(store.slug)).then(sent);
  const menus = (store: Shop, service = withCopy) =>
    as(store, () => service.getPublicMenus()).then(sent);
  const version = (store: Shop) => as(store, () => copies.version(store.id));

  async function seedShop(tag: string) {
    const store = await db.stores.create({
      data: { name: `Tienda ${tag}`, slug: `copia-${tag}-${run}`, organization_id, industries: ['restaurant'] },
    });
    const store_id = store.id;
    const settings = await db.store_settings.create({
      data: { store_id, settings: { ecommerce: { catalog: { allow_reviews: true, enable_sale_unit_selector: true } } } },
    });
    const brand = await db.brands.create({ data: { store_id, name: 'Marca', slug: `marca-${tag}-${run}` } });
    const category = await db.categories.create({ data: { store_id, name: 'Categoría', slug: `cat-${tag}-${run}` } });
    const tax = await db.tax_categories.create({ data: { store_id, name: `IVA ${tag} ${run}` } });
    const rate = await db.tax_rates.create({
      data: { tax_category_id: tax.id, store_id, rate: 0.19, name: 'IVA 19' },
    });
    const tier = await db.price_tiers.create({ data: { store_id, name: 'Caja' } });
    const slug = `hamburguesa-${tag}-${run}`;
    const product = await db.products.create({
      data: {
        store_id, name: 'Hamburguesa', slug, base_price: 10000, brand_id: brand.id,
        state: 'active', available_for_ecommerce: true, is_sellable: true, track_inventory: true, stock_quantity: 7,
      },
    });
    const product_id = product.id;
    const image = await db.product_images.create({
      data: { product_id, image_url: `foto-${tag}.webp`, is_main: true },
    });
    const variant = await db.product_variants.create({
      data: { product_id, sku: `V-${tag}-${run}`, name: 'Doble', price_override: 15000, stock_quantity: 7 },
    });
    const productCategory = { product_id, category_id: category.id };
    await db.product_categories.create({ data: productCategory });
    const taxAssignment = { product_id, tax_category_id: tax.id };
    await db.product_tax_assignments.create({ data: taxAssignment });
    const tierAssignment = { product_id, price_tier_id: tier.id };
    await db.product_price_tier_assignments.create({ data: tierAssignment });
    const override = await db.product_price_tier_overrides.create({
      data: { product_id, price_tier_id: tier.id, override_price: 9000 },
    });
    const location = await db.inventory_locations.create({
      data: { organization_id, store_id, name: 'Bodega', code: `B-${tag}-${run}` },
    });
    const stock = await db.stock_levels.create({
      data: { product_id, product_variant_id: variant.id, location_id: location.id, quantity_on_hand: 7, quantity_available: 7 },
    });
    const menu = await db.menus.create({ data: { store_id, name: 'Carta' } });
    const section = await db.menu_sections.create({ data: { store_id, menu_id: menu.id, name: 'Platos' } });
    const item = await db.menu_section_items.create({ data: { menu_section_id: section.id, product_id } });
    const hours = await db.menu_availability_windows.create({
      data: { store_id, menu_id: menu.id, day_of_week: 1, start_time: '00:00', end_time: '23:59' },
    });
    const promotion = await db.promotions.create({
      data: {
        store_id, name: 'Promo', type: 'percentage', value: 10, scope: 'product', state: 'active',
        is_auto_apply: true, start_date: new Date(run - 86_400_000),
      },
    });
    const promoProduct = await db.promotion_products.create({ data: { promotion_id: promotion.id, product_id } });
    const promoCategory = await db.promotion_categories.create({
      data: { promotion_id: promotion.id, category_id: category.id },
    });
    const promoTier = await db.promotion_quantity_tiers.create({
      data: { promotion_id: promotion.id, min_quantity: 3, type: 'percentage', value: 20 },
    });
    // La noche de hotel es otro producto: el catálogo la oculta.
    const night = await db.products.create({
      data: { store_id, name: 'Noche', slug: `noche-${tag}-${run}`, base_price: 1 },
    });
    const room = await db.lodging_unit_types.create({
      data: { store_id, product_id: night.id, name: 'Suite', max_adults: 2, max_occupancy: 2 },
    });
    return {
      id: store_id, slug, product_id, category, settings, brand, tax, rate, tier, image, variant, productCategory,
      taxAssignment, tierAssignment, override, stock, menu, section, item, hours, promotion, promoProduct,
      promoCategory, promoTier, room,
    };
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    // CI arma el esquema sin migraciones: aquí se instala el aviso de verdad, y
    // dos veces, para probar que repetirla no rompe nada.
    const sql = readFileSync(
      join(__dirname, '../../../../prisma/migrations/20270429090000_catalog_copy_versions/migration.sql'),
      'utf8',
    );
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      for (let i = 0; i < 2; i++) await client.query(`BEGIN;\n${sql}\nCOMMIT;`);
    } finally {
      await client.end();
    }
    const organization = await db.organizations.create({
      data: { name: `Copia ${run}`, slug: `copia-${run}`, email: `copia-${run}@example.com` },
    });
    organization_id = organization.id;
    const user = await db.users.create({
      data: {
        organization_id, username: `copia-${run}`, email: `cliente-${run}@example.com`,
        first_name: 'Cliente', last_name: 'Uno', password: 'x',
      },
    });
    user_id = user.id;
    shop = await seedShop('uno');
    other = await seedShop('dos');
  });

  afterAll(async () => {
    await Promise.all([global.$disconnect(), ecommerce.$disconnect(), storePrisma.$disconnect()]);
  });

  it('la lista, la ficha y las cartas son idénticas con y sin copia', async () => {
    for (const ask of [list, detail, menus]) {
      const expected = await ask(shop, direct);
      saved.clear();
      expect(await ask(shop)).toEqual(expected); // la arma
      expect(saved.size).toBeGreaterThan(0);
      expect(await ask(shop)).toEqual(expected); // la usa
    }
    expect((await list(shop)).data).toHaveLength(1);
  });

  describe('por la ruta pública, con el guard y el contexto de la API', () => {
    let app: INestApplication;
    const routes = () => [
      '/ecommerce/catalog?page=1&limit=20&include_variants=true',
      `/ecommerce/catalog/${shop.slug}`,
      '/ecommerce/catalog/menus',
    ];
    const visit = async (route: string, authorization?: string) => {
      const ask = request(app.getHttpServer()).get(route);
      const { body } = await (authorization ? ask.set('Authorization', authorization) : ask).expect(200);
      if (body.data?.now) delete body.data.now; // la hora de cada respuesta
      return body;
    };

    beforeAll(async () => {
      const module = await Test.createTestingModule({
        controllers: [CatalogController],
        providers: [
          { provide: CatalogService, useValue: withCopy },
          { provide: ServicePlanPublicService, useValue: {} },
          { provide: PublicImagesService, useValue: { config: {} } },
          { provide: APP_GUARD, useClass: JwtAuthGuard },
          { provide: APP_INTERCEPTOR, useClass: RequestContextInterceptor },
        ],
      }).compile();
      app = module.createNestApplication();
      // En la API lo resuelve el dominio de la tienda.
      app.use((req: any, _res: unknown, next: () => void) => {
        req.domain_context = { store_id: shop.id, organization_id };
        next();
      });
      app.useGlobalPipes(
        new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }),
      );
      await app.init();
    });
    afterAll(() => app?.close());

    it('sin sesión usa la copia; con sesión recibe lo mismo, pero de la base', async () => {
      const read = jest.spyOn(redis, 'mget');
      const write = jest.spyOn(redis, 'pipeline');
      try {
        for (const route of routes()) {
          saved.clear();
          const visitor = await visit(route);
          expect(saved.size).toBeGreaterThan(0);

          saved.clear();
          read.mockClear();
          write.mockClear();
          expect(await visit(route, 'Bearer sesion-de-un-cliente')).toEqual(visitor);
          expect(read).not.toHaveBeenCalled();
          expect(write).not.toHaveBeenCalled();
          expect(saved.size).toBe(0);
        }
      } finally {
        read.mockRestore();
        write.mockRestore();
      }
    });
  });

  it('la copia no guarda existencias', async () => {
    saved.clear();
    await list(shop);
    await detail(shop);
    await menus(shop);
    const text = [...saved.values()].join('');
    expect(text).toContain('Hamburguesa');
    expect(text).not.toMatch(/stock_levels|quantity_available/);
  });

  it('cada tabla que alimenta la copia avisa a su tienda y no a la otra', async () => {
    const id = (row: { id: number }) => ({ where: { id: row.id } });
    const edits: Record<(typeof CATALOG_COPY_TABLES)[number], () => Promise<unknown>> = {
      products: () => db.products.update({ where: { id: shop.product_id }, data: { base_price: 10100 } }),
      product_images: () => db.product_images.update({ ...id(shop.image), data: { image_url: 'nueva.webp' } }),
      product_variants: () => db.product_variants.update({ ...id(shop.variant), data: { price_override: 15100 } }),
      product_categories: () => db.product_categories.deleteMany({ where: shop.productCategory }),
      product_tax_assignments: () =>
        db.product_tax_assignments.updateMany({ where: shop.taxAssignment, data: { is_inclusive: true } }),
      product_price_tier_assignments: () => db.product_price_tier_assignments.deleteMany({ where: shop.tierAssignment }),
      product_price_tier_overrides: () =>
        db.product_price_tier_overrides.update({ ...id(shop.override), data: { override_price: 9100 } }),
      price_tiers: () => db.price_tiers.update({ ...id(shop.tier), data: { name: 'Caja x12' } }),
      categories: () => db.categories.update({ ...id(shop.category), data: { name: 'Otra' } }),
      brands: () => db.brands.update({ ...id(shop.brand), data: { name: 'Otra marca' } }),
      tax_categories: () => db.tax_categories.update({ ...id(shop.tax), data: { name: `INC ${run}` } }),
      tax_rates: () => db.tax_rates.update({ ...id(shop.rate), data: { rate: 0.08 } }),
      store_settings: () =>
        db.store_settings.update({ ...id(shop.settings), data: { settings: { ecommerce: { catalog: {} } } } }),
      menus: () => db.menus.update({ ...id(shop.menu), data: { name: 'Carta nueva' } }),
      menu_sections: () => db.menu_sections.update({ ...id(shop.section), data: { name: 'Fuertes' } }),
      menu_section_items: () => db.menu_section_items.deleteMany(id(shop.item)),
      menu_availability_windows: () =>
        db.menu_availability_windows.update({ ...id(shop.hours), data: { end_time: '20:00' } }),
      lodging_unit_types: () => db.lodging_unit_types.update({ ...id(shop.room), data: { name: 'Doble' } }),
      promotion_quantity_tiers: () => db.promotion_quantity_tiers.update({ ...id(shop.promoTier), data: { value: 25 } }),
      promotion_products: () => db.promotion_products.deleteMany(id(shop.promoProduct)),
      promotion_categories: () => db.promotion_categories.deleteMany(id(shop.promoCategory)),
      promotions: () => db.promotions.update({ ...id(shop.promotion), data: { value: 15 } }),
    };
    // La categoría se edita antes de soltarla del producto.
    const order = [...CATALOG_COPY_TABLES].sort(
      (a, b) => Number(a === 'product_categories') - Number(b === 'product_categories'),
    );
    const neighbour = await version(other);
    const silent: string[] = [];
    const leaked: string[] = [];
    for (const table of order) {
      const before = await version(shop);
      await edits[table]();
      if ((await version(shop)) === before) silent.push(table);
      if ((await version(other)) !== neighbour) leaked.push(table);
    }
    expect(silent).toEqual([]);
    expect(leaked).toEqual([]);
  });

  it('un cambio se ve en la siguiente visita, venga del panel o de SQL directo', async () => {
    await list(shop);
    await db.products.update({ where: { id: shop.product_id }, data: { name: 'Hamburguesa XL' } });
    expect((await list(shop)).data[0].name).toBe('Hamburguesa XL');
    expect((await detail(shop)).name).toBe('Hamburguesa XL');
    await db.$executeRawUnsafe(`UPDATE products SET base_price = 22000 WHERE id = ${shop.product_id}`);
    expect(await list(shop)).toEqual(await list(shop, direct));
    expect(Number((await list(shop)).data[0].base_price)).toBe(22000);
  });

  it('las existencias se ven al momento sin rehacer la copia', async () => {
    await list(shop);
    const before = await version(shop);
    await detail(shop);
    await menus(shop);
    const copiesBefore = saved.size;
    const sell = async (left: number) => {
      await db.stock_levels.update({ where: { id: shop.stock.id }, data: { quantity_available: left } });
      await db.product_variants.update({ where: { id: shop.variant.id }, data: { stock_quantity: left } });
      await db.products.update({ where: { id: shop.product_id }, data: { stock_quantity: left } });
    };
    const same = async () => {
      expect(await list(shop)).toEqual(await list(shop, direct));
      expect(await detail(shop)).toEqual(await detail(shop, direct));
      expect(await menus(shop)).toEqual(await menus(shop, direct));
    };
    await sell(3);
    expect((await list(shop)).data[0].variants[0].stock_quantity).toBe(3);
    await same();
    await sell(0); // agotado: sale del listado
    expect((await list(shop)).data).toEqual([]);
    await same();
    await sell(7);
    expect((await list(shop)).data).toHaveLength(1);
    expect(await version(shop)).toBe(before);
    expect(saved.size).toBe(copiesBefore);
  });

  it('una reseña aprobada aparece al momento', async () => {
    await db.store_settings.update({
      where: { id: shop.settings.id },
      data: { settings: { ecommerce: { catalog: { allow_reviews: true } } } },
    });
    await detail(shop);
    await db.reviews.create({
      data: { store_id: shop.id, product_id: shop.product_id, user_id, rating: 5, comment: 'Muy rica', state: 'approved' },
    });
    const seen = await detail(shop);
    expect(JSON.stringify(seen)).toContain('Muy rica');
    expect(seen).toEqual(await detail(shop, direct));
  });

  it('un producto desactivado o borrado desaparece al momento', async () => {
    await list(other);
    await detail(other);
    await db.products.update({ where: { id: other.product_id }, data: { state: 'inactive' } });
    expect((await list(other)).data).toEqual([]);
    await expect(detail(other)).rejects.toThrow();
    await db.products.update({ where: { id: other.product_id }, data: { state: 'active' } });
    expect((await list(other)).data).toHaveLength(1);
  });

  it('una tienda no puede abrir la ficha de otra', async () => {
    await detail(shop);
    await expect(as(other, () => withCopy.getProductBySlug(shop.slug))).rejects.toThrow();
    await expect(as(other, () => withCopy.getProductBySlug(String(shop.product_id)))).rejects.toThrow();
  });

  it('un cambio deshecho no avisa', async () => {
    const before = await version(shop);
    await expect(
      db.$transaction(async (tx) => {
        await tx.products.update({ where: { id: shop.product_id }, data: { name: 'No se guarda' } });
        throw new Error('deshacer');
      }),
    ).rejects.toThrow('deshacer');
    expect(await version(shop)).toBe(before);
  });

  it('una edición larga que se confirma después de otra más nueva también se ve', async () => {
    const slow = new Client({ connectionString: process.env.DATABASE_URL });
    await slow.connect();
    try {
      await slow.query('BEGIN');
      await slow.query('UPDATE products SET name = $1 WHERE id = $2', ['Nombre lento', shop.product_id]);
      await db.brands.update({ where: { id: shop.brand.id }, data: { name: 'Marca rápida' } });
      expect((await list(shop)).data[0].name).not.toBe('Nombre lento');
      await slow.query('COMMIT');
      expect((await list(shop)).data[0].name).toBe('Nombre lento');
    } finally {
      await slow.end();
    }
  });

  it('dos ediciones a la vez en la misma tienda no se esperan', async () => {
    const first = new Client({ connectionString: process.env.DATABASE_URL });
    await first.connect();
    try {
      await first.query('BEGIN');
      await first.query('UPDATE products SET name = name || $1 WHERE id = $2', ['!', shop.product_id]);
      await db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '500ms'`);
        await tx.brands.update({ where: { id: shop.brand.id }, data: { name: 'Sin espera' } });
      });
    } finally {
      await first.query('ROLLBACK');
      await first.end();
    }
  });

  it('todo lo que se lee al armar una copia tiene aviso', async () => {
    // Se leen en vivo en cada respuesta, o son iguales para todas las tiendas.
    const live = ['stock_levels', 'units_of_measure', 'catalog_changes'];
    const read = new Set<string>();
    let building = 0;
    const many = copies.many.bind(copies);
    const spyMany = jest.spyOn(copies, 'many').mockImplementation((store, v, kind, ids, load) =>
      many(store, v, kind, ids, async (missing: number[]) => {
        building++;
        try {
          return await load(missing);
        } finally {
          building--;
        }
      }) as any,
    );
    const original = Client.prototype.query;
    const spyQuery = jest.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: any[]) {
      const text: string = typeof args[0] === 'string' ? args[0] : (args[0]?.text ?? '');
      if (building > 0) {
        for (const match of text.matchAll(/(?:FROM|JOIN)\s+(?:"?public"?\.)?"?([a-z_]+)"?/g)) read.add(match[1]);
      }
      return (original as any).apply(this, args);
    } as any);
    try {
      saved.clear();
      await list(shop);
      await detail(shop);
      await menus(shop);
    } finally {
      spyQuery.mockRestore();
      spyMany.mockRestore();
    }
    expect(read.has('products')).toBe(true);
    const allowed = new Set<string>([...CATALOG_COPY_TABLES, ...live]);
    expect([...read].filter((table) => !allowed.has(table))).toEqual([]);
  });

  it('la limpieza diaria quita solo los avisos viejos', async () => {
    await db.$executeRawUnsafe(
      `INSERT INTO catalog_changes (store_id, txid, created_at) VALUES (${shop.id}, 1, now() - interval '2 days')`,
    );
    const recent = await db.catalog_changes.count({ where: { store_id: other.id } });
    await copies.removeOldChanges();
    expect(await db.catalog_changes.count({ where: { store_id: shop.id, txid: 1 } })).toBe(0);
    expect(await db.catalog_changes.count({ where: { store_id: other.id } })).toBe(recent);
  });
});
