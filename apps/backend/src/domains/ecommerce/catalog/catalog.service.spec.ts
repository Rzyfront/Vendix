import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Test, TestingModule } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { EcommercePrismaService } from '../../../prisma/services/ecommerce-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { S3Service } from '@common/services/s3.service';
import { PriceResolverService } from '../../store/products/services/price-resolver.service';
import { StorefrontPriceService } from '../shared/services/storefront-price.service';
import { PromotionEngineService } from '../../store/promotions/promotion-engine/promotion-engine.service';
import { MenuAvailabilityCheckerService } from '../../store/menus/menu-availability-checker.service';
import { PosSearchPathService } from '../../store/settings/pos-smart-search/pos-search-path.service';
import { RequestContextService } from '@common/context/request-context.service';
import { resolvePreviewProductCards } from '../../store/apps/shared/app-page-products.helper';
import {
  CatalogQueryDto,
  MAX_CATALOG_QUERY_IDS,
} from './dto/catalog-query.dto';
import { CatalogService } from './catalog.service';

describe('CatalogService reviews', () => {
  let service: CatalogService;
  let prisma: {
    store_settings: { findFirst: jest.Mock };
    products: { findFirst: jest.Mock; findMany: jest.Mock; count: jest.Mock };
    reviews: { aggregate: jest.Mock; count: jest.Mock };
    promotions: { findMany: jest.Mock };
    product_categories: { findMany: jest.Mock };
  };
  let promotionEngine: { findActiveAutoPromotionsForProducts: jest.Mock };

  const enabledSettings = {
    settings: { ecommerce: { catalog: { allow_reviews: true } } },
  };

  const disabledSettings = {
    settings: { ecommerce: { catalog: { allow_reviews: false } } },
  };

  const baseProduct = {
    id: 100,
    name: 'Producto',
    slug: 'producto',
    description: 'Detalle',
    base_price: 100,
    sale_price: null,
    is_on_sale: false,
    sku: 'SKU-100',
    stock_quantity: 10,
    track_inventory: true,
    product_images: [{ id: 1, image_url: 'image-key', is_main: true }],
    brands: { id: 1, name: 'Marca' },
    product_categories: [],
    product_variants: [],
    product_tax_assignments: [],
    product_type: 'physical',
    requires_booking: false,
    service_duration_minutes: null,
    service_modality: null,
    booking_mode: null,
  };

  beforeEach(async () => {
    prisma = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(enabledSettings) },
      products: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      reviews: {
        aggregate: jest.fn(),
        count: jest.fn(),
      },
      promotions: { findMany: jest.fn().mockResolvedValue([]) },
      product_categories: { findMany: jest.fn().mockResolvedValue([]) },
    };
    promotionEngine = {
      findActiveAutoPromotionsForProducts: jest
        .fn()
        .mockResolvedValue(new Map()),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CatalogService,
        { provide: EcommercePrismaService, useValue: prisma },
        { provide: StorePrismaService, useValue: prisma },
        {
          provide: S3Service,
          useValue: { signUrl: jest.fn(async (key) => key), signThumbnailUrl: jest.fn(async () => null) },
        },
        {
          provide: PriceResolverService,
          useValue: {
            resolvePrice: jest.fn(() => ({
              unitBasePrice: 100,
              unitPriceWithTax: 100,
            })),
          },
        },
        StorefrontPriceService,
        { provide: PromotionEngineService, useValue: promotionEngine },
        {
          provide: MenuAvailabilityCheckerService,
          useValue: {
            getAvailabilityMap: jest.fn().mockResolvedValue(new Map()),
          },
        },
        { provide: CACHE_MANAGER, useValue: { get: jest.fn(), set: jest.fn() } },
        { provide: PosSearchPathService, useValue: { isKillSwitchOn: jest.fn().mockReturnValue(false) } },
      ],
    }).compile();

    service = module.get(CatalogService);
  });

  it('returns zero review metrics and no public reviews when reviews are disabled', async () => {
    prisma.store_settings.findFirst.mockResolvedValueOnce(disabledSettings);
    prisma.products.findFirst.mockResolvedValue({
      ...baseProduct,
      reviews: undefined,
    });

    const result = await service.getProductBySlug('producto');

    expect(result.avg_rating).toBe(0);
    expect(result.review_count).toBe(0);
    expect(result.reviews).toEqual([]);
    expect(prisma.reviews.aggregate).not.toHaveBeenCalled();
    expect(prisma.products.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.not.objectContaining({ reviews: expect.anything() }),
      }),
    );
  });

  it('Hotelería R5: el detalle nunca sirve una noche "Noche – {tipo}"', async () => {
    prisma.store_settings.findFirst.mockResolvedValueOnce(disabledSettings);
    prisma.products.findFirst.mockResolvedValue({ ...baseProduct, reviews: undefined });

    await service.getProductBySlug('producto');

    expect(prisma.products.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ lodging_unit_type: { is: null } }),
      }),
    );
  });

  it('S2: el detalle de un alquiler expone la unidad de duración y el modo de precio, con la unidad por variante', async () => {
    prisma.store_settings.findFirst.mockResolvedValueOnce(disabledSettings);
    prisma.products.findFirst.mockResolvedValue({
      ...baseProduct,
      reviews: undefined,
      product_type: 'service',
      requires_booking: true,
      service_duration_minutes: 240,
      service_duration_unit: 'hour',
      rental_pricing_mode: 'station_rate',
      product_variants: [
        {
          id: 7, sku: 'ALQ-1D', name: '1 día', price_override: null, stock_quantity: 0,
          is_on_sale: false, sale_price: null, track_inventory_override: false, stock_levels: [],
          service_duration_minutes: 1440, service_duration_unit: 'day', attributes: {},
        },
      ],
    });

    const result: any = await service.getProductBySlug('producto');

    expect(result.service_duration_unit).toBe('hour');
    expect(result.rental_pricing_mode).toBe('station_rate');
    expect(result.variants[0].service_duration_unit).toBe('day');
  });

  it('S2: el detalle dice si el servicio exige estación, para que la reserva en línea pida sus horarios', async () => {
    prisma.store_settings.findFirst.mockResolvedValueOnce(disabledSettings);
    prisma.products.findFirst.mockResolvedValue({
      ...baseProduct,
      reviews: undefined,
      product_type: 'service',
      requires_booking: true,
      booking_mode: 'free_booking',
      requires_station: true,
      rental_pricing_mode: 'station_rate',
    });

    const result: any = await service.getProductBySlug('producto');

    expect(result.requires_station).toBe(true);
  });

  it('S2: un producto sin estación declara requires_station false, no ausente', async () => {
    prisma.store_settings.findFirst.mockResolvedValueOnce(disabledSettings);
    prisma.products.findFirst.mockResolvedValue({ ...baseProduct, reviews: undefined });

    const result: any = await service.getProductBySlug('producto');

    expect(result.requires_station).toBe(false);
  });

  it('S2: un producto ordinario sigue sin unidad ni modo de alquiler (null)', async () => {
    prisma.store_settings.findFirst.mockResolvedValueOnce(disabledSettings);
    prisma.products.findFirst.mockResolvedValue({ ...baseProduct, reviews: undefined });

    const result: any = await service.getProductBySlug('producto');

    expect(result.service_duration_unit).toBeNull();
    expect(result.rental_pricing_mode).toBeNull();
    expect(result.base_price).toBeDefined();
  });

  describe('QUI-432 — combo limited by the products it includes', () => {
    const VASO = 1;
    let storeIdSpy: jest.SpyInstance;

    function comboDb(vasoStock: number) {
      return {
        stores: { findFirst: jest.fn().mockResolvedValue({ industries: ['retail'] }) },
        products: { findMany: jest.fn().mockResolvedValue([{ id: 100 }]) },
        recipes: {
          findMany: jest.fn().mockResolvedValue([
            {
              product_id: 100,
              yield_quantity: 1,
              waste_percent: 0,
              items: [
                {
                  component_product_id: VASO,
                  quantity: 2,
                  waste_percent: 0,
                  waste_mode: 'percent',
                  waste_absolute: 0,
                  component_product: {
                    id: VASO, name: 'Vaso', track_inventory: true, is_batch_produced: false,
                  },
                },
              ],
            },
          ]),
        },
        stock_levels: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ product_id: VASO, quantity_available: vasoStock }]),
        },
      };
    }

    beforeEach(() => {
      storeIdSpy = jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
      prisma.store_settings.findFirst.mockResolvedValue(disabledSettings);
    });
    afterEach(() => storeIdSpy.mockRestore());

    const combo = {
      ...baseProduct,
      reviews: undefined,
      track_inventory: false,
      is_combo: true,
      stock_levels: [],
      _count: { product_variants: 0 },
    };

    it('the detail shows the whole combos its components allow', async () => {
      (prisma as any).withoutScope = jest.fn().mockReturnValue(comboDb(7));
      prisma.products.findFirst.mockResolvedValue(combo);

      const result: any = await service.getProductBySlug('producto');

      expect(result).toMatchObject({
        is_available: true,
        available_stock: 3,
        effective_track_inventory: true,
        track_inventory: true,
      });
    });

    it('the detail shows the combo sold out when a component is short', async () => {
      (prisma as any).withoutScope = jest.fn().mockReturnValue(comboDb(1));
      prisma.products.findFirst.mockResolvedValue(combo);

      const result: any = await service.getProductBySlug('producto');

      expect(result).toMatchObject({ is_available: false, available_stock: 0 });
    });

    it('a regular product keeps its own stock (no combo lookup)', async () => {
      (prisma as any).withoutScope = jest.fn();
      prisma.products.findFirst.mockResolvedValue({
        ...baseProduct,
        reviews: undefined,
        stock_levels: [{ product_variant_id: null, quantity_available: 4 }],
      });

      const result: any = await service.getProductBySlug('producto');

      expect(result).toMatchObject({ available_stock: 4, track_inventory: true });
      expect((prisma as any).withoutScope).not.toHaveBeenCalled();
    });

    it('lists the sold-out combos so the in-stock filter hides them', async () => {
      (prisma as any).withoutScope = jest.fn().mockReturnValue(comboDb(1));
      prisma.products.findMany.mockResolvedValueOnce([{ id: 100 }]);

      await expect((service as any).resolveSoldOutComboIds(10)).resolves.toEqual([100]);
    });
  });

  it('uses real approved review aggregates while returning the latest public reviews', async () => {
    prisma.products.findFirst.mockResolvedValue({
      ...baseProduct,
      reviews: [
        {
          id: 1,
          rating: 5,
          comment: 'Muy bueno',
          created_at: new Date('2026-01-01T00:00:00Z'),
          users: { first_name: 'Ana', last_name: 'Diaz' },
        },
      ],
    });
    prisma.reviews.aggregate.mockResolvedValue({ _avg: { rating: 4.24 } });
    prisma.reviews.count.mockResolvedValue(17);

    const result = await service.getProductBySlug('producto');

    expect(result.avg_rating).toBe(4.2);
    expect(result.review_count).toBe(17);
    expect(result.reviews).toHaveLength(1);
    expect(prisma.reviews.aggregate).toHaveBeenCalledWith({
      where: { product_id: 100, state: 'approved' },
      _avg: { rating: true },
    });
    expect(prisma.reviews.count).toHaveBeenCalledWith({
      where: { product_id: 100, state: 'approved' },
    });
  });
  describe('getCategories with_products (QUI-1292, filtros rápidos)', () => {
    let storeIdSpy: jest.SpyInstance;
    const categoriesFindMany = jest.fn();

    beforeEach(() => {
      storeIdSpy = jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
      categoriesFindMany.mockReset().mockResolvedValue([
        {
          id: 3,
          name: 'Bebidas',
          slug: 'bebidas',
          description: null,
          image_url: null,
          is_featured: true,
        },
      ]);
      (prisma as any).categories = { findMany: categoriesFindMany };
      (prisma as any).withoutScope = jest.fn(() => ({
        products: { findMany: jest.fn().mockResolvedValue([]) },
      }));
    });
    afterEach(() => storeIdSpy.mockRestore());

    it('sin la opción conserva la consulta de siempre (activas, sin filtro de productos)', async () => {
      const result = await service.getCategories();

      expect(result.map((c) => c.name)).toEqual(['Bebidas']);
      // La respuesta de siempre no cambia de forma.
      expect(result[0]).not.toHaveProperty('has_products');
      const args = categoriesFindMany.mock.calls[0][0];
      expect(args.where).toEqual({ state: 'active' });
      expect(args.orderBy).toEqual([{ is_featured: 'desc' }, { name: 'asc' }]);
      expect(prisma.store_settings.findFirst).not.toHaveBeenCalled();
    });

    it('con la opción solo pide categorías con productos publicables y en stock', async () => {
      prisma.store_settings.findFirst.mockResolvedValue({
        settings: { ecommerce: { catalog: { show_out_of_stock: false } } },
      });

      await service.getCategories({ with_products: true });

      const args = categoriesFindMany.mock.calls[0][0];
      expect(args.orderBy).toEqual([{ is_featured: 'desc' }, { name: 'asc' }]);
      const products = args.where.product_categories.some.products;
      expect(args.where.state).toBe('active');
      expect(products).toMatchObject({
        state: 'active',
        available_for_ecommerce: true,
        is_sellable: true,
        is_ingredient: false,
        usage_nature: 'sale',
        lodging_unit_type: { is: null },
      });
      expect(products.AND).toEqual([
        expect.objectContaining({
          OR: expect.arrayContaining([{ stock_quantity: { gt: 0 } }]),
        }),
      ]);
    });

    it('si la tienda muestra agotados no filtra por stock', async () => {
      prisma.store_settings.findFirst.mockResolvedValue({
        settings: { ecommerce: { catalog: { show_out_of_stock: true } } },
      });

      await service.getCategories({ with_products: true });

      const products =
        categoriesFindMany.mock.calls[0][0].where.product_categories.some.products;
      expect(products.AND).toBeUndefined();
      expect(products.available_for_ecommerce).toBe(true);
    });

    it('`mark_products` devuelve todas y marca cuáles tienen productos', async () => {
      const row = (id: number) => ({ id, name: `C${id}`, slug: `c${id}`, description: null, image_url: null, is_featured: false });
      categoriesFindMany.mockReset().mockImplementation(async ({ where }) =>
        where.product_categories ? [{ id: 3 }] : [row(3), row(4)],
      );
      prisma.store_settings.findFirst.mockResolvedValue({ settings: {} });

      const result = await service.getCategories({ mark_products: true });

      expect(result.map((c: any) => [c.id, c.has_products])).toEqual([[3, true], [4, false]]);
    });

    it('sin tienda resuelta no consulta nada', async () => {
      storeIdSpy.mockReturnValue(undefined);

      await expect(service.getCategories({ with_products: true })).resolves.toEqual([]);
      expect(categoriesFindMany).not.toHaveBeenCalled();
    });
  });
});

describe('CatalogService active promotions on listing', () => {
  let service: CatalogService;
  let prisma: {
    withoutScope: jest.Mock;
    store_settings: { findFirst: jest.Mock };
    products: { findMany: jest.Mock; count: jest.Mock };
    promotions: { findMany: jest.Mock };
    product_categories: { findMany: jest.Mock };
  };
  let promotionEngine: { findActiveAutoPromotionsForProducts: jest.Mock };

  const listedProduct = (id: number, categoryId?: number) => ({
    id,
    name: `Producto ${id}`,
    slug: `producto-${id}`,
    description: 'Detalle',
    base_price: 100,
    sale_price: null,
    is_on_sale: false,
    is_featured: false,
    sku: `SKU-${id}`,
    track_inventory: true,
    stock_quantity: 5,
    product_images: [],
    brands: null,
    product_categories: categoryId
      ? [{ category_id: categoryId, categories: { id: categoryId, name: 'C' } }]
      : [],
    product_variants: [],
    product_tax_assignments: [],
    product_type: 'physical',
    requires_booking: false,
    service_duration_minutes: null,
    service_modality: null,
    booking_mode: null,
    stock_levels: [],
    _count: { product_variants: 0 },
  });

  beforeEach(async () => {
    prisma = {
      // QUI-432: no combos unless a test says so (sold-out combo filter).
      withoutScope: jest.fn(() => ({ products: { findMany: jest.fn().mockResolvedValue([]) } })),
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: { ecommerce: { catalog: { allow_reviews: true } } },
        }),
      },
      products: {
        findMany: jest.fn(),
        count: jest.fn(),
      },
      promotions: { findMany: jest.fn().mockResolvedValue([]) },
      product_categories: { findMany: jest.fn().mockResolvedValue([]) },
    };
    promotionEngine = {
      findActiveAutoPromotionsForProducts: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CatalogService,
        { provide: EcommercePrismaService, useValue: prisma },
        { provide: StorePrismaService, useValue: prisma },
        {
          provide: S3Service,
          useValue: { signUrl: jest.fn(async (key) => key ?? null), signThumbnailUrl: jest.fn(async () => null) },
        },
        {
          provide: PriceResolverService,
          useValue: {
            resolvePrice: jest.fn(() => ({
              unitPrice: 100,
              unitBasePrice: 100,
              unitPriceWithTax: 100,
            })),
          },
        },
        StorefrontPriceService,
        { provide: PromotionEngineService, useValue: promotionEngine },
        {
          provide: MenuAvailabilityCheckerService,
          useValue: {
            getAvailabilityMap: jest.fn().mockResolvedValue(new Map()),
          },
        },
        { provide: CACHE_MANAGER, useValue: { get: jest.fn(), set: jest.fn() } },
        { provide: PosSearchPathService, useValue: { isKillSwitchOn: jest.fn().mockReturnValue(false) } },
      ],
    }).compile();

    service = module.get(CatalogService);
    // D.3: getProducts exige tenant (404 sin store).
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('attaches active_promotion to products that match a product-scope auto promotion', async () => {
    prisma.products.findMany.mockResolvedValueOnce([listedProduct(1)]);
    prisma.products.count.mockResolvedValueOnce(1);
    promotionEngine.findActiveAutoPromotionsForProducts.mockResolvedValueOnce(
      new Map([
        [
          1,
          {
            id: 99,
            name: '20% OFF',
            type: 'percentage',
            scope: 'product',
            discount_percentage: 20,
            promotional_price: 80,
            badge_label: '-20% OFF',
            priority: 1,
          },
        ],
      ]),
    );

    const result = await service.getProducts({} as any);

    expect(result.data).toHaveLength(1);
    expect(result.data[0].active_promotion).toMatchObject({
      id: 99,
      promotional_price: 80,
      badge_label: '-20% OFF',
    });
    expect(promotionEngine.findActiveAutoPromotionsForProducts).toHaveBeenCalled();
  });

  it('attaches active_promotion when a product qualifies by category scope', async () => {
    prisma.products.findMany.mockResolvedValueOnce([listedProduct(2, 7)]);
    prisma.products.count.mockResolvedValueOnce(1);
    promotionEngine.findActiveAutoPromotionsForProducts.mockResolvedValueOnce(
      new Map([
        [
          2,
          {
            id: 200,
            name: 'Cat 10%',
            type: 'percentage',
            scope: 'category',
            discount_percentage: 10,
            promotional_price: 90,
            badge_label: '-10% OFF',
            priority: 0,
          },
        ],
      ]),
    );

    const result = await service.getProducts({} as any);

    expect(result.data[0].active_promotion).toMatchObject({
      id: 200,
      scope: 'category',
      promotional_price: 90,
    });
    // Inputs forwarded to the engine include the product's category ids.
    const call =
      promotionEngine.findActiveAutoPromotionsForProducts.mock.calls[0][0];
    expect(call[0].category_ids).toContain(7);
  });

  it('leaves active_promotion=null when no promotion applies', async () => {
    prisma.products.findMany.mockResolvedValueOnce([listedProduct(3)]);
    prisma.products.count.mockResolvedValueOnce(1);
    promotionEngine.findActiveAutoPromotionsForProducts.mockResolvedValueOnce(
      new Map(),
    );

    const result = await service.getProducts({} as any);

    expect(result.data[0].active_promotion).toBeNull();
  });

  it('expands has_discount=true to include products in active auto promotions', async () => {
    // Promotion engine call result for the page is empty; we focus on the
    // additional id-based filter applied to the products query.
    prisma.products.findMany.mockResolvedValueOnce([]);
    prisma.products.count.mockResolvedValueOnce(0);
    promotionEngine.findActiveAutoPromotionsForProducts.mockResolvedValueOnce(
      new Map(),
    );
    prisma.promotions.findMany.mockResolvedValueOnce([
      {
        scope: 'product',
        promotion_products: [{ product_id: 11 }, { product_id: 12 }],
        promotion_categories: [],
      },
      {
        scope: 'category',
        promotion_products: [],
        promotion_categories: [{ category_id: 5 }],
      },
    ]);
    prisma.product_categories.findMany.mockResolvedValueOnce([
      { product_id: 21 },
    ]);

    await service.getProducts({ has_discount: 'true' } as any);

    const where = prisma.products.findMany.mock.calls[0][0].where;
    expect(where.AND).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          OR: expect.arrayContaining([
            { is_on_sale: true },
            { id: { in: expect.arrayContaining([11, 12, 21]) } },
          ]),
        }),
      ]),
    );
  });

  describe('QUI-1363 — «Permitir sobreventa»', () => {
    const level = (quantity_available: number, product_variant_id: number | null = null) => ({
      product_variant_id, quantity_available,
    });
    const variant = (id: number, quantity: number) => ({
      id, name: `V${id}`, sku: `V${id}`, attributes: {}, track_inventory_override: true,
      stock_levels: [{ quantity_available: quantity }],
    });
    const withPolicy = (allow_negative_stock: boolean, show_out_of_stock = false) =>
      prisma.store_settings.findFirst.mockResolvedValue({
        settings: {
          ecommerce: { catalog: { allow_reviews: false, show_out_of_stock } },
          inventory: { allow_negative_stock },
        },
      });
    const stockOr = () =>
      prisma.products.findMany.mock.calls[0][0].where.AND.find((f: any) => f.OR).OR;

    beforeEach(() => {
      promotionEngine.findActiveAutoPromotionsForProducts.mockResolvedValue(new Map());
      prisma.products.count.mockResolvedValue(1);
    });

    it.each([[0], [3], [-4], [80]])(
      'listado, activa: con %s unidades no publica existencias',
      async (units) => {
        withPolicy(true);
        prisma.products.findMany.mockResolvedValueOnce([
          { ...listedProduct(1), stock_levels: [level(units)], product_variants: [variant(1, units)] },
        ]);
        const { data } = await service.getProducts({ include_variants: 'true' } as any);
        expect(data[0]).toMatchObject({
          stock_hidden: true, is_available: true, stock_quantity: null, available_stock: null,
          available_stock_units: null, track_inventory: false, effective_track_inventory: false,
        });
        expect((data[0] as any).variants[0]).toMatchObject({
          is_available: true, stock_quantity: null, available_stock: null, effective_track_inventory: false,
        });
      },
    );

    it('listado, activa: no oculta agotados ni combos, salvo productos con serial', async () => {
      withPolicy(true);
      prisma.products.findMany.mockResolvedValueOnce([]);
      await service.getProducts({} as any);
      expect(stockOr()).toContainEqual({ requires_serial_numbers: false });
      expect(prisma.withoutScope).not.toHaveBeenCalled();
    });

    it('listado, activa: un combo no publica las existencias de sus componentes', async () => {
      withPolicy(true);
      prisma.products.findMany.mockResolvedValueOnce([{ ...listedProduct(1), is_combo: true }]);
      const { data } = await service.getProducts({} as any);
      expect(data[0]).toMatchObject({ is_available: true, available_stock: null, track_inventory: false });
      expect(prisma.withoutScope).not.toHaveBeenCalled();
    });

    it('destacados con relleno, activa: tampoco publica existencias', async () => {
      withPolicy(true);
      prisma.products.findMany.mockResolvedValueOnce([listedProduct(1)]);
      const { data } = await service.getProducts({ is_featured: 'true', fill: 'true', limit: 1 } as any);
      expect(data[0]).toMatchObject({ is_available: true, stock_quantity: null, available_stock: null });
    });

    it('listado, apagada: mismos filtros y mismos datos', async () => {
      withPolicy(false);
      prisma.products.findMany.mockResolvedValueOnce([{ ...listedProduct(1), stock_levels: [level(3)] }]);
      const { data } = await service.getProducts({} as any);
      expect(stockOr()).toEqual([
        { product_type: 'service' },
        { track_inventory: false },
        { stock_quantity: { gt: 0 } },
        { product_variants: { some: { OR: [{ track_inventory_override: false }, { stock_quantity: { gt: 0 } }] } } },
      ]);
      expect(data[0]).toMatchObject({
        is_available: true, stock_quantity: 3, available_stock: 3, available_stock_units: 3, track_inventory: true,
      });
      expect(data[0]).not.toHaveProperty('stock_hidden');
    });

    const detail = (extra: object) => {
      (prisma.products as any).findFirst = jest.fn().mockResolvedValue({ ...listedProduct(1), ...extra });
      return service.getProductBySlug('producto-1') as Promise<any>;
    };

    it('detalle, activa: producto y variantes sin existencias publicadas', async () => {
      withPolicy(true);
      const result = await detail({ product_variants: [variant(1, 0), variant(2, 4)] });
      expect(result).toMatchObject({ is_available: true, stock_quantity: null, available_stock: null, track_inventory: false });
      expect(result.variants.map((v: any) => [v.is_available, v.stock_quantity, v.available_stock])).toEqual([
        [true, null, null], [true, null, null],
      ]);
    });

    it('detalle, apagada: agotado y cantidades como siempre', async () => {
      withPolicy(false);
      const result = await detail({ product_variants: [variant(1, 0), variant(2, 4)] });
      expect(result).toMatchObject({ is_available: true, stock_quantity: 4, available_stock: 4, track_inventory: true });
      expect(result.variants.map((v: any) => [v.is_available, v.stock_quantity])).toEqual([[false, 0], [true, 4]]);
      expect(await detail({ stock_levels: [level(0)] })).toMatchObject({ is_available: false, available_stock: 0 });
    });

    it('presentaciones: activa las deja disponibles y sin cantidad', () => {
      const response = { available_sale_units: [{ price_tier_id: 2, available_packages: 0, is_available: false }] };
      const mask = (hide: boolean) => (service as any).withoutPublicStock({ __hide_stock: hide }, response);
      expect(mask(true).available_sale_units).toEqual([{ price_tier_id: 2, available_packages: null, is_available: true }]);
      expect(mask(false)).toBe(response);
    });
  });

  it('keeps the legacy is_on_sale branch when no active auto promotion exists', async () => {
    prisma.products.findMany.mockResolvedValueOnce([]);
    prisma.products.count.mockResolvedValueOnce(0);
    promotionEngine.findActiveAutoPromotionsForProducts.mockResolvedValueOnce(
      new Map(),
    );
    prisma.promotions.findMany.mockResolvedValueOnce([]);

    await service.getProducts({ has_discount: 'true' } as any);

    const where = prisma.products.findMany.mock.calls[0][0].where;
    expect(where.AND).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          OR: expect.arrayContaining([{ is_on_sale: true }]),
        }),
      ]),
    );
  });
});

describe('CatalogService featured fill cascade', () => {
  let service: CatalogService;
  let prisma: {
    withoutScope: jest.Mock;
    store_settings: { findFirst: jest.Mock };
    products: { findMany: jest.Mock; count: jest.Mock };
    order_items: { groupBy: jest.Mock };
    promotions: { findMany: jest.Mock };
    product_categories: { findMany: jest.Mock };
  };
  let promotionEngine: { findActiveAutoPromotionsForProducts: jest.Mock };
  let cache: { get: jest.Mock; set: jest.Mock };

  const STORE_ID = 9;

  const product = (id: number, is_featured = false) => ({
    id,
    name: `Producto ${id}`,
    slug: `producto-${id}`,
    description: 'Detalle',
    base_price: 100,
    sale_price: null,
    is_on_sale: false,
    is_featured,
    sku: `SKU-${id}`,
    track_inventory: true,
    stock_quantity: 5,
    product_images: [],
    brands: null,
    product_categories: [],
    product_variants: [],
    product_tax_assignments: [],
    product_type: 'physical',
    requires_booking: false,
    service_duration_minutes: null,
    service_modality: null,
    booking_mode: null,
    stock_levels: [],
    _count: { product_variants: 0 },
  });

  const ids = (result: { data: Array<{ id: number }> }) =>
    result.data.map((p) => p.id);

  beforeEach(async () => {
    prisma = {
      // QUI-432: no combos unless a test says so (sold-out combo filter).
      withoutScope: jest.fn(() => ({ products: { findMany: jest.fn().mockResolvedValue([]) } })),
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: { ecommerce: { catalog: {} } },
        }),
      },
      products: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      order_items: { groupBy: jest.fn().mockResolvedValue([]) },
      promotions: { findMany: jest.fn().mockResolvedValue([]) },
      product_categories: { findMany: jest.fn().mockResolvedValue([]) },
    };
    promotionEngine = {
      findActiveAutoPromotionsForProducts: jest
        .fn()
        .mockResolvedValue(new Map()),
    };
    cache = { get: jest.fn().mockResolvedValue(null), set: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CatalogService,
        { provide: EcommercePrismaService, useValue: prisma },
        { provide: StorePrismaService, useValue: prisma },
        {
          provide: S3Service,
          useValue: { signUrl: jest.fn(async (key) => key ?? null), signThumbnailUrl: jest.fn(async () => null) },
        },
        {
          provide: PriceResolverService,
          useValue: {
            resolvePrice: jest.fn(() => ({
              unitBasePrice: 100,
              unitPriceWithTax: 100,
            })),
          },
        },
        StorefrontPriceService,
        { provide: PromotionEngineService, useValue: promotionEngine },
        {
          provide: MenuAvailabilityCheckerService,
          useValue: {
            getAvailabilityMap: jest.fn().mockResolvedValue(new Map()),
          },
        },
        { provide: CACHE_MANAGER, useValue: cache },
        { provide: PosSearchPathService, useValue: { isKillSwitchOn: jest.fn().mockReturnValue(false) } },
      ],
    }).compile();

    service = module.get(CatalogService);

    // Habilita el escalón 2 (más vendidos) proveyendo store context.
    jest
      .spyOn(RequestContextService, 'getStoreId')
      .mockReturnValue(STORE_ID);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('fills up to limit in order featured -> best sellers -> newest', async () => {
    prisma.products.findMany
      // Escalón 1: destacados
      .mockResolvedValueOnce([product(1, true), product(2, true)])
      // Escalón 2: best sellers (regresa desordenado, se reordena por ranking)
      .mockResolvedValueOnce([product(5), product(3)])
      // Escalón 3: newest filler
      .mockResolvedValueOnce([product(9)]);
    prisma.order_items.groupBy.mockResolvedValueOnce([
      { product_id: 3, _sum: { quantity: 9 } },
      { product_id: 5, _sum: { quantity: 4 } },
    ]);

    const result = await service.getProducts({
      fill: 'true',
      is_featured: 'true',
      limit: 5,
    } as any);

    expect(ids(result)).toEqual([1, 2, 3, 5, 9]);
    expect(result.data).toHaveLength(5);
    expect(result.meta).toMatchObject({ page: 1, limit: 5, total_pages: 1 });
    // La cascada nunca consulta count.
    expect(prisma.products.count).not.toHaveBeenCalled();
  });

  it('does not duplicate a product that is both featured and a best seller', async () => {
    prisma.products.findMany
      .mockResolvedValueOnce([product(1, true), product(2, true)])
      // El best seller 2 ya está en seen; sólo debe consultarse el 4.
      .mockResolvedValueOnce([product(4)]);
    prisma.order_items.groupBy.mockResolvedValueOnce([
      { product_id: 2, _sum: { quantity: 20 } },
      { product_id: 4, _sum: { quantity: 8 } },
    ]);

    const result = await service.getProducts({
      fill: 'true',
      is_featured: 'true',
      limit: 3,
    } as any);

    expect(ids(result)).toEqual([1, 2, 4]);
    expect(result.data).toHaveLength(3);
    // El id ya visto (2) se excluye del filtro de best sellers.
    const bestSellerWhere = prisma.products.findMany.mock.calls[1][0].where;
    expect(bestSellerWhere.id).toEqual({ in: [4] });
  });

  it('keeps availability where without is_featured on the fill steps but with it on featured', async () => {
    prisma.products.findMany
      .mockResolvedValueOnce([product(1, true)])
      .mockResolvedValueOnce([product(2)])
      .mockResolvedValueOnce([product(9)]);
    prisma.order_items.groupBy.mockResolvedValueOnce([
      { product_id: 2, _sum: { quantity: 5 } },
    ]);

    await service.getProducts({
      fill: 'true',
      is_featured: 'true',
      limit: 3,
    } as any);

    const featuredWhere = prisma.products.findMany.mock.calls[0][0].where;
    const bestSellerWhere = prisma.products.findMany.mock.calls[1][0].where;
    const fillerWhere = prisma.products.findMany.mock.calls[2][0].where;

    expect(featuredWhere.is_featured).toBe(true);
    expect(featuredWhere.is_ingredient).toBe(false);

    for (const where of [bestSellerWhere, fillerWhere]) {
      expect(where.is_featured).toBeUndefined();
      expect(where.state).toBe('active');
      expect(where.available_for_ecommerce).toBe(true);
      expect(where.is_sellable).toBe(true);
      expect(where.is_ingredient).toBe(false);
    }
    expect(fillerWhere.id).toEqual({ notIn: [1, 2] });
  });

  it('falls back to newest when there are no sales in the last 30 days', async () => {
    prisma.products.findMany
      // Escalón 1
      .mockResolvedValueOnce([product(1, true)])
      // Escalón 3 (sin escalón 2 porque no hay best sellers)
      .mockResolvedValueOnce([product(8), product(9)]);
    prisma.order_items.groupBy.mockResolvedValueOnce([]);

    const result = await service.getProducts({
      fill: 'true',
      is_featured: 'true',
      limit: 3,
    } as any);

    expect(ids(result)).toEqual([1, 8, 9]);
    expect(prisma.order_items.groupBy).toHaveBeenCalled();
    // Sólo dos consultas: destacados + filler (best sellers no aporta candidatos).
    expect(prisma.products.findMany).toHaveBeenCalledTimes(2);
  });

  it('returns fewer than limit without throwing when catalog is insufficient', async () => {
    prisma.products.findMany
      .mockResolvedValueOnce([product(1, true)])
      .mockResolvedValueOnce([]);
    prisma.order_items.groupBy.mockResolvedValueOnce([]);

    const result = await service.getProducts({
      fill: 'true',
      is_featured: 'true',
      limit: 5,
    } as any);

    expect(result.data.length).toBeLessThan(5);
    expect(result.data).toHaveLength(1);
    expect(result.meta.total).toBe(result.data.length);
  });

  it('does NOT enter the cascade when fill=true but is_featured is missing', async () => {
    prisma.products.findMany.mockResolvedValueOnce([]);
    prisma.products.count.mockResolvedValueOnce(0);

    await service.getProducts({ fill: 'true', limit: 5 } as any);

    // Ruta normal de listado sí consulta count; la cascada nunca lo hace.
    expect(prisma.products.count).toHaveBeenCalled();
  });
});

/**
 * QUI-648 fase 2b — proyección de presentaciones en el catálogo público.
 *
 * Estos tests usan el `PriceResolverService` REAL (no un mock) a propósito: lo
 * que se está protegiendo es ARITMÉTICA DE DINERO, y un resolver mockeado
 * dejaría pasar exactamente el bug que importa (mezclar la escala del paquete
 * con la de la unidad).
 */
describe('CatalogService available_sale_units (QUI-648 fase 2b)', () => {
  let service: CatalogService;
  let prisma: any;
  let storeIdSpy: jest.SpyInstance;

  const SALE_UNIT_PRODUCT = {
    id: 500,
    name: 'Cable',
    slug: 'cable',
    description: null,
    base_price: 5,
    sale_price: null,
    is_on_sale: false,
    is_featured: false,
    sku: 'CABLE',
    track_inventory: true,
    stock_uom_id: null,
    product_images: [],
    brands: null,
    product_categories: [],
    product_variants: [],
    product_tax_assignments: [],
    product_type: 'physical',
    requires_booking: false,
    service_duration_minutes: null,
    service_modality: null,
    booking_mode: null,
    // 88.500 unidades de stock, todas en la fila base (sin variantes).
    stock_levels: [{ product_variant_id: null, quantity_available: 88500 }],
    _count: { product_variants: 0 },
  };

  // Metro (default): 1.000 unidades por paquete, precio explícito 5.000.
  // Rollo 20 m: 20.000 unidades por paquete, precio explícito 95.000.
  const ASSIGNMENTS = [
    {
      product_id: 500,
      price_tier_id: 71,
      is_default: true,
      price_tier: {
        id: 71,
        name: 'Metro',
        discount_percentage: 0,
        is_package_unit: true,
        units_per_package: 1000,
      },
    },
    {
      product_id: 500,
      price_tier_id: 72,
      is_default: false,
      price_tier: {
        id: 72,
        name: 'Rollo 20 m',
        discount_percentage: 0,
        is_package_unit: true,
        units_per_package: 20000,
      },
    },
  ];

  const OVERRIDES = [
    {
      product_id: 500,
      price_tier_id: 71,
      variant_id: null,
      override_price: 5000,
      override_units_per_package: null,
    },
    {
      product_id: 500,
      price_tier_id: 72,
      variant_id: null,
      override_price: 95000,
      override_units_per_package: null,
    },
  ];

  const buildModule = async (selectorEnabled: boolean | undefined) => {
    prisma = {
      // QUI-432: no combos unless a test says so (sold-out combo filter).
      withoutScope: jest.fn(() => ({ products: { findMany: jest.fn().mockResolvedValue([]) } })),
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: {
            ecommerce: {
              catalog: {
                allow_reviews: false,
                // `undefined` reproduce la tienda que jamás oyó hablar del
                // selector: el default del flag es APAGADO.
                ...(selectorEnabled === undefined
                  ? {}
                  : { enable_sale_unit_selector: selectorEnabled }),
              },
            },
          },
        }),
      },
      products: {
        findFirst: jest.fn().mockResolvedValue({ ...SALE_UNIT_PRODUCT }),
        findMany: jest.fn().mockResolvedValue([{ ...SALE_UNIT_PRODUCT }]),
        count: jest.fn().mockResolvedValue(1),
      },
      reviews: {
        aggregate: jest.fn().mockResolvedValue({ _avg: { rating: 0 } }),
        count: jest.fn().mockResolvedValue(0),
      },
      promotions: { findMany: jest.fn().mockResolvedValue([]) },
      product_categories: { findMany: jest.fn().mockResolvedValue([]) },
      units_of_measure: { findMany: jest.fn().mockResolvedValue([]) },
      product_price_tier_assignments: {
        findMany: jest.fn(async (args: any) =>
          // `resolveDefaultSaleUnits` filtra por `is_default`;
          // `listPublicSaleUnitsForProducts` no. El mock respeta el where para
          // que las dos lecturas no se pisen.
          args?.where?.is_default
            ? ASSIGNMENTS.filter((a) => a.is_default)
            : ASSIGNMENTS,
        ),
      },
      product_price_tier_overrides: {
        findMany: jest.fn().mockResolvedValue(OVERRIDES),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CatalogService,
        { provide: EcommercePrismaService, useValue: prisma },
        { provide: StorePrismaService, useValue: prisma },
        {
          provide: S3Service,
          useValue: { signUrl: jest.fn(async (key) => key ?? null), signThumbnailUrl: jest.fn(async () => null) },
        },
        // Resolver REAL: la aritmética del paquete es lo que se está probando.
        PriceResolverService,
        StorefrontPriceService,
        {
          provide: PromotionEngineService,
          useValue: {
            findActiveAutoPromotionsForProducts: jest
              .fn()
              .mockResolvedValue(new Map()),
          },
        },
        {
          provide: MenuAvailabilityCheckerService,
          useValue: {
            getAvailabilityMap: jest.fn().mockResolvedValue(new Map()),
          },
        },
        { provide: CACHE_MANAGER, useValue: { get: jest.fn(), set: jest.fn() } },
        { provide: PosSearchPathService, useValue: { isKillSwitchOn: jest.fn().mockReturnValue(false) } },
      ],
    }).compile();

    service = module.get(CatalogService);
  };

  beforeEach(() => {
    storeIdSpy = jest
      .spyOn(RequestContextService, 'getStoreId')
      .mockReturnValue(10);
  });

  afterEach(() => {
    storeIdSpy.mockRestore();
  });

  it('publica las presentaciones y mantiene las invariantes de escala cuando el flag está encendido', async () => {
    await buildModule(true);

    const detail: any = await service.getProductBySlug('cable');

    // La UNIDAD SUELTA va primero (`price_tier_id: null`), igual que el POS
    // abre su menú con "Default (sin tarifa)"; luego las presentaciones en el
    // orden de `listPublicSaleUnitsForProducts` (sort_order), no reordenado.
    expect(detail.available_sale_units).toHaveLength(3);
    expect(detail.available_sale_units.map((u: any) => u.price_tier_id)).toEqual(
      [null, 71, 72],
    );

    const [suelta, metro, rollo] = detail.available_sale_units;
    // La unidad suelta cotiza el precio base y no empaqueta nada.
    expect(suelta.price).toBe(5);
    expect(suelta.units_per_package).toBeNull();
    expect(suelta.available_packages).toBe(88500);
    // No es la default: el comercio marcó "Metro", y esa marca manda.
    expect(suelta.is_default).toBe(false);
    // `price` es el precio del PAQUETE ENTERO: nunca `precio * units_per_package`.
    expect(metro.price).toBe(5000);
    expect(rollo.price).toBe(95000);
    // available_packages = floor(unidades / packSize efectivo).
    expect(metro.available_packages).toBe(88); // floor(88500 / 1000)
    expect(rollo.available_packages).toBe(4); // floor(88500 / 20000)
    expect(metro.units_per_package).toBe(1000);
    expect(rollo.units_per_package).toBe(20000);
    expect(metro.is_default).toBe(true);
    expect(rollo.is_default).toBe(false);

    // Invariante 1: la presentación por defecto cotiza EXACTAMENTE `final_price`.
    expect(metro.price).toBe(detail.final_price);
    // Invariante 2: `price_from` es el mínimo publicado.
    expect(detail.price_from).toBe(
      Math.min(...detail.available_sale_units.map((u: any) => u.price)),
    );
    expect(detail.sale_unit_count).toBe(3);
  });

  it('deja de ofrecer la unidad suelta cuando el producto la apaga', async () => {
    await buildModule(true);
    prisma.products.findFirst.mockResolvedValue({
      ...SALE_UNIT_PRODUCT,
      offer_loose_unit: false,
    });

    const detail: any = await service.getProductBySlug('cable');

    expect(detail.available_sale_units.map((u: any) => u.price_tier_id)).toEqual(
      [71, 72],
    );
    expect(detail.sale_unit_count).toBe(2);
    // Y el "desde" vuelve a ser el de la presentación más barata: publicar el
    // precio de la unidad que se acaba de retirar sería anunciar algo que el
    // carrito ya no vende.
    expect(detail.price_from).toBe(5000);
    // Sin unidad suelta no hay precio de unidad suelta: `null` devuelve al
    // consumidor a `final_price`, que es la presentación forzada por defecto.
    expect(detail.loose_unit_price).toBeNull();
  });

  it('deja la respuesta idéntica a la histórica cuando el flag está apagado', async () => {
    await buildModule(false);
    const off: any = await service.getProductBySlug('cable');

    await buildModule(true);
    const on: any = await service.getProductBySlug('cable');

    // Lo NUEVO desaparece...
    expect(off.available_sale_units).toEqual([]);
    expect(off.sale_unit_count).toBe(0);
    expect(off.price_from).toBeNull();
    expect(off.loose_unit_price).toBeNull();

    // ...y lo VIEJO no se mueve ni un centavo. Ésta es la garantía de cero
    // regresión para el cliente que no se actualice.
    expect(off.final_price).toBe(on.final_price);
    expect(off.sale_unit).toEqual(on.sale_unit);
    expect(off.available_stock).toBe(on.available_stock);
    expect(off.available_stock_units).toBe(on.available_stock_units);
    expect(off.stock_quantity).toBe(on.stock_quantity);
  });

  it('trata la AUSENCIA del flag como apagado (el default es false, no true)', async () => {
    await buildModule(undefined);

    const detail: any = await service.getProductBySlug('cable');

    // Si alguien copiara el patrón `!== false` de `show_variants`, esta tienda
    // —cuyos settings ni mencionan la clave— estrenaría el selector encendido.
    expect(detail.available_sale_units).toEqual([]);
    expect(detail.sale_unit_count).toBe(0);
    expect(detail.price_from).toBeNull();
    // La presentación por defecto sigue rigiendo el precio publicado.
    expect(detail.final_price).toBe(5000);
    expect(detail.sale_unit).toEqual({
      price_tier_id: 71,
      name: 'Metro',
      units_per_package: 1000,
    });
  });

  it('proyecta sale_unit_count y price_from en el LISTADO sin tocar final_price', async () => {
    await buildModule(true);

    const listing: any = await service.getProducts({ page: 1, limit: 10 } as any);
    const card = listing.data[0];

    // 3 = unidad suelta + Metro + Rollo. `price_from` es el mínimo REAL que el
    // comprador puede pagar, que ahora es el de la unidad.
    expect(card.sale_unit_count).toBe(3);
    expect(card.price_from).toBe(5);
    expect(card.final_price).toBe(5000);
    // El listado NO publica `available_sale_units`, así que el carrito invitado
    // no tiene de dónde sacar el precio de una línea SIN tarifa: `final_price`
    // es el de la presentación por defecto (5000) y cobraría el rollo por el
    // metro. `loose_unit_price` es ese precio, y sólo ese.
    expect(card.loose_unit_price).toBe(5);
    expect(card.available_stock).toBe(88);
    expect(card.available_stock_units).toBe(88500);
    // El listado hidrata en LOTE: una sola lectura de asignaciones por página,
    // nunca una por producto.
    expect(
      prisma.product_price_tier_assignments.findMany,
    ).toHaveBeenCalledTimes(2); // 1 default en lote + 1 abanico en lote
  });
});

describe('CatalogService public smart search (D.3)', () => {
  let service: CatalogService;
  let prisma: any;
  let cache: { get: jest.Mock; set: jest.Mock };
  let searchPath: { isKillSwitchOn: jest.Mock };
  let storeIdSpy: jest.SpyInstance;

  const listedProduct = (id: number, over: Record<string, any> = {}) => ({
    id,
    name: `Producto ${id}`,
    slug: `producto-${id}`,
    description: 'Detalle',
    base_price: 100,
    sale_price: null,
    is_on_sale: false,
    is_featured: false,
    sku: `SKU-${id}`,
    track_inventory: true,
    stock_quantity: 5,
    product_images: [],
    brands: null,
    product_categories: [],
    product_variants: [],
    product_tax_assignments: [],
    product_type: 'physical',
    requires_booking: false,
    service_duration_minutes: null,
    service_modality: null,
    booking_mode: null,
    stock_levels: [],
    created_at: new Date('2024-06-01T00:00:00Z'),
    _count: { product_variants: 0 },
    ...over,
  });

  beforeEach(async () => {
    prisma = {
      // QUI-432: no combos unless a test says so (sold-out combo filter).
      withoutScope: jest.fn(() => ({ products: { findMany: jest.fn().mockResolvedValue([]) } })),
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          // show_out_of_stock:true ⇒ sin andFilters: wheres limpios.
          settings: { ecommerce: { catalog: { show_out_of_stock: true } } },
        }),
      },
      products: { findMany: jest.fn(), count: jest.fn() },
      promotions: { findMany: jest.fn().mockResolvedValue([]) },
      product_categories: { findMany: jest.fn().mockResolvedValue([]) },
    };
    cache = { get: jest.fn().mockResolvedValue(null), set: jest.fn() };
    searchPath = {
      isKillSwitchOn: jest.fn().mockReturnValue(false),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CatalogService,
        { provide: EcommercePrismaService, useValue: prisma },
        { provide: StorePrismaService, useValue: prisma },
        {
          provide: S3Service,
          useValue: { signUrl: jest.fn(async (key) => key ?? null), signThumbnailUrl: jest.fn(async () => null) },
        },
        {
          provide: PriceResolverService,
          useValue: {
            resolvePrice: jest.fn(() => ({
              unitBasePrice: 100,
              unitPriceWithTax: 100,
            })),
          },
        },
        StorefrontPriceService,
        {
          provide: PromotionEngineService,
          useValue: {
            findActiveAutoPromotionsForProducts: jest
              .fn()
              .mockResolvedValue(new Map()),
          },
        },
        {
          provide: MenuAvailabilityCheckerService,
          useValue: {
            getAvailabilityMap: jest.fn().mockResolvedValue(new Map()),
          },
        },
        { provide: CACHE_MANAGER, useValue: cache },
        { provide: PosSearchPathService, useValue: searchPath },
      ],
    }).compile();

    service = module.get(CatalogService);
    storeIdSpy = jest
      .spyOn(RequestContextService, 'getStoreId')
      .mockReturnValue(10);
  });

  afterEach(() => {
    storeIdSpy.mockRestore();
  });

  it('smart: where AND×OR name/description/sku + orden relevancia', async () => {
    const scan = [
      {
        id: 1,
        name: 'Cafe Sello Rojo',
        description: 'Mezcla premium',
        sku: 'CAF-1',
        is_featured: false,
        created_at: new Date('2024-01-01T00:00:00Z'),
      },
      {
        id: 2,
        name: 'Tetera Acero Inoxidable',
        description: 'Para infusiones',
        sku: 'TET-2',
        is_featured: false,
        created_at: new Date('2024-01-01T00:00:00Z'),
      },
    ];
    // Hydrate devuelve en orden DB (invertido): el rank re-ordena.
    const hyd = [
      listedProduct(2, { name: 'Tetera Acero Inoxidable' }),
      listedProduct(1, { name: 'Cafe Sello Rojo' }),
    ];
    prisma.products.findMany.mockImplementation(async (args: any) => {
      if (args?.select) return scan;
      return hyd;
    });

    const result = await service.getProducts({
      search: 'cafe sello',
      sort_by: 'price_desc',
      page: 1,
      limit: 10,
    } as any);

    // Scan: 2 tokens ⇒ 2 ramas AND, cada una OR sobre 3 campos.
    const scanWhere = prisma.products.findMany.mock.calls[0][0].where;
    expect(scanWhere.AND).toHaveLength(2);
    for (const branch of scanWhere.AND) {
      expect(branch.OR).toHaveLength(3);
    }
    expect(scanWhere.OR).toBeUndefined();
    // Hydrate por ids de página con el include del listado.
    expect(prisma.products.findMany.mock.calls[1][0].where).toEqual({
      id: { in: [1, 2] },
    });
    expect(
      prisma.products.findMany.mock.calls[1][0].include._count,
    ).toBeDefined();
    // Relevancia (A matchea 2/2, B 0/2) IGNORA sort_by=price_desc.
    expect(result.data.map((p: any) => p.id)).toEqual([1, 2]);
    expect(result.meta.total).toBe(2);
    expect(result.meta.applied_tokens).toEqual(['cafe', 'sello']);
    expect(result.meta.tokens_truncated).toBe(false);
  });

  it('cap público 4 vive en el path: 6 tokens ⇒ trunca + meta (F-087/F-077)', async () => {
    prisma.products.findMany.mockResolvedValue([]);

    const result = await service.getProducts({
      search: 'cafe sello rojo molido extra fino',
      page: 1,
      limit: 10,
    } as any);

    const scanWhere = prisma.products.findMany.mock.calls[0][0].where;
    expect(scanWhere.AND).toHaveLength(4);
    expect(result.meta.applied_tokens).toEqual([
      'cafe',
      'sello',
      'rojo',
      'molido',
    ]);
    expect(result.meta.tokens_truncated).toBe(true);
    expect(result.data).toEqual([]);
    // Sin candidatos: hydrate jamás corre (un solo findMany).
    expect(prisma.products.findMany).toHaveBeenCalledTimes(1);
  });

  it('kill-switch: OR-frase legacy verbatim + orderBy alta-reciente (override)', async () => {
    searchPath.isKillSwitchOn.mockReturnValue(true);
    prisma.products.findMany.mockResolvedValue([listedProduct(7)]);
    prisma.products.count.mockResolvedValue(1);

    const result = await service.getProducts({
      search: 'cafe sello',
      sort_by: 'price_asc',
      page: 1,
      limit: 10,
    } as any);

    const args = prisma.products.findMany.mock.calls[0][0];
    expect(args.where.OR).toEqual([
      { name: { contains: 'cafe sello', mode: 'insensitive' } },
      { description: { contains: 'cafe sello', mode: 'insensitive' } },
      { sku: { contains: 'cafe sello', mode: 'insensitive' } },
    ]);
    expect(args.where.AND).toBeUndefined();
    // F-088: search ignora sort_by=price_asc ⇒ newest.
    expect(args.orderBy).toEqual({ created_at: 'desc' });
    expect(result.meta.applied_tokens).toEqual(['cafe', 'sello']);
    expect(result.meta.tokens_truncated).toBe(false);
    expect(result.data).toHaveLength(1);
  });

  it('Hotelería R5: el listado excluye las noches "Noche – {tipo}"', async () => {
    prisma.products.findMany.mockResolvedValue([]);
    prisma.products.count.mockResolvedValue(0);

    await service.getProducts({ page: 1, limit: 10 } as any);

    const args = prisma.products.findMany.mock.calls[0][0];
    expect(args.where.lodging_unit_type).toEqual({ is: null });
    expect(prisma.products.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ lodging_unit_type: { is: null } }),
    });
  });

  it('query acentuada + smart ⇒ OR-frase legacy (paridad, finding #2)', async () => {
    prisma.products.findMany.mockResolvedValue([listedProduct(7)]);
    prisma.products.count.mockResolvedValue(1);

    const result = await service.getProducts({
      search: 'café sello',
      page: 1,
      limit: 10,
    } as any);

    // `café`→`cafe` plegado no matchea en `contains`: frase verbatim.
    const args = prisma.products.findMany.mock.calls[0][0];
    expect(args.where.AND).toBeUndefined();
    expect(args.where.OR).toEqual([
      { name: { contains: 'café sello', mode: 'insensitive' } },
      { description: { contains: 'café sello', mode: 'insensitive' } },
      { sku: { contains: 'café sello', mode: 'insensitive' } },
    ]);
    expect(result.meta.applied_tokens).toEqual(['cafe', 'sello']);
    expect(result.data).toHaveLength(1);
  });

  it('sobre scan-cap: fail-open a legacy (OR-frase)', async () => {
    const big = Array.from({ length: 201 }, (_, i) => ({
      id: 1000 + i,
      name: `Cafe ${i}`,
      description: '',
      sku: null,
      is_featured: false,
      created_at: new Date('2024-01-01T00:00:00Z'),
    }));
    prisma.products.findMany.mockImplementation(async (args: any) => {
      if (args?.select) return big;
      return [listedProduct(5)];
    });
    prisma.products.count.mockResolvedValue(1);

    const result = await service.getProducts({
      search: 'cafe',
      page: 1,
      limit: 10,
    } as any);

    expect(prisma.products.findMany.mock.calls[1][0].where.OR).toHaveLength(3);
    expect(result.data).toHaveLength(1);
  });

  it('min-length: 1 char ⇒ página vacía SIN tocar la DB', async () => {
    const result = await service.getProducts({ search: 'a' } as any);

    expect(result).toEqual({
      data: [],
      meta: expect.objectContaining({
        total: 0,
        applied_tokens: [],
        tokens_truncated: false,
      }),
    });
    expect(prisma.products.findMany).not.toHaveBeenCalled();
    expect(prisma.store_settings.findFirst).not.toHaveBeenCalled();
    expect(searchPath.isKillSwitchOn).not.toHaveBeenCalled();
  });

  it('sin search: legacy intacto, meta aplicada vacía', async () => {
    prisma.products.findMany.mockResolvedValue([listedProduct(3)]);
    prisma.products.count.mockResolvedValue(1);

    const result = await service.getProducts({ page: 1, limit: 10 } as any);

    const args = prisma.products.findMany.mock.calls[0][0];
    expect(args.where.OR).toBeUndefined();
    expect(args.where.AND).toBeUndefined();
    expect(result.meta.applied_tokens).toEqual([]);
    expect(result.meta.tokens_truncated).toBe(false);
    expect(searchPath.isKillSwitchOn).not.toHaveBeenCalled();
  });

  it('sin tenant: 404 AUTH_STORE_001, sin queries (F-038)', async () => {
    storeIdSpy.mockReturnValue(undefined);

    const err = await service.getProducts({} as any).catch((e) => e);

    expect(err?.errorCode).toBe('AUTH_STORE_001');
    expect(typeof err?.getStatus === 'function' && err.getStatus()).toBe(404);
    expect(prisma.products.findMany).not.toHaveBeenCalled();
  });

  it('caché hit: devuelve sin DB; miss: computa + set con llave store/l1/sha', async () => {
    const hitPayload = { data: [{ id: 9 }], meta: { total: 1 } };
    cache.get.mockResolvedValueOnce(hitPayload);

    const hit = await service.getProducts({ search: 'cafe' } as any);
    expect(hit).toBe(hitPayload);
    expect(prisma.products.findMany).not.toHaveBeenCalled();

    cache.get.mockResolvedValue(null);
    prisma.products.findMany.mockImplementation(async (args: any) => {
      if (args?.select) return [];
      return [];
    });
    await service.getProducts({ search: 'cafe', page: 1, limit: 10 } as any);
    expect(cache.set).toHaveBeenCalledTimes(1);
    const [key, payload, ttl] = cache.set.mock.calls[0];
    expect(key).toMatch(/^catalog:search:v1:10:1:[0-9a-f]{64}$/);
    expect((payload as any).meta.applied_tokens).toEqual(['cafe']);
    expect(ttl).toBe(20000);
  });

  it('allowlist pública: la card jamás expone costos/tax interno/márgenes (F-038)', async () => {
    searchPath.isKillSwitchOn.mockReturnValue(true);
    prisma.products.findMany.mockResolvedValue([
      listedProduct(11, {
        // Señuelos admin: aunque viajen en la fila, el mapper no los expone.
        cost_price: 10,
        unit_cost: 9,
        margin: 0.5,
        tax_map: { iva: 19 },
        purchase_price: 8,
      }),
    ]);
    prisma.products.count.mockResolvedValue(1);

    const result = await service.getProducts({
      search: 'producto',
      page: 1,
      limit: 10,
    } as any);
    const keys = Object.keys(result.data[0]).sort();

    for (const leaked of [
      'cost_price',
      'unit_cost',
      'margin',
      'tax_map',
      'purchase_price',
      'product_tax_assignments',
      'stock_levels',
    ]) {
      expect(keys).not.toContain(leaked);
    }
    // Pin exacto: la card pública es allowlist — cambiar el mapper exige
    // actualizar esta lista a conciencia, no por accidente.
    expect(keys).toEqual(
      [
        'active_promotion',
        'available_stock',
        'available_stock_units',
        'base_price',
        'booking_mode',
        // Ticket B: seats of a booking without a professional (public booking rule, not a cost).
        'booking_slot_capacity',
        'brand',
        'categories',
        'description',
        'effective_track_inventory',
        'final_price',
        'id',
        'image_url',
        'is_available',
        'is_available_now',
        'is_featured',
        // Paquete de varios días (true) o por horas/minutos (false).
        'is_multi_day',
        'is_on_sale',
        // QUI-1060 F2: la tarjeta de un plan abre su ficha (booleano, sin datos internos).
        'is_plan',
        'loose_unit_price',
        'name',
        'next_available',
        // Modo de salidas del plan (fixed | on_demand | both); null si no es plan.
        'plan_departure_mode',
        // Duración del plan (número de días; null si no es plan).
        'plan_duration_days',
        // Cómo se cobra el plan (per_group | per_person); null si no es plan.
        'plan_price_mode',
        'preparation_time_minutes',
        'price_from',
        'price_unit',
        'product_type',
        'regular_final_price',
        'rental_pricing_mode',
        'requires_booking',
        // Booleano: el servicio pide escoger estación al reservar.
        'requires_station',
        'sale_price',
        'sale_unit',
        'sale_unit_count',
        'service_arrival_time',
        'service_duration_minutes',
        'service_duration_unit',
        'service_modality',
        // QUI-1090: tipo de precio público del servicio (fijo / por hora).
        'service_pricing_type',
        'sku',
        'slug',
        'stock_quantity',
        'thumbnail_url',
        'track_inventory',
        'variant_count',
      ].sort(),
    );
  });

  it('llave de caché de búsqueda distingue include_variants (iv)', async () => {
    cache.get.mockResolvedValue(null);
    prisma.products.findMany.mockResolvedValue([]);

    await service.getProducts({ search: 'cafe', page: 1, limit: 10 } as any);
    await service.getProducts({
      search: 'cafe',
      page: 1,
      limit: 10,
      include_variants: 'true',
    } as any);
    await service.getProducts({
      search: 'cafe',
      page: 1,
      limit: 10,
      include_variants: 'false',
    } as any);

    expect(cache.set).toHaveBeenCalledTimes(3);
    const keys = cache.set.mock.calls.map((c: any[]) => c[0]);
    expect(new Set(keys).size).toBe(3);
  });

  it('ids: respeta el orden solicitado, deduplica y aplica el tope de ids', async () => {
    prisma.products.findMany.mockResolvedValue([
      listedProduct(10),
      listedProduct(30),
      listedProduct(20),
    ]);
    prisma.products.count.mockResolvedValue(3);

    const ordered = await service.getProducts({
      ids: '30,10,30,20',
      limit: 10,
    } as any);
    expect(ordered.data.map((p: any) => p.id)).toEqual([30, 10, 20]);

    const overCap = Array.from(
      { length: MAX_CATALOG_QUERY_IDS + 20 },
      (_, i) => i + 1,
    ).join(',');
    prisma.products.findMany.mockResolvedValueOnce([]);
    prisma.products.count.mockResolvedValueOnce(0);
    await service.getProducts({ ids: overCap, limit: 100 } as any);
    const lastWhere = prisma.products.findMany.mock.calls.at(-1)[0].where;
    expect(lastWhere.id.in).toHaveLength(MAX_CATALOG_QUERY_IDS);
    expect(lastWhere.id.in[0]).toBe(1);
    expect(lastWhere.id.in[MAX_CATALOG_QUERY_IDS - 1]).toBe(
      MAX_CATALOG_QUERY_IDS,
    );
  });
});

describe('CatalogQueryDto y paridad precio vista previa == público', () => {
  it('rechaza include_variants fuera de true/false y más ids que el tope; acepta valores válidos', async () => {
    const valid = plainToInstance(CatalogQueryDto, {
      include_variants: 'true',
      ids: Array.from({ length: MAX_CATALOG_QUERY_IDS }, (_, i) => i + 1).join(
        ',',
      ),
    });
    expect(await validate(valid)).toEqual([]);

    const validFalse = plainToInstance(CatalogQueryDto, {
      include_variants: 'false',
    });
    expect(await validate(validFalse)).toEqual([]);

    const badVariants = plainToInstance(CatalogQueryDto, {
      include_variants: 'si',
    });
    const variantErrors = await validate(badVariants);
    expect(variantErrors.some((e) => e.property === 'include_variants')).toBe(
      true,
    );

    const badNumericBool = plainToInstance(CatalogQueryDto, {
      include_variants: '1',
    });
    expect(
      (await validate(badNumericBool)).some(
        (e) => e.property === 'include_variants',
      ),
    ).toBe(true);

    const tooManyIds = plainToInstance(CatalogQueryDto, {
      ids: Array.from(
        { length: MAX_CATALOG_QUERY_IDS + 1 },
        (_, i) => i + 1,
      ).join(','),
    });
    const idsErrors = await validate(tooManyIds);
    expect(idsErrors.some((e) => e.property === 'ids')).toBe(true);
  });

  it('el precio y las variantes en vista previa coinciden con CatalogService (impuestos, presentación por defecto y promoción)', async () => {
    const storefrontPrice = new StorefrontPriceService(
      new PriceResolverService(),
    );
    const defaultTier = {
      id: 7,
      name: 'Caja x6',
      discount_percentage: 0,
      adjustment_type: 'fixed_price',
      adjustment_value: null,
      amount_scope: 'package',
      is_package_unit: true,
      units_per_package: 6,
    };
    const productRow = {
      id: 42,
      name: 'Aceite esencial',
      slug: 'aceite-esencial',
      description: null,
      base_price: '20000.00',
      sale_price: null,
      is_on_sale: false,
      is_featured: false,
      sku: 'AE-42',
      stock_quantity: 12,
      track_inventory: false,
      product_images: [{ id: 1, image_url: 'img/ae.jpg', is_main: true }],
      brands: null,
      product_categories: [{ category_id: 5, categories: { id: 5, name: 'Spa', slug: 'spa' } }],
      product_tax_assignments: [
        {
          is_inclusive: false,
          tax_categories: {
            is_inclusive: false,
            tax_rates: [{ rate: '0.19', is_inclusive: false }],
          },
        },
      ],
      stock_levels: [],
      product_variants: [
        {
          id: 420,
          name: '30 ml',
          sku: 'AE-30',
          price_override: '22000.00',
          is_on_sale: false,
          sale_price: null,
          product_images: null,
          stock_levels: [],
        },
      ],
      _count: { product_variants: 1 },
      product_type: 'physical',
      requires_booking: false,
    };

    const promoMap = new Map([
      [
        42,
        {
          id: 9,
          name: 'Promo 10%',
          type: 'percentage' as const,
          scope: 'product' as const,
          discount_percentage: 10,
          promotional_price: 96390,
          badge_label: '-10% OFF',
          priority: 1,
        },
      ],
    ]);

    const prismaMock = {
      // QUI-432: no combos (sold-out combo filter).
      withoutScope: jest.fn(() => ({ products: { findMany: jest.fn().mockResolvedValue([]) } })),
      store_settings: { findFirst: jest.fn().mockResolvedValue({ settings: {} }) },
      products: {
        findMany: jest.fn().mockResolvedValue([productRow]),
        count: jest.fn().mockResolvedValue(1),
      },
      product_price_tier_assignments: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ product_id: 42, price_tier_id: 7, price_tier: defaultTier }]),
      },
      product_price_tier_overrides: {
        findMany: jest.fn().mockResolvedValue([
          {
            product_id: 42,
            price_tier_id: 7,
            variant_id: null,
            override_price: '90000.00',
            override_units_per_package: 6,
          },
        ]),
      },
    };
    const promotionEngine = {
      findActiveAutoPromotionsForProducts: jest.fn().mockResolvedValue(promoMap),
    };
    const s3 = {
      signUrl: jest.fn(async (k?: string) => (k ? `signed:${k}` : null)),
      signThumbnailUrl: jest.fn(async (k?: string) => (k ? `thumb:${k}` : null)),
    };

    const storeSpy = jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
    try {
      const moduleRef = await Test.createTestingModule({
        providers: [
          CatalogService,
          { provide: EcommercePrismaService, useValue: prismaMock },
          { provide: StorePrismaService, useValue: prismaMock },
          { provide: S3Service, useValue: s3 },
          PriceResolverService,
          StorefrontPriceService,
          { provide: PromotionEngineService, useValue: promotionEngine },
          {
            provide: MenuAvailabilityCheckerService,
            useValue: { getAvailabilityMap: jest.fn().mockResolvedValue(new Map()) },
          },
          { provide: CACHE_MANAGER, useValue: { get: jest.fn(), set: jest.fn() } },
          {
            provide: PosSearchPathService,
            useValue: { isKillSwitchOn: jest.fn().mockReturnValue(false) },
          },
        ],
      }).compile();

      const catalogService = moduleRef.get(CatalogService);
      const publicRes = await catalogService.getProducts({
        ids: '42',
        include_variants: 'true',
      } as any);
      const publicCard = publicRes.data[0];

      const { cardsById } = await resolvePreviewProductCards(
        [productRow as any],
        {
          prisma: prismaMock,
          s3: s3 as any,
          storefrontPrice,
          promotionEngine: promotionEngine as any,
        },
      );
      const previewCard = cardsById.get(42)!;

      // 90.000 * 1.19 = 107.100 antes de promo; con promo plana: 96.390.
      expect(publicCard.final_price).toBe(107100);
      expect(publicCard.active_promotion?.promotional_price).toBe(96390);
      expect(previewCard.final_price).toBe(publicCard.active_promotion?.promotional_price);
      expect(previewCard.regular_final_price).toBe(publicCard.final_price);
      // Con presentación por defecto, ninguno expone variantes.
      expect(publicCard.variants).toEqual([]);
      expect(previewCard.variants).toEqual([]);
    } finally {
      storeSpy.mockRestore();
    }
  });
});

describe('CatalogService carta pública — agotado por existencia (QUI-1290)', () => {
  const dish = (extra: object = {}) => ({
    id: 1, name: 'Torta', slug: 'torta', base_price: 8000, sale_price: null, is_on_sale: false,
    product_tax_assignments: [], is_combo: false, is_sellable: true, is_ingredient: false,
    usage_nature: 'sale', state: 'active', available_for_ecommerce: true, lodging_unit_type: null,
    product_images: [], _count: { product_variants: 0 }, product_type: 'physical',
    track_inventory: true, is_batch_produced: false, stock_levels: [], product_variants: [],
    ...extra,
  });
  const level = (quantity_available: number, product_variant_id: number | null = null) => ({
    product_variant_id, quantity_available,
  });
  const variant = (quantity: number, track_inventory_override: boolean | null = null) => ({
    track_inventory_override, stock_levels: [{ quantity_available: quantity }],
  });

  async function publicItems(products: object[], inventory: object = {}) {
    const menusFindMany = jest.fn().mockResolvedValue([
      {
        id: 1, name: 'Carta', is_active: true, availability_windows: [],
        sections: [{
          id: 1, name: 'Platos', sort_order: 0, availability_windows: [],
          items: products.map((product, i) => ({ id: i + 1, product_id: i + 1, sort_order: i, product })),
        }],
      },
    ]);
    const prisma = {
      stores: {
        findUnique: jest.fn().mockResolvedValue({
          industries: ['restaurant'],
          store_settings: { settings: { inventory } },
        }),
      },
    };
    const checker = {
      getDateInTimezone: () => ({ day: 1, hours: 12, minutes: 0 }),
      isWindowActive: () => true,
    };
    const price = { resolvePrice: () => ({ unitBasePrice: 8000, unitPriceWithTax: 8000 }) };
    const service = new CatalogService(
      prisma as any, { menus: { findMany: menusFindMany } } as any,
      { signUrl: jest.fn(async (k?: string) => (k ? `full:${k}` : undefined)), signThumbnailUrl: jest.fn(async (k?: string) => (k ? `thumb:${k}` : null)) } as any, price as any, new StorefrontPriceService(price as any),
      {} as any, checker as any, {} as any, {} as any,
    );
    const spy = jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
    try {
      const { menus } = await service.getPublicMenus();
      // Una sola consulta de carta, sin importar cuántos platos tenga.
      expect(menusFindMany).toHaveBeenCalledTimes(1);
      return menus[0].sections[0].items as any[];
    } finally {
      spy.mockRestore();
    }
  }
  const soldOut = async (products: object[], inventory: object = {}) =>
    (await publicItems(products, inventory)).map((item) => item.is_sold_out);

  it('cada plato trae la foto de siempre y, aparte, su miniatura', async () => {
    const [withPhoto, withoutPhoto] = await publicItems([
      dish({ product_images: [{ image_url: 'tienda/torta.webp' }] }),
      dish(),
    ]);
    expect(withPhoto.product.image_url).toBe('full:tienda/torta.webp');
    expect(withPhoto.product.thumbnail_url).toBe('thumb:tienda/torta.webp');
    expect(withoutPhoto.product.image_url).toBeNull();
    expect(withoutPhoto.product.thumbnail_url).toBeNull();
  });

  it('sin existencia sale agotado; con existencia no', async () => {
    expect(
      await soldOut([
        dish(),
        dish({ stock_levels: [level(0)] }),
        dish({ stock_levels: [level(0), level(2)] }),
        dish({ is_sellable: false, stock_levels: [level(5)] }),
      ]),
    ).toEqual([true, true, false, true]);
  });

  it('nunca marca lo que no depende de su propia existencia', async () => {
    expect(
      await soldOut([
        dish({ track_inventory: false }),
        dish({ product_type: 'prepared' }),
        dish({ product_type: 'service' }),
        dish({ is_combo: true }),
        dish({ is_batch_produced: true }),
      ]),
    ).toEqual([false, false, false, false, false]);
  });

  it('con variantes solo si ninguna se puede comprar', async () => {
    expect(
      await soldOut([
        dish({ product_variants: [variant(0), variant(3)] }),
        dish({ product_variants: [variant(0), variant(0, false)] }),
        dish({ product_variants: [variant(0), variant(0)] }),
      ]),
    ).toEqual([false, false, true]);
  });

  it('tienda que permite vender sin existencia: no marca agotado', async () => {
    expect(await soldOut([dish()], { allow_negative_stock: true })).toEqual([false]);
  });
});
