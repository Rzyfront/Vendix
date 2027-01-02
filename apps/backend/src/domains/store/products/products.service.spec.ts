import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
// The products domain throws typed VendixHttpException (PROD_*): the HTTP status
// travels in the error code, not the exception class.
import { VendixHttpException } from '../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../common/errors/error-codes';
import { ProductsService, MAX_PRODUCT_IDS } from './products.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { ProductVariantService } from './services/product-variant.service';
import { RequestContextService } from '@common/context/request-context.service';
import { InventoryIntegrationService } from '../inventory/shared/services/inventory-integration.service';
import { LocationsService } from '../inventory/locations/locations.service';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { S3Service } from '@common/services/s3.service';
import { QrService } from '@common/services/qr.service';
import { RemoteImageService } from '@common/services/remote-image.service';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { AIEngineService } from '../../../ai-engine/ai-engine.service';
import { PromotionEngineService } from '../promotions/promotion-engine/promotion-engine.service';
import { SettingsService } from '../settings/settings.service';
import { AutoEntryService } from '../accounting/auto-entries/auto-entry.service';
import { InventoryAdjustmentsService } from '../inventory/adjustments/inventory-adjustments.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { PosSearchPathService } from '../settings/pos-smart-search/pos-search-path.service';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import {
  CreateProductDto,
  UpdateProductDto,
  CreateProductVariantDto,
  UpdateProductVariantDto,
  ProductImageDto,
  ProductQueryDto,
  ProductState,
  StockByLocationDto,
} from './dto';

describe('ProductsService', () => {

  // RequestContextService is consumed STATICALLY (RequestContextService.getContext()),
  // so registering it as a Nest provider has no effect — the static must be spied.
  // Without it every write dies on STORE_CONTEXT_001 before reaching its rule.
  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 1, user_id: 1 } as any);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(1);
    jest
      .spyOn(RequestContextService, 'getOrganizationId')
      .mockReturnValue(1 as any);
    // QUI-727 — default sin roles: el dinero viaja (los tests de cocina lo
    // reprograman a ['kitchen'] por caso).
    jest.spyOn(RequestContextService, 'getRoles').mockReturnValue([]);
  });
  let service: ProductsService;
  let prismaService: StorePrismaService;
  let variantService: ProductVariantService;

  const mockPrismaService = {
    lodging_unit_types: { findFirst: jest.fn() },
    service_station_services: { findMany: jest.fn().mockResolvedValue([]) },
    service_stations: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    products: {
      create: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
    },
    product_variants: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    product_images: {
      create: jest.fn(),
      delete: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
      createMany: jest.fn(),
      count: jest.fn(),
    },
    product_categories: {
      createMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    product_tax_assignments: {
      createMany: jest.fn(),
      deleteMany: jest.fn(),
      // C3 (Parte C): update lee las asignaciones actuales antes del validador.
      findMany: jest.fn().mockResolvedValue([]),
    },
    stock_levels: {
      createMany: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    // D.8 — la fila de auditoría del archivado se escribe DENTRO de la misma
    // transacción que el castigo y el cambio de estado: si falla, no hay
    // archivado. Por eso el modelo tiene que existir en el doble.
    audit_logs: {
      create: jest.fn(),
    },
    inventory_locations: {
      findMany: jest.fn(),
    },
    categories: {
      findUnique: jest.fn(),
      count: jest.fn(),
    },
    brands: {
      findUnique: jest.fn(),
      count: jest.fn(),
    },
    tax_categories: {
      findMany: jest.fn(),
    },
    domain_settings: {
      findFirst: jest.fn(),
    },
    store_settings: {
      findFirst: jest.fn(),
    },
    stores: {
      findUnique: jest.fn(),
    },
    manufacturing_plants: { findFirst: jest.fn() },
    // QUI-1006 — sesión abierta del cajero bajo "Bodega de la caja".
    cash_register_sessions: {
      findFirst: jest.fn(),
    },
    // S13: por defecto la tienda tiene recetas activas (comportamiento previo).
    recipes: {
      findFirst: jest.fn().mockResolvedValue({ id: 1 }),
    },
    // Modelos que `ProductsService` toca en los caminos de escritura y que la
    // fixture original no declaraba (el suite fallaba con
    // "Cannot read properties of undefined").
    stock_reservations: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    units_of_measure: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    promotion_products: {
      findMany: jest.fn(),
      createMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    product_price_tier_assignments: {
      findFirst: jest.fn(),
      createMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    // QUI-978 — syncProductSaleUoms corre dentro del $transaction de
    // create/update (también para neutralizar insumos puros).
    product_sale_uoms: {
      findMany: jest.fn().mockResolvedValue([]),
      createMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    order_items: {
      updateMany: jest.fn(),
    },
    invoice_items: {
      updateMany: jest.fn(),
    },
    quotation_items: {
      updateMany: jest.fn(),
    },
    layaway_items: {
      updateMany: jest.fn(),
    },
    dispatch_note_items: {
      updateMany: jest.fn(),
    },
    inventory_adjustments: {
      updateMany: jest.fn(),
    },
    inventory_transactions: {
      updateMany: jest.fn(),
    },
    $transaction: jest.fn(),
    // `addImage` locks the product row to serialize concurrent additions.
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(0),
  };

  const mockVariantService = {
    // ProductVariantService exposes *Variant-suffixed methods; the bare
    // create/update/remove names below are legacy and never called.
    createVariant: jest.fn(),
    updateVariant: jest.fn(),
    removeVariant: jest.fn(),
    findByProductId: jest.fn(),
    checkSkuAvailability: jest.fn(),
  };

  const mockInventoryIntegrationService = {
    // Add any methods used by ProductsService
  };

  const mockLocationsService = {
    getDefaultLocation: jest.fn(),
  };

  const mockStockLevelManager = {
    updateStock: jest.fn(),
    initializeStockLevelsForProduct: jest.fn(),
    enforceStockLevelsMode: jest.fn(),
  };

  const mockEventEmitter = {
    emit: jest.fn(),
  };

  const mockS3Service = {
    signUrl: jest.fn((url) => Promise.resolve(url)),
    getPresignedUrl: jest.fn((url) => Promise.resolve(url)),
    uploadBase64: jest.fn(),
    deleteFile: jest.fn(),
  };

  const mockQrService = {
    generateDataUrl: jest.fn((content) =>
      Promise.resolve(
        `data:image/png;base64,${Buffer.from(content).toString('base64')}`,
      ),
    ),
  };

  const mockRemoteImageService = {
    fetchPreview: jest.fn(),
  };

  const mockS3PathHelper = {
    buildProductPath: jest.fn(
      () => 'organizations/org-1/stores/store-1/products',
    ),
  };

  const mockAIEngineService = {
    run: jest.fn(),
  };

  const mockPromotionEngineService = {
    findActiveAutoPromotionsForProducts: jest.fn().mockResolvedValue(new Map()),
    // Una promoción vigente cualquiera: sin ninguna el listado no las cruza.
    loadActiveAutoPromotions: jest.fn().mockResolvedValue([{ id: 1 }]),
  };

  const mockSettingsService = {
    getFiscalData: jest.fn().mockResolvedValue(null),
  };

  /**
   * `ProductsService.create/update` valida la subcuenta PUC del producto contra
   * `chart_of_accounts` antes de escribirla. El doble APRUEBA: si devolviera
   * `undefined` desde un `{}` el servicio reventaría con «is not a function», y
   * si rechazara, todos los casos de creación fallarían por una razón que estos
   * tests no están probando. La validación de la cuenta tiene sus propios casos
   * en `auto-entry.service.spec.ts`.
   */
  const mockAutoEntryService = {
    validateProductAccountCodes: jest.fn().mockResolvedValue(undefined),
  };

  // D.4 — el castigo de inventario del archivado. `createAdjustmentInTransaction`
  // es la primitiva que `remove()` invoca DENTRO de su propia transacción; la
  // emisión del evento contable queda fuera, ya commiteada.
  const mockInventoryAdjustments = {
    createAdjustmentInTransaction: jest.fn(),
    emitInventoryAdjusted: jest.fn(),
    // Flujos P1.3: no flow governs the write-off unless a test says so.
    requestAdjustmentApprovals: jest.fn(async (items: unknown[]) =>
      items.map(() => ({ status: 'free' })),
    ),
  };

  // D.4 — SOLO LECTURA: el detector de existencias fuera del alcance de la
  // tienda (bodega central de la organización u otra tienda). Por defecto no
  // ve nada, que es el caso sano.
  const mockGlobalPrisma = {
    stock_levels: {
      findMany: jest.fn().mockResolvedValue([]),
    },
  };

  // B.3 — el @Optional() de `searchPath` ya no es la única red: el harness
  // provee el servicio mockeado (default legacy) y cada test smart lo programa.
  const mockSearchPath = {
    resolveSearchPathFor: jest.fn(),
    isKillSwitchOn: jest.fn().mockReturnValue(false),
  };

  // B.3 — extraído a const para poder programar hits/miss per-store.
  const mockCacheManager = {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn(),
    del: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
        {
          provide: StorePrismaService,
          useValue: mockPrismaService,
        },
        {
          provide: ProductVariantService,
          useValue: mockVariantService,
        },
        {
          provide: RequestContextService,
          useValue: {
            getContext: jest.fn().mockReturnValue({
              organization_id: 1,
              store_id: 1,
              user_id: 1,
              is_super_admin: false,
              is_owner: true,
            }),
          },
        },
        {
          provide: InventoryIntegrationService,
          useValue: mockInventoryIntegrationService,
        },
        {
          provide: LocationsService,
          useValue: mockLocationsService,
        },
        {
          provide: StockLevelManager,
          useValue: mockStockLevelManager,
        },
        {
          provide: EventEmitter2,
          useValue: mockEventEmitter,
        },
        {
          provide: S3Service,
          useValue: mockS3Service,
        },
        {
          provide: QrService,
          useValue: mockQrService,
        },
        {
          provide: RemoteImageService,
          useValue: mockRemoteImageService,
        },
        {
          provide: S3PathHelper,
          useValue: mockS3PathHelper,
        },
        {
          provide: AIEngineService,
          useValue: mockAIEngineService,
        },
        {
          provide: PromotionEngineService,
          useValue: mockPromotionEngineService,
        },
        {
          provide: SettingsService,
          useValue: mockSettingsService,
        },
        {
          provide: AutoEntryService,
          useValue: mockAutoEntryService,
        },
        {
          provide: InventoryAdjustmentsService,
          useValue: mockInventoryAdjustments,
        },
        {
          provide: GlobalPrismaService,
          useValue: mockGlobalPrisma,
        },
        // El ranking de más vendidos del POS se cachea 24h por tienda
        // (products.service.ts:237); sin este doble, Nest no resuelve
        // CACHE_MANAGER y el módulo de prueba muere antes de "should be
        // defined". Mismo patrón que organizations.service.spec.ts.
        {
          provide: CACHE_MANAGER,
          useValue: mockCacheManager,
        },
        // B.3 — cutover mockeado (default legacy en el beforeEach).
        {
          provide: PosSearchPathService,
          useValue: mockSearchPath,
        },
      ],
    }).compile();

    service = module.get<ProductsService>(ProductsService);
    prismaService = module.get<StorePrismaService>(StorePrismaService);
    variantService = module.get<ProductVariantService>(ProductVariantService);
    mockPrismaService.store_settings.findFirst.mockResolvedValue({
      settings: { inventory: { low_stock_threshold: 10 } },
    });
    // `products.findFirst` serves three roles: the duplicate-name guard, the
    // duplicate-SKU guard and every scoped read. Its default has to be "nothing
    // found" — `jest.clearAllMocks()` wipes call history but keeps the
    // implementation, so a row left behind by one test makes the next `create`
    // die on PROD_DUP_001 in a completely unrelated describe.
    mockPrismaService.products.findFirst.mockResolvedValue(null);
    // D.4 — `buildArchiveWriteOffPlans` lee `stock_levels` para saber QUÉ se va
    // a destruir. Sin default, el doble devuelve `undefined` y el plan revienta
    // antes de llegar a la regla que el test quiere probar.
    mockPrismaService.stock_levels.findMany.mockResolvedValue([]);
    mockGlobalPrisma.stock_levels.findMany.mockResolvedValue([]);
    // B.3 — default legacy: sin programar, el harness resuelve legacy (mismo
    // comportamiento que cuando el provider no existía).
    mockSearchPath.resolveSearchPathFor.mockResolvedValue({
      path: 'legacy',
      trigramCapable: false,
      killSwitch: false,
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('create', () => {
    const createProductDto: CreateProductDto = {
      name: 'Test Product',
      base_price: 99.99,
      sku: 'TEST-001',
      description: 'Test product description',
      store_id: 1,
    };

    // QUI-1097: un producto nunca nace archivado (eliminado).
    it('rechaza crear un producto archivado con PROD_ARCHIVE_VIA_DELETE_001', async () => {
      await expect(
        service.create({
          ...createProductDto,
          state: ProductState.ARCHIVED,
        } as CreateProductDto),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          error_code: 'PROD_ARCHIVE_VIA_DELETE_001',
        }),
      });
      expect(mockPrismaService.products.create).not.toHaveBeenCalled();
    });

    it('should create a product successfully', async () => {
      const expectedProduct = {
        id: 1,
        ...createProductDto,
        state: ProductState.ACTIVE,
        slug: 'test-product',
        created_at: new Date(),
        updated_at: new Date(),
        stores: {
          id: 1,
          name: 'Test Store',
          slug: 'test-store',
          organization_id: 1,
        },
        brands: null,
        product_categories: [],
        product_tax_assignments: [],
        product_images: [],
        product_variants: [],
        reviews: [],
        stock_levels: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
        stock_quantity: 0,
        total_stock_available: 0,
        total_stock_reserved: 0,
        stock_by_location: [],
      };

      mockPrismaService.products.create.mockResolvedValue(expectedProduct);
      mockPrismaService.products.findUnique.mockResolvedValue(expectedProduct);
      mockPrismaService.$transaction.mockImplementation((callback) => {
        return callback(mockPrismaService);
      });

      const result = await service.create(createProductDto);

      expect(result).toBeDefined();
      expect(mockPrismaService.products.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          name: createProductDto.name,
          base_price: createProductDto.base_price,
          sku: createProductDto.sku,
          description: createProductDto.description,
          store_id: createProductDto.store_id,
        }),
      });
    });

    it.each([
      ['supply', true],
      ['internal_use', false],
    ])(
      'naturaleza %s: se guarda sin precio de venta, nunca vendible ni publicada',
      async (nature, expectedIngredient) => {
        const created = {
          id: 2,
          name: 'Toalla',
          slug: 'toalla',
          store_id: 1,
          state: ProductState.ACTIVE,
          product_categories: [],
          product_tax_assignments: [],
          product_images: [],
          product_variants: [],
          reviews: [],
          stock_levels: [],
          _count: { product_variants: 0, product_images: 0, reviews: 0 },
        };
        mockPrismaService.products.create.mockResolvedValue(created);
        mockPrismaService.products.findUnique.mockResolvedValue(created);
        mockPrismaService.$transaction.mockImplementation((callback) =>
          callback(mockPrismaService),
        );

        await service.create({
          name: 'Toalla',
          base_price: 0,
          usage_nature: nature,
          is_sellable: true,
          available_for_ecommerce: true,
          is_featured: true,
        } as CreateProductDto);

        expect(mockPrismaService.products.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            usage_nature: nature,
            is_sellable: false,
            is_ingredient: expectedIngredient,
            available_for_ecommerce: false,
            is_featured: false,
          }),
        });
      },
    );

    it('should default state to active when caller does not pass one', async () => {
      // FIX — el schema Prisma tiene `@default(active)` (cambiado desde
      // `@default(inactive)` en la migración 20260910200000), pero además el
      // servicio lo fuerza explícitamente para defense in depth: cualquier
      // path que cree productos sin especificar state (CSV import, seed
      // script, mobile) debe terminar con state='active' para que aparezca
      // en el filtro default del listado admin.
      const expectedProduct = {
        id: 1,
        ...createProductDto,
        state: ProductState.ACTIVE,
        slug: 'test-product',
        created_at: new Date(),
        updated_at: new Date(),
        stores: {
          id: 1,
          name: 'Test Store',
          slug: 'test-store',
          organization_id: 1,
        },
        brands: null,
        product_categories: [],
        product_tax_assignments: [],
        product_images: [],
        product_variants: [],
        reviews: [],
        stock_levels: [],
        product_price_tier_assignments: [],
      };

      mockPrismaService.products.create.mockResolvedValue(expectedProduct);

      await service.create(createProductDto as CreateProductDto);

      expect(mockPrismaService.products.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          state: ProductState.ACTIVE,
        }),
      });
    });

    it('should generate slug automatically if not provided', async () => {
      const productWithoutSlug = {
        ...createProductDto,
      };

      delete productWithoutSlug.sku;

      const expectedProduct = {
        id: 1,
        ...productWithoutSlug,
        state: ProductState.ACTIVE,
        slug: 'test-product',
        stores: {
          id: 1,
          name: 'Test Store',
          slug: 'test-store',
          organization_id: 1,
        },
        brands: null,
        product_categories: [],
        product_tax_assignments: [],
        product_images: [],
        product_variants: [],
        reviews: [],
        stock_levels: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
        stock_quantity: 0,
        total_stock_available: 0,
        total_stock_reserved: 0,
        stock_by_location: [],
      };

      mockPrismaService.products.create.mockResolvedValue(expectedProduct);
      mockPrismaService.products.findUnique.mockResolvedValue(expectedProduct);
      mockPrismaService.$transaction.mockImplementation((callback) => {
        return callback(mockPrismaService);
      });

      const result: any = await service.create(productWithoutSlug);

      expect(result).toBeDefined();
      expect(result.slug).toBeDefined();
    });

    it('should throw error if SKU already exists', async () => {
      mockPrismaService.products.findFirst.mockResolvedValue({ id: 1 });
      mockPrismaService.$transaction.mockImplementation((callback) => {
        return callback(mockPrismaService);
      });

      await expect(service.create(createProductDto)).rejects.toThrow(
        VendixHttpException,
      );
    });

    it('should handle product with categories and tax assignments', async () => {
      const productWithCategories: CreateProductDto = {
        ...createProductDto,
        category_ids: [1, 2],
        tax_category_ids: [3, 4],
      };

      const expectedProduct = {
        id: 1,
        ...productWithCategories,
        state: ProductState.ACTIVE,
        stock_levels: [],
        product_variants: [],
        product_images: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };

      mockPrismaService.products.create.mockResolvedValue(expectedProduct);
      mockPrismaService.products.findUnique.mockResolvedValue(expectedProduct);
      // Existence pre-check for the tax categories: create() compares the rows
      // it found against the requested ids and names the missing ones, so an
      // unmocked findMany makes it fail on `.length` of undefined before ever
      // reaching product_tax_assignments.createMany.
      // P1-4: tipos distintos y compatibles (INC + IBUA; C3 Parte C: el ICA
      // ya no se asigna a productos nuevos). Dos categorías sin
      // tipo contarían ambas como IVA y el create las rechazaría. (INC y no
      // IVA: el doble no configura fiscal_data y el gate F4 bloquearía IVA.)
      mockPrismaService.tax_categories.findMany.mockResolvedValue([
        { id: 3, tax_type: 'inc', tax_rates: [{ store_id: 1 }] },
        { id: 4, tax_type: 'ibua', tax_rates: [{ store_id: null }] },
      ]);
      mockPrismaService.$transaction.mockImplementation((callback) => {
        return callback(mockPrismaService);
      });

      await service.create(productWithCategories);

      expect(
        mockPrismaService.product_categories.createMany,
      ).toHaveBeenCalledWith({
        data: [
          { category_id: 1, product_id: 1 },
          { category_id: 2, product_id: 1 },
        ],
      });

      expect(
        mockPrismaService.product_tax_assignments.createMany,
      ).toHaveBeenCalledWith({
        data: [
          { tax_category_id: 3, product_id: 1 },
          { tax_category_id: 4, product_id: 1 },
        ],
      });
    });
  });

  describe('dónde se produce (production_site)', () => {
    const apply = (dto: any, existing?: any) =>
      (service as any).applyProductionSite(dto, 1, existing);
    const industries = (list: string[]) =>
      (mockPrismaService.stores.findUnique as jest.Mock).mockResolvedValue({ industries: list });

    afterEach(() => {
      (mockPrismaService.stores.findUnique as jest.Mock).mockReset();
      (mockPrismaService.manufacturing_plants.findFirst as jest.Mock).mockReset();
    });

    it('restaurante + manufactura: un producto por lote sin dónde se produce se rechaza', async () => {
      industries(['restaurant', 'manufacturing']);
      await expect(apply({ is_batch_produced: true })).rejects.toMatchObject({
        errorCode: 'PRODUCTION_SITE_REQUIRED',
      });
      await expect(
        apply({ is_batch_produced: true, production_site: 'kitchen' }),
      ).resolves.toMatchObject({ production_site: 'kitchen', production_plant_id: null });
    });

    it('solo manufactura o solo restaurante: no es obligatorio (la industria decide)', async () => {
      industries(['manufacturing']);
      await expect(apply({ is_batch_produced: true })).resolves.toEqual({ is_batch_produced: true });
      industries(['restaurant']);
      await expect(apply({ is_batch_produced: true })).resolves.toEqual({ is_batch_produced: true });
    });

    it('editar precio o nombre de un producto existente sin el campo nunca se bloquea', async () => {
      industries(['restaurant', 'manufacturing']);
      const dto = { base_price: 10 };
      await expect(
        apply(dto, { is_batch_produced: true, production_site: null }),
      ).resolves.toBe(dto);
      expect(mockPrismaService.stores.findUnique).not.toHaveBeenCalled();
    });

    it('la planta concreta debe ser de la tienda; fuera de Planta se limpia', async () => {
      (mockPrismaService.manufacturing_plants.findFirst as jest.Mock).mockResolvedValue(null);
      await expect(
        apply({ production_site: 'plant', production_plant_id: 99 }),
      ).rejects.toMatchObject({ errorCode: 'PRODUCTION_SITE_PLANT_INVALID' });
      expect(mockPrismaService.manufacturing_plants.findFirst).toHaveBeenCalledWith({
        where: { id: 99, store_id: 1 },
        select: { id: true },
      });

      (mockPrismaService.manufacturing_plants.findFirst as jest.Mock).mockResolvedValue({ id: 4 });
      await expect(
        apply({ production_site: 'plant', production_plant_id: 4 }),
      ).resolves.toMatchObject({ production_plant_id: 4 });
      await expect(
        apply({ production_site: 'kitchen', production_plant_id: 4 }),
      ).resolves.toMatchObject({ production_plant_id: null });
    });

    it('QUI-1532: guardar un producto de cocina no le quita la planta; cambiarlo a cocina sí', async () => {
      industries(['restaurant', 'manufacturing']);
      const dto = { is_batch_produced: true, production_site: 'kitchen' };
      expect(await apply(dto, dto)).not.toHaveProperty('production_plant_id');
      expect(await apply(dto, { ...dto, production_site: 'plant' })).toMatchObject({
        production_plant_id: null,
      });
    });
  });

  describe('alquiler de estación — rental_pricing_mode (S2, T15)', () => {
    const rentalDto = (over: Record<string, unknown> = {}) =>
      ({
        name: 'Alquiler cava',
        base_price: 100000,
        sku: 'ALQ-001',
        store_id: 1,
        product_type: 'service',
        requires_station: true,
        service_duration_minutes: 240,
        service_duration_unit: 'hour',
        rental_pricing_mode: 'station_rate',
        ...over,
      }) as unknown as CreateProductDto;

    it('create persiste la unidad y el modo en un servicio con estación', async () => {
      const row = { id: 9, store_id: 1, state: ProductState.ACTIVE, stock_levels: [], product_variants: [], product_images: [], _count: {} };
      mockPrismaService.products.create.mockResolvedValue(row);
      mockPrismaService.products.findUnique.mockResolvedValue(row);
      mockPrismaService.$transaction.mockImplementation((callback) => callback(mockPrismaService));

      await service.create(rentalDto());

      expect(mockPrismaService.products.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          service_duration_minutes: 240,
          service_duration_unit: 'hour',
          rental_pricing_mode: 'station_rate',
        }),
      });
    });

    it('create rechaza el modo de alquiler en un servicio sin estación', async () => {
      await expect(service.create(rentalDto({ requires_station: false }))).rejects.toThrow(
        'El modo de precio del alquiler solo aplica a servicios que requieren estación',
      );
      expect(mockPrismaService.products.create).not.toHaveBeenCalled();
    });

    it('create rechaza el modo de alquiler en un producto físico', async () => {
      await expect(
        service.create(rentalDto({ product_type: 'physical', requires_station: false })),
      ).rejects.toThrow('El modo de precio del alquiler solo aplica a servicios que requieren estación');
    });

    it('update rechaza fijar el modo si el producto existente no requiere estación', async () => {
      mockPrismaService.products.findFirst.mockResolvedValue({
        id: 1, store_id: 1, state: ProductState.ACTIVE, product_type: 'service', requires_station: false,
      });
      await expect(service.update(1, { rental_pricing_mode: 'fixed_price' } as UpdateProductDto)).rejects.toThrow(
        'El modo de precio del alquiler solo aplica a servicios que requieren estación',
      );
      expect(mockPrismaService.products.update).not.toHaveBeenCalled();
    });

    it('update deja pasar el modo cuando el producto existente ya requiere estación', async () => {
      const existing = {
        id: 1, store_id: 1, state: ProductState.ACTIVE, product_type: 'service', requires_station: true,
        stock_levels: [], product_variants: [], product_images: [], _count: {},
      };
      mockPrismaService.products.findFirst.mockResolvedValue(existing);
      mockPrismaService.$transaction.mockImplementation((callback) => callback(mockPrismaService));
      mockPrismaService.products.update.mockResolvedValue(existing);

      await service.update(1, { rental_pricing_mode: 'fixed_price' } as UpdateProductDto);

      expect(mockPrismaService.products.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: expect.objectContaining({ rental_pricing_mode: 'fixed_price' }),
      });
    });

    it('update permite limpiar el modo (null) sin exigir estación', async () => {
      const existing = {
        id: 1, store_id: 1, state: ProductState.ACTIVE, product_type: 'physical', requires_station: false,
        stock_levels: [], product_variants: [], product_images: [], _count: {},
      };
      mockPrismaService.products.findFirst.mockResolvedValue(existing);
      mockPrismaService.$transaction.mockImplementation((callback) => callback(mockPrismaService));
      mockPrismaService.products.update.mockResolvedValue(existing);

      await expect(service.update(1, { rental_pricing_mode: null } as UpdateProductDto)).resolves.toBeDefined();
    });
  });

  describe('alquiler por tarifa de estación — modo de reserva y múltiplo del bloque (S7-b, S7-f)', () => {
    const rentalDto = (over: Record<string, unknown> = {}) =>
      ({
        name: 'Alquiler cava',
        base_price: 100000,
        sku: 'ALQ-002',
        store_id: 1,
        product_type: 'service',
        requires_station: true,
        service_duration_minutes: 60,
        rental_pricing_mode: 'station_rate',
        ...over,
      }) as unknown as CreateProductDto;

    const primeCreate = () => {
      const row = { id: 9, store_id: 1, state: ProductState.ACTIVE, stock_levels: [], product_variants: [], product_images: [], _count: {} };
      mockPrismaService.products.create.mockResolvedValue(row);
      mockPrismaService.products.findUnique.mockResolvedValue(row);
      mockPrismaService.$transaction.mockImplementation((callback) => callback(mockPrismaService));
    };

    const createdData = () => mockPrismaService.products.create.mock.calls[0][0].data;

    it('create station_rate sin booking_mode guarda free_booking', async () => {
      primeCreate();
      await service.create(rentalDto());
      expect(createdData().booking_mode).toBe('free_booking');
    });

    it('create station_rate con booking_mode explícito lo respeta', async () => {
      primeCreate();
      await service.create(rentalDto({ booking_mode: 'provider_required' }));
      expect(createdData().booking_mode).toBe('provider_required');
    });

    it('create de un servicio con estación que no es station_rate conserva el default de siempre', async () => {
      primeCreate();
      await service.create(rentalDto({ rental_pricing_mode: 'fixed_price' }));
      expect(createdData().booking_mode).toBeUndefined();
    });

    const existingStationService = (over: Record<string, unknown> = {}) => ({
      id: 1, store_id: 1, state: ProductState.ACTIVE, product_type: 'service', requires_station: true,
      rental_pricing_mode: null, service_duration_minutes: 60, booking_mode: 'provider_required',
      stock_levels: [], product_variants: [], product_images: [], _count: {},
      ...over,
    });
    const primeUpdate = (existing: Record<string, unknown>) => {
      mockPrismaService.products.findFirst.mockResolvedValue(existing);
      mockPrismaService.$transaction.mockImplementation((callback) => callback(mockPrismaService));
      mockPrismaService.products.update.mockResolvedValue(existing);
    };

    it('update que vuelve station_rate a un servicio sin booking_mode fija free_booking', async () => {
      primeUpdate(existingStationService());
      await service.update(1, { rental_pricing_mode: 'station_rate' } as UpdateProductDto);
      expect(mockPrismaService.products.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: expect.objectContaining({ booking_mode: 'free_booking' }),
      });
    });

    it('update con booking_mode explícito lo respeta', async () => {
      primeUpdate(existingStationService());
      await service.update(1, { rental_pricing_mode: 'station_rate', booking_mode: 'provider_required' } as UpdateProductDto);
      expect(mockPrismaService.products.update.mock.calls[0][0].data.booking_mode).toBe('provider_required');
    });

    it('update de otro campo no cambia el booking_mode ya guardado', async () => {
      primeUpdate(existingStationService({ rental_pricing_mode: 'station_rate' }));
      await service.update(1, { name: 'Nuevo nombre' } as UpdateProductDto);
      expect(mockPrismaService.products.update.mock.calls[0][0].data).not.toHaveProperty('booking_mode');
    });

    it('update rechaza una duración que no es múltiplo del bloque de una estación vinculada (STATION_017)', async () => {
      primeUpdate(existingStationService({ rental_pricing_mode: 'station_rate' }));
      mockPrismaService.service_station_services.findMany.mockResolvedValue([
        { station: { name: 'Sala 1', rental_block_minutes: 30 } },
      ]);
      await expect(
        service.update(1, { service_duration_minutes: 45 } as UpdateProductDto),
      ).rejects.toMatchObject({ errorCode: 'STATION_017' });
      expect(mockPrismaService.products.update).not.toHaveBeenCalled();
    });

    it('update acepta una duración múltiplo del bloque', async () => {
      primeUpdate(existingStationService({ rental_pricing_mode: 'station_rate' }));
      mockPrismaService.service_station_services.findMany.mockResolvedValue([
        { station: { name: 'Sala 1', rental_block_minutes: 30 } },
      ]);
      await service.update(1, { service_duration_minutes: 90 } as UpdateProductDto);
      expect(mockPrismaService.products.update).toHaveBeenCalled();
    });

    it('update que reenvía la misma duración y modo guardados no revalida el múltiplo (fila heredada)', async () => {
      primeUpdate(existingStationService({ rental_pricing_mode: 'station_rate', service_duration_minutes: 45 }));
      mockPrismaService.service_station_services.findMany.mockResolvedValue([
        { station: { name: 'Sala 1', rental_block_minutes: 30 } },
      ]);
      await service.update(1, {
        name: 'Nuevo nombre',
        service_duration_minutes: 45,
        rental_pricing_mode: 'station_rate',
      } as UpdateProductDto);
      expect(mockPrismaService.products.update).toHaveBeenCalled();
    });

    it('update de un servicio que no es station_rate no valida el múltiplo', async () => {
      primeUpdate(existingStationService({ rental_pricing_mode: 'fixed_price' }));
      mockPrismaService.service_station_services.findMany.mockResolvedValue([
        { station: { name: 'Sala 1', rental_block_minutes: 30 } },
      ]);
      await service.update(1, { service_duration_minutes: 45 } as UpdateProductDto);
      expect(mockPrismaService.products.update).toHaveBeenCalled();
    });
  });

  describe('QUI-1163 — un paquete nuevo cobra por persona por defecto', () => {
    const packageDto = (over: Record<string, unknown> = {}) =>
      ({
        name: 'Tour Cascadas',
        base_price: 85000,
        sku: 'TOUR-001',
        store_id: 1,
        product_type: 'service',
        service_pricing_type: 'package',
        service_duration_minutes: 480,
        ...over,
      }) as unknown as CreateProductDto;

    const primeCreate = () => {
      const row = { id: 9, store_id: 1, state: ProductState.ACTIVE, stock_levels: [], product_variants: [], product_images: [], _count: {} };
      mockPrismaService.products.create.mockResolvedValue(row);
      mockPrismaService.products.findUnique.mockResolvedValue(row);
      mockPrismaService.$transaction.mockImplementation((callback) => callback(mockPrismaService));
    };
    const createdData = () => mockPrismaService.products.create.mock.calls[0][0].data;

    const existingService = (over: Record<string, unknown> = {}) => ({
      id: 1, store_id: 1, state: ProductState.ACTIVE, product_type: 'service', requires_station: false,
      rental_pricing_mode: null, service_duration_minutes: 480, service_pricing_type: 'package',
      plan_price_mode: 'per_group', stock_levels: [], product_variants: [], product_images: [], _count: {},
      ...over,
    });
    const primeUpdate = (existing: Record<string, unknown>) => {
      mockPrismaService.products.findFirst.mockResolvedValue(existing);
      mockPrismaService.$transaction.mockImplementation((callback) => callback(mockPrismaService));
      mockPrismaService.products.update.mockResolvedValue(existing);
    };
    const updatedData = () => mockPrismaService.products.update.mock.calls[0][0].data;

    it('crear un paquete sin modo de cobro lo guarda por persona', async () => {
      primeCreate();
      await service.create(packageDto());
      expect(createdData().plan_price_mode).toBe('per_person');
    });

    it('crear un paquete «por paquete» respeta la elección', async () => {
      primeCreate();
      await service.create(packageDto({ plan_price_mode: 'per_group' }));
      expect(createdData().plan_price_mode).toBe('per_group');
    });

    it('crear un servicio que no es paquete no fija modo de cobro', async () => {
      primeCreate();
      await service.create(packageDto({ service_pricing_type: 'per_session' }));
      expect(createdData()).not.toHaveProperty('plan_price_mode');
    });

    it('editar un paquete existente sin tocar el modo no lo cambia', async () => {
      primeUpdate(existingService());
      await service.update(1, { name: 'Tour Cascadas VIP' } as UpdateProductDto);
      expect(updatedData()).not.toHaveProperty('plan_price_mode');
    });

    it('editar un paquete existente reenviando el tipo de cobro no le cambia el modo', async () => {
      primeUpdate(existingService());
      await service.update(1, { service_pricing_type: 'package' } as UpdateProductDto);
      expect(updatedData()).not.toHaveProperty('plan_price_mode');
    });

    it('un servicio que pasa a paquete sin modo de cobro queda por persona', async () => {
      primeUpdate(existingService({ service_pricing_type: 'per_session' }));
      await service.update(1, { service_pricing_type: 'package' } as UpdateProductDto);
      expect(updatedData().plan_price_mode).toBe('per_person');
    });

    it('un servicio que pasa a paquete «por paquete» respeta la elección', async () => {
      primeUpdate(existingService({ service_pricing_type: 'per_session' }));
      await service.update(1, { service_pricing_type: 'package', plan_price_mode: 'per_group' } as UpdateProductDto);
      expect(updatedData().plan_price_mode).toBe('per_group');
    });
  });

  describe('unicidad de sku/slug/barcode — los archivados no bloquean', () => {
    const dto: CreateProductDto = {
      name: 'Nuevo',
      base_price: 10,
      sku: 'SKU-X',
      barcode: '7700000000001',
      store_id: 1,
    } as CreateProductDto;
    const notArchived = { state: { not: 'archived' } };

    const arrange = () => {
      mockPrismaService.products.findFirst.mockResolvedValue(null);
      mockPrismaService.product_variants.findFirst.mockResolvedValue(null);
      mockPrismaService.product_price_tier_assignments.findFirst.mockResolvedValue(
        null,
      );
    };

    it('create con sku/slug/barcode de un archivado: las consultas excluyen archivados y crea', async () => {
      arrange();
      const created = {
        id: 9,
        ...dto,
        state: ProductState.ACTIVE,
        stores: { id: 1, name: 'S', slug: 's', organization_id: 1 },
        brands: null,
        product_categories: [],
        product_tax_assignments: [],
        product_images: [],
        product_variants: [],
        reviews: [],
        stock_levels: [],
        product_price_tier_assignments: [],
      };
      mockPrismaService.products.create.mockResolvedValue(created);
      mockPrismaService.products.findUnique.mockResolvedValue(created);
      mockPrismaService.$transaction.mockImplementation((cb) =>
        cb(mockPrismaService),
      );

      await service.create(dto);

      const productWheres = mockPrismaService.products.findFirst.mock.calls
        .map((c) => c[0]?.where)
        .filter(Boolean);
      const slugWhere = productWheres.find((w) => w.slug);
      const skuWhere = productWheres.find((w) => w.sku);
      const barcodeWhere = productWheres.find((w) => w.barcode);
      expect(slugWhere).toMatchObject(notArchived);
      expect(skuWhere).toMatchObject(notArchived);
      expect(barcodeWhere).toMatchObject(notArchived);
      expect(
        mockPrismaService.product_variants.findFirst.mock.calls[0][0].where,
      ).toMatchObject({ products: notArchived });
      expect(mockPrismaService.products.create).toHaveBeenCalled();
    });

    it('create con nombre acentuado: un slug legado sin transliterar ("caf") sigue contando como duplicado', async () => {
      arrange();
      mockPrismaService.products.findFirst.mockResolvedValueOnce({
        id: 3,
        name: 'Caf',
        slug: 'caf',
      });
      const err: any = await service
        .create({ ...dto, name: 'Café', sku: undefined, barcode: undefined } as CreateProductDto)
        .catch((e) => e);
      expect(err.errorCode).toBe('PROD_DUP_001');
      expect(mockPrismaService.products.findFirst.mock.calls[0][0].where.slug).toEqual({
        in: expect.arrayContaining(['cafe', 'caf']),
      });
    });

    it('barcode en presentación de producto archivado: PROD_BARCODE_DUP_001 nombrando el producto', async () => {
      arrange();
      mockPrismaService.product_price_tier_assignments.findFirst.mockResolvedValue(
        {
          product_id: 5,
          price_tier_id: 2,
          product: { id: 5, name: 'Gaseosa vieja', state: 'archived' },
        },
      );
      const err: any = await service.create(dto).catch((e) => e);
      expect(err.errorCode).toBe('PROD_BARCODE_DUP_001');
      const res = err.getResponse();
      expect(res.message).toBe(
        'El código de barras lo usa una presentación del producto archivado "Gaseosa vieja"',
      );
      expect(res.details).toEqual({
        barcode: '7700000000001',
        conflict_type: 'presentation',
        product_id: 5,
        product_name: 'Gaseosa vieja',
        product_archived: true,
      });
    });

    it('barcode en producto activo: sigue rechazando con PROD_BARCODE_DUP_001', async () => {
      arrange();
      mockPrismaService.products.findFirst.mockImplementation(
        async ({ where }) =>
          where.barcode ? { id: 3, name: 'Activo' } : null,
      );
      const err: any = await service.create(dto).catch((e) => e);
      expect(err.errorCode).toBe('PROD_BARCODE_DUP_001');
      expect(err.getResponse().details).toMatchObject({
        conflict_type: 'product',
        product_id: 3,
        product_name: 'Activo',
      });
    });
  });

  describe('código de balanza (scale_code) — unicidad por tienda entre no archivados', () => {
    const dto = {
      name: 'Carne molida',
      base_price: 10,
      sku: 'SKU-BAL',
      scale_code: 3,
      store_id: 1,
    } as CreateProductDto;

    const arrange = () => {
      mockPrismaService.products.findFirst.mockResolvedValue(null);
      mockPrismaService.product_variants.findFirst.mockResolvedValue(null);
      mockPrismaService.product_price_tier_assignments.findFirst.mockResolvedValue(
        null,
      );
    };

    it('create con scale_code usado por un producto activo: PROD_SCALE_CODE_DUP_001', async () => {
      arrange();
      mockPrismaService.products.findFirst.mockImplementation(
        async ({ where }) =>
          where.scale_code ? { id: 4, name: 'Chuleta' } : null,
      );
      const err: any = await service.create(dto).catch((e) => e);
      expect(err.errorCode).toBe('PROD_SCALE_CODE_DUP_001');
      expect(err.getResponse().details).toMatchObject({
        scale_code: 3,
        product_id: 4,
        product_name: 'Chuleta',
      });
    });

    it('la consulta de unicidad excluye archivados', async () => {
      arrange();
      mockPrismaService.products.findFirst.mockImplementation(
        async ({ where }) => (where.scale_code ? { id: 4, name: 'X' } : null),
      );
      await service.create(dto).catch((e) => e);
      const where = mockPrismaService.products.findFirst.mock.calls
        .map((c) => c[0]?.where)
        .find((w) => w && w.scale_code);
      expect(where).toMatchObject({
        scale_code: 3,
        state: { not: 'archived' },
      });
    });

    it('create sin scale_code (o null) no consulta unicidad de balanza', async () => {
      arrange();
      mockPrismaService.products.findFirst.mockClear();
      await service
        .create({ ...dto, scale_code: null } as CreateProductDto)
        .catch((e) => e);
      const wheres = mockPrismaService.products.findFirst.mock.calls
        .map((c) => c[0]?.where)
        .filter(Boolean);
      expect(wheres.some((w) => 'scale_code' in w)).toBe(false);
    });
  });

  describe('P1-4 — combinación de impuestos del producto', () => {
    const txPassthrough = () =>
      mockPrismaService.$transaction.mockImplementation((callback) =>
        callback(mockPrismaService),
      );

    it('create rechaza IVA + INC con 400 PROD_TAX_COMBO_001 sin escribir asignaciones', async () => {
      mockPrismaService.products.create.mockResolvedValue({ id: 1 });
      mockPrismaService.tax_categories.findMany.mockResolvedValue([
        { id: 3, name: 'IVA 19%', tax_type: 'iva', tax_rates: [] },
        { id: 4, name: 'INC 8%', tax_type: 'inc', tax_rates: [] },
      ]);
      txPassthrough();

      const err: any = await service
        .create({
          name: 'Test Product',
          base_price: 99.99,
          sku: 'TEST-001',
          store_id: 1,
          tax_category_ids: [3, 4],
        })
        .catch((e) => e);

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.errorCode).toBe('PROD_TAX_COMBO_001');
      expect(err.getStatus()).toBe(400);
      expect(err.getResponse().message).toContain('IVA e INC son excluyentes');
      expect(
        mockPrismaService.product_tax_assignments.createMany,
      ).not.toHaveBeenCalled();
    });

    it('update rechaza dos categorías del mismo tipo antes de tocar asignaciones', async () => {
      const existingProduct = {
        id: 1,
        store_id: 1,
        name: 'Original Product',
        base_price: 99.99,
        state: ProductState.ACTIVE,
        stock_levels: [],
        product_variants: [],
        product_images: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };
      mockPrismaService.products.findFirst.mockResolvedValue(existingProduct);
      mockPrismaService.products.update.mockResolvedValue(existingProduct);
      mockPrismaService.tax_categories.findMany.mockResolvedValue([
        { id: 3, name: 'IVA 19%', tax_type: 'iva', tax_rates: [] },
        { id: 5, name: 'IVA 5%', tax_type: null, tax_rates: [] },
      ]);
      txPassthrough();

      const err: any = await service
        .update(1, { tax_category_ids: [3, 5] })
        .catch((e) => e);

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.errorCode).toBe('PROD_TAX_COMBO_001');
      expect(err.getResponse().details).toEqual(
        expect.objectContaining({
          reason: 'duplicate_tax_type',
          tax_category_ids: [3, 5],
        }),
      );
      expect(
        mockPrismaService.product_tax_assignments.deleteMany,
      ).not.toHaveBeenCalled();
    });

    // C3 (Parte C, D6) — una ICA legada que el producto YA tenía no hace
    // fallar la edición; una ICA nueva sí se rechaza.
    it.each([
      ['ya asignada: se acepta', [{ tax_category_id: 7, is_inclusive: false }], false],
      ['nueva: 400 TAX_ICA_NOT_SALES_TAX_001', [], true],
    ])('update con ICA legada %s', async (_label, previous, rejects) => {
      const existingProduct = {
        id: 1,
        store_id: 1,
        name: 'Original Product',
        base_price: 99.99,
        state: ProductState.ACTIVE,
        stock_levels: [],
        product_variants: [],
        product_images: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };
      mockPrismaService.products.findFirst.mockResolvedValue(existingProduct);
      mockPrismaService.products.update.mockResolvedValue(existingProduct);
      mockPrismaService.tax_categories.findMany.mockResolvedValue([
        { id: 7, name: 'ICA Bogotá', tax_type: 'ica', tax_rates: [] },
      ]);
      mockPrismaService.product_tax_assignments.findMany.mockResolvedValue(
        previous,
      );
      txPassthrough();

      const err: any = await service
        .update(1, { tax_category_ids: [7] })
        .catch((e) => e);

      if (rejects) {
        expect(err).toBeInstanceOf(VendixHttpException);
        expect(err.errorCode).toBe('TAX_ICA_NOT_SALES_TAX_001');
      } else {
        // Positive outcome: the update succeeds and persists the product.
        expect(err).not.toBeInstanceOf(Error);
        expect(mockPrismaService.products.update).toHaveBeenCalled();
      }
    });

    // QUI-911 — el payload de la edición masiva de impuestos (solo ids y mapa)
    // no apaga ni reescribe la oferta de un producto de venta.
    it.each([
      ['sin tax_inclusive', undefined],
      ['con tax_inclusive', { 3: true }],
    ])(
      'update con solo impuestos (%s) conserva is_on_sale y sale_price',
      async (_label, map) => {
        const existingProduct = {
          id: 1,
          store_id: 1,
          name: 'Producto en oferta',
          base_price: 20000,
          sale_price: 15000,
          is_on_sale: true,
          usage_nature: 'sale',
          is_ingredient: false,
          is_sellable: true,
          state: ProductState.ACTIVE,
          stock_levels: [],
          product_variants: [],
          product_images: [],
          _count: { product_variants: 0, product_images: 0, reviews: 0 },
        };
        mockPrismaService.products.findFirst.mockResolvedValue(existingProduct);
        mockPrismaService.products.update.mockResolvedValue(existingProduct);
        mockPrismaService.tax_categories.findMany.mockResolvedValue([
          {
            id: 3,
            name: 'IVA 19%',
            tax_type: 'iva',
            is_inclusive: false,
            tax_rates: [{ is_inclusive: false, store_id: 1 }],
          },
        ]);
        const assignments = mockPrismaService.product_tax_assignments as Record<
          string,
          jest.Mock
        >;
        assignments.findMany = jest.fn().mockResolvedValue([]);
        assignments.upsert = jest.fn().mockResolvedValue({});
        // Comercio responsable de IVA (régimen común): el IVA se puede asignar.
        mockSettingsService.getFiscalData.mockResolvedValueOnce({
          tax_regime: 'COMUN',
        });
        txPassthrough();

        await service.update(
          1,
          {
            tax_category_ids: [3],
            ...(map && { tax_inclusive_map: map }),
          } as UpdateProductDto,
          { lean: true, skip_embedding_event: true },
        );

        expect(assignments.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            create: expect.objectContaining({ tax_category_id: 3 }),
          }),
        );
        expect(mockPrismaService.products.update).toHaveBeenCalled();
        for (const call of mockPrismaService.products.update.mock.calls) {
          const data = call[0].data;
          expect(data).not.toHaveProperty('is_on_sale');
          expect(data).not.toHaveProperty('sale_price');
          expect(data).not.toHaveProperty('base_price');
        }
      },
    );
  });

  describe('QUI-1492 — quitar una presentación que es premio de fidelidad', () => {
    const large = { id: 7, name: 'Grande', sku: 'CAFE-G', image_id: null, product_images: null };
    const small = { ...large, id: 8, name: 'Pequeño', sku: 'CAFE-P' };
    const save = (lean = true) => {
      const existing = {
        id: 1, store_id: 1, name: 'Café', sku: 'CAFE', base_price: 9000, usage_nature: 'sale', is_ingredient: false,
        is_sellable: true, state: ProductState.ACTIVE, stock_levels: [], product_variants: [large, small],
        product_images: [], _count: { product_variants: 2, product_images: 0, reviews: 0 },
      };
      const prisma = mockPrismaService as any;
      prisma.products.findFirst.mockResolvedValue(existing);
      prisma.products.update.mockResolvedValue(existing);
      prisma.product_variants.findMany.mockResolvedValue([large, small]);
      prisma.product_variants.findFirst.mockResolvedValue(small);
      prisma.stock_levels.aggregate = jest.fn().mockResolvedValue({ _sum: { quantity_on_hand: 0 } });
      prisma.stock_levels.deleteMany = jest.fn().mockResolvedValue({ count: 0 });
      prisma.stock_reservations.findFirst.mockResolvedValue(null);
      prisma.$transaction.mockImplementation((callback: (tx: unknown) => unknown) => callback(prisma));
      return service.update(1, { variants: [{ id: 8, sku: 'CAFE-P', name: 'Pequeño' }] } as UpdateProductDto, {
        lean, skip_embedding_event: true,
      });
    };
    const offered = [{ platform: { enabled: true, all_stores: true }, blocked: [] }];

    it('si es el premio de hoy, lo dice y no borra nada', async () => {
      mockPrismaService.$queryRaw
        .mockResolvedValueOnce([{ variant_id: 7, store_id: 1, owner_store_id: 1, is_current: true, is_owner: true, cards: 0 }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(offered);
      await expect(save()).rejects.toMatchObject({
        errorCode: 'LOYALTY_REWARD_VARIANT_IN_USE',
        message: expect.stringContaining('«Grande» es el premio de tu tarjeta de fidelidad'),
      });
      expect(mockPrismaService.product_variants.delete).not.toHaveBeenCalled();
    });

    it('si quedan premios sin reclamar, guarda y dice cuántos', async () => {
      mockPrismaService.$queryRaw
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ variant_id: 7, store_id: 1, owner_store_id: 1, earned: true, rewards: 2 }])
        .mockResolvedValueOnce(offered);
      jest.spyOn(service, 'findOne').mockResolvedValue({ id: 1 } as never);
      await expect(save(false)).resolves.toEqual({
        id: 1,
        loyalty_notice:
          'Quedan 2 premios de fidelidad sin reclamar de «Grande». Los clientes los siguen viendo con ese nombre y en la caja descuentan lo que valían al ganarlos.',
      });
      expect(mockPrismaService.product_variants.delete).toHaveBeenCalledWith({ where: { id: 7 } });
    });

    it('si ya nadie la necesita, suelta la referencia y guarda', async () => {
      await save();
      expect(mockPrismaService.$executeRaw).toHaveBeenCalledTimes(3);
      expect(mockPrismaService.product_variants.delete).toHaveBeenCalledWith({ where: { id: 7 } });
    });
  });

  describe('QUI-1209 — registro del cambio de impuesto', () => {
    const iva = {
      id: 3,
      name: 'IVA 19%',
      tax_type: 'iva',
      is_inclusive: true,
      tax_rates: [{ is_inclusive: true, store_id: 1 }],
    };
    const inc = { ...iva, id: 4, name: 'Consumo 8%', tax_type: 'inc' };
    const row = (tax_category_id: number, name: string) => ({
      tax_category_id,
      is_inclusive: true,
      tax_categories: { name },
    });
    const expected = {
      assignments: [{ tax_category_id: 4, name: 'Consumo 8%', is_inclusive: true }],
      iva_excluded: false,
      fiscal_category_code: null,
    };
    const taxLogs = () =>
      mockPrismaService.audit_logs.create.mock.calls
        .map((call) => call[0].data)
        .filter((data) => data.action === 'PRODUCT_TAX_CHANGED');

    function arrange(before: unknown[], after: unknown[], catalog = [iva]) {
      const existing = {
        id: 1,
        store_id: 1,
        name: 'Queso campesino',
        base_price: 20000,
        iva_excluded: false,
        fiscal_category_code: null,
        usage_nature: 'sale',
        is_ingredient: false,
        is_sellable: true,
        state: ProductState.ACTIVE,
        stock_levels: [],
        product_variants: [],
        product_images: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };
      mockPrismaService.products.findFirst.mockResolvedValue(existing);
      mockPrismaService.products.update.mockResolvedValue(existing);
      mockPrismaService.products.updateMany.mockResolvedValue({ count: 1 });
      mockPrismaService.tax_categories.findMany.mockResolvedValue(catalog);
      const assignments = mockPrismaService.product_tax_assignments as Record<
        string,
        jest.Mock
      >;
      let written = false;
      const write = jest.fn().mockImplementation(async () => {
        written = true;
        return { count: 1 };
      });
      assignments.upsert = write;
      assignments.deleteMany = write;
      assignments.createMany = write;
      assignments.findMany = jest
        .fn()
        .mockImplementation(async () => (written ? after : before));
      mockSettingsService.getFiscalData.mockResolvedValueOnce({
        tax_regime: 'COMUN',
      });
      mockPrismaService.$transaction.mockImplementation((callback) =>
        callback(mockPrismaService),
      );
      mockPrismaService.audit_logs.create.mockClear();
      return write;
    }

    const save = (
      dto: Partial<UpdateProductDto>,
      tax_change?: Record<string, unknown>,
    ) =>
      service.update(1, dto as UpdateProductDto, {
        lean: true,
        skip_embedding_event: true,
        ...(tax_change && { tax_change: tax_change as any }),
      });

    it('desde el formulario queda como manual, con antes y después', async () => {
      arrange([row(4, 'Consumo 8%')], [row(3, 'IVA 19%')]);
      await save({ tax_category_ids: [3] });
      expect(taxLogs()).toHaveLength(1);
      expect(taxLogs()[0]).toMatchObject({
        store_id: 1,
        resource: 'products',
        resource_id: 1,
        old_values: { assignments: [{ tax_category_id: 4, name: 'Consumo 8%' }] },
        new_values: { assignments: [{ tax_category_id: 3, name: 'IVA 19%' }] },
        metadata: { via: 'manual', product_name: 'Queso campesino' },
      });
      expect(taxLogs()[0]).toHaveProperty('user_id');
      // Con lote propio, «Deshacer» también sirve para un solo producto.
      expect(taxLogs()[0].metadata.batch_id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it.each(['excel', 'vex'])('por %s guarda la vía y el lote', async (via) => {
      arrange([row(4, 'Consumo 8%')], [row(3, 'IVA 19%')]);
      await save(
        { tax_category_ids: [3] },
        { via, batch_id: 'lote', reason: 'motivo', expected },
      );
      expect(taxLogs()[0].metadata).toMatchObject({
        via,
        batch_id: 'lote',
        reason: 'motivo',
      });
    });

    it('volver a guardar el mismo impuesto, o solo el nombre, no registra', async () => {
      arrange([row(3, 'IVA 19%')], [row(3, 'IVA 19%')]);
      await save({ tax_category_ids: [3] });
      await save({ name: 'Otro nombre' });
      expect(taxLogs()).toHaveLength(0);
    });

    it('QUI-1396: reenviar el mismo SKU no lo vuelve a buscar, salvo en un archivado', async () => {
      arrange([], []);
      const current = await mockPrismaService.products.findFirst();
      const reads = async (state: ProductState) => {
        mockPrismaService.products.findFirst.mockClear();
        mockPrismaService.products.findFirst.mockImplementation(
          async ({ where }: any) =>
            where.sku ? null : { ...current, sku: 'QSO-1', state },
        );
        await save({ name: 'Queso', sku: 'QSO-1' }).catch(() => undefined);
        return mockPrismaService.products.findFirst.mock.calls.filter(
          ([args]: any[]) => args.where.sku === 'QSO-1',
        ).length;
      };
      expect(await reads(ProductState.ACTIVE)).toBe(0);
      expect(await reads(ProductState.ARCHIVED)).toBe(1);
    });

    it('marcar excluido de IVA también se registra', async () => {
      arrange([], []);
      await save({ iva_excluded: true });
      expect(taxLogs()[0]).toMatchObject({
        old_values: { iva_excluded: false },
        new_values: { iva_excluded: true },
      });
    });

    it('el «antes» se lee con la fila bloqueada, no antes de la transacción', async () => {
      arrange([row(4, 'Consumo 8%')], [row(3, 'IVA 19%')]);
      const stale = await mockPrismaService.products.findFirst();
      // Otra persona marcó la categoría mientras este guardado empezaba.
      mockPrismaService.products.findFirst.mockImplementation(
        async (query: any) =>
          query?.select?.iva_excluded && !query.select.id
            ? { iva_excluded: false, fiscal_category_code: 'LECHE' }
            : stale,
      );
      await save({ tax_category_ids: [3] });
      expect(taxLogs()[0].old_values).toMatchObject({
        fiscal_category_code: 'LECHE',
      });
    });

    it('si ya no está como se aprobó, 409 y no escribe impuestos', async () => {
      const write = arrange([row(3, 'IVA 19%')], []);
      await expect(
        save({ tax_category_ids: [3] }, { via: 'vex', expected }),
      ).rejects.toMatchObject({ errorCode: 'SYS_CONFLICT_001' });
      mockPrismaService.products.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        save({ tax_category_ids: [3] }, { via: 'vex', expected }),
      ).rejects.toMatchObject({ errorCode: 'SYS_CONFLICT_001' });
      expect(write).not.toHaveBeenCalled();
      expect(taxLogs()).toHaveLength(0);
    });

    it('deshacer devuelve una combinación antigua que hoy no se podría elegir', async () => {
      const both = [row(3, 'IVA 19%'), row(4, 'Consumo 8%')];
      arrange([row(3, 'IVA 19%')], both, [iva, inc]);
      await save({ tax_category_ids: [3, 4] }, { via: 'revert', batch_id: 'r' });
      expect(taxLogs()[0].metadata).toMatchObject({ via: 'revert' });

      arrange([row(3, 'IVA 19%')], both, [iva, inc]);
      await expect(save({ tax_category_ids: [3, 4] })).rejects.toMatchObject({
        errorCode: 'PROD_TAX_COMBO_001',
      });
    });

    it('deshacer no devuelve IVA a una tienda que ya no es responsable', async () => {
      const write = arrange([row(4, 'Consumo 8%')], [row(3, 'IVA 19%')]);
      mockSettingsService.getFiscalData.mockReset().mockResolvedValueOnce({
        tax_responsibilities: ['O-49'],
      });
      await expect(
        save({ tax_category_ids: [3] }, { via: 'revert', batch_id: 'r' }),
      ).rejects.toMatchObject({ errorCode: 'FISCAL_VAT_NOT_RESPONSIBLE_001' });
      expect(write).not.toHaveBeenCalled();
    });
  });

  // r5 H2 — el formulario de producto reenvía siempre account_code (y el de
  // cada variante). Al editar, los códigos ya guardados en el producto y sus
  // variantes no se vuelven a juzgar: un producto con una cuenta anterior a la
  // regla de ingreso se puede editar en precio o stock.
  describe('subcuenta PUC al editar (r5 H2)', () => {
    it('cada código se exime solo contra el que ya tenía su propia posición (producto o variante con id)', async () => {
      mockAutoEntryService.validateProductAccountCodes.mockClear();
      mockPrismaService.product_variants.findMany.mockResolvedValueOnce([
        { id: 5, account_code: '425050' },
        { id: 6, account_code: null },
      ]);
      await (service as any).assertAccountCodesArePostable(
        { account_code: '110505', variants: [{ id: 5, account_code: '425050' }] },
        { id: 9, account_code: '110505' },
      );
      expect(mockPrismaService.product_variants.findMany).toHaveBeenCalledWith({
        where: { product_id: 9 },
        select: { id: true, account_code: true },
      });
      const calls = mockAutoEntryService.validateProductAccountCodes.mock.calls;
      expect(calls).toEqual([
        [1, ['110505'], { already_stored: ['110505'], store_id: 1 }],
        [1, ['425050'], { already_stored: ['425050'], store_id: 1 }],
      ]);
    });

    // r11 H14 — un código heredado inutilizable (p. ej. 110505) del producto no
    // se copia a otra variante sin juzgarse.
    it('el código heredado del producto copiado a una variante nueva NO queda exento', async () => {
      mockAutoEntryService.validateProductAccountCodes.mockClear();
      mockPrismaService.product_variants.findMany.mockResolvedValueOnce([
        { id: 5, account_code: null },
      ]);
      await (service as any).assertAccountCodesArePostable(
        { variants: [{ account_code: '110505' }, { id: 5, account_code: '110505' }] },
        { id: 9, account_code: '110505' },
      );
      expect(
        mockAutoEntryService.validateProductAccountCodes.mock.calls,
      ).toEqual([
        [1, ['110505'], { already_stored: [], store_id: 1 }],
        [1, ['110505'], { already_stored: [null], store_id: 1 }],
      ]);
    });

    it('el código heredado copiado se rechaza con el error real del validador', async () => {
      mockAutoEntryService.validateProductAccountCodes.mockClear();
      mockAutoEntryService.validateProductAccountCodes.mockRejectedValueOnce(
        new Error('cuenta inutilizable'),
      );
      await expect(
        (service as any).assertAccountCodesArePostable(
          { variants: [{ account_code: '110505' }] },
          { id: 9, account_code: '110505' },
        ),
      ).rejects.toThrow('cuenta inutilizable');
    });

    it('al crear no hay códigos guardados: se juzga todo, como antes', async () => {
      mockAutoEntryService.validateProductAccountCodes.mockClear();
      await (service as any).assertAccountCodesArePostable({ account_code: '413505' });
      expect(mockAutoEntryService.validateProductAccountCodes).toHaveBeenCalledWith(
        1,
        ['413505'],
        { already_stored: [], store_id: 1 },
      );
    });
  });

  describe('findAll', () => {
    const query: ProductQueryDto = {
      page: 1,
      limit: 10,
      search: 'test',
    };

    it('should return paginated products', async () => {
      const mockProducts = [
        {
          id: 1,
          name: 'Test Product 1',
          base_price: 99.99,
          state: ProductState.ACTIVE,
          // findAll enriches every row with aggregated stock; the enricher
          // reduces over stock_levels, so the array must exist.
          stock_levels: [],
        },
        {
          id: 2,
          name: 'Test Product 2',
          base_price: 149.99,
          state: ProductState.ACTIVE,
          stock_levels: [],
        },
      ];

      mockPrismaService.products.findMany.mockResolvedValue(mockProducts);
      mockPrismaService.products.count.mockResolvedValue(2);

      const result = await service.findAll(query);

      // findAll returns a projection, not the Prisma row: it flattens brand and
      // categories, resolves the active promotion, and derives final_price /
      // available_stock. Asserting deep equality against the fixture would pin
      // all ~40 projected keys and break on any column addition, so the contract
      // checked here is identity + the derived fields this suite cares about.
      expect(result.data).toHaveLength(2);
      expect(result.data[0]).toEqual(
        expect.objectContaining({
          id: 1,
          name: 'Test Product 1',
          base_price: 99.99,
          state: ProductState.ACTIVE,
          final_price: 99.99,
          active_promotion: null,
        }),
      );
      expect(result.data[1]).toEqual(
        expect.objectContaining({ id: 2, name: 'Test Product 2' }),
      );
      // B.3 (ADR-08) — con `search` el meta trae `search` aunque el path sea
      // legacy: el harness defaultea el cutover a legacy.
      expect(result.meta).toEqual({
        total: 2,
        page: 1,
        limit: 10,
        totalPages: 1,
        search: { rank_mode: 'legacy', layer: 'legacy', degraded: false },
      });
    });

    it('should apply search filter correctly', async () => {
      const searchQuery: ProductQueryDto = {
        search: 'laptop',
        page: 1,
        limit: 10,
      };

      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      await service.findAll(searchQuery);

      expect(mockPrismaService.products.findMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          OR: [
            { name: { contains: 'laptop', mode: 'insensitive' } },
            { description: { contains: 'laptop', mode: 'insensitive' } },
            { sku: { contains: 'laptop', mode: 'insensitive' } },
          ],
        }),
        // Textos largos que el listado no devuelve.
        omit: expect.objectContaining({ online_purchase_qr_code: true }),
        include: expect.any(Object),
        skip: 0,
        take: 10,
        orderBy: { created_at: 'desc' },
      });
    });

    it('should include variants when requested', async () => {
      const variantsQuery: ProductQueryDto = {
        include_variants: true,
        page: 1,
        limit: 10,
      };

      // Both the Prisma relation and the projected key are `product_variants`;
      // `variants` is not part of the contract on either side.
      const mockProduct = {
        id: 1,
        name: 'Test Product',
        stock_levels: [],
        product_variants: [
          { id: 1, sku: 'VAR-001', price_override: 109.99, stock_levels: [] },
          { id: 2, sku: 'VAR-002', price_override: 119.99, stock_levels: [] },
        ],
      };

      mockPrismaService.products.findMany.mockResolvedValue([mockProduct]);
      mockPrismaService.products.count.mockResolvedValue(1);

      const result = await service.findAll(variantsQuery);

      expect(result.data[0].product_variants).toBeDefined();
      expect(result.data[0].product_variants).toHaveLength(2);
      // has_variants is derived from the mapped array, and only appears when
      // include_variants was requested — that flag is what the admin grid reads.
      expect(result.data[0].has_variants).toBe(true);
    });

    it('S2 — exposes the duration unit of each variant so the POS labels "4 horas"', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([
        {
          id: 7,
          name: 'Alquiler Cava 3',
          stock_levels: [],
          product_variants: [
            { id: 70, sku: 'CAVA-4H', service_duration_minutes: 240, service_duration_unit: 'hour', stock_levels: [] },
            { id: 71, sku: 'CAVA-90', service_duration_minutes: 90, stock_levels: [] },
          ],
        },
      ]);
      mockPrismaService.products.count.mockResolvedValue(1);

      const result = await service.findAll({ include_variants: true, page: 1, limit: 10 });

      const args = mockPrismaService.products.findMany.mock.calls.at(-1)[0];
      expect(args.include.product_variants.select.service_duration_unit).toBe(true);
      expect(result.data[0].product_variants.map((v: any) => v.service_duration_unit)).toEqual(['hour', null]);
    });

    it('QUI-978 — expone purchase_uom_id en el listado (admin y pos_optimized)', async () => {
      // El POP precarga la UoM de compra al recomprar desde el listado; si el
      // mapper la omite, el select vuelve vacío aunque el producto la tenga.
      const row = {
        id: 976,
        name: 'Carne prueba',
        stock_levels: [],
        stock_uom_id: 1,
        purchase_uom_id: 3,
        price_unit_quantity: 1000,
      };
      mockPrismaService.products.findMany.mockResolvedValue([row]);
      mockPrismaService.products.count.mockResolvedValue(1);
      mockPrismaService.stores.findUnique.mockResolvedValue({
        default_location_id: 1,
      });

      const admin = await service.findAll({ page: 1, limit: 10 });
      expect(admin.data[0]).toEqual(
        expect.objectContaining({
          stock_uom_id: 1,
          purchase_uom_id: 3,
          price_unit_quantity: 1000,
        }),
      );

      const pos = await service.findAll({
        page: 1,
        limit: 10,
        pos_optimized: true,
      });
      expect(pos.data[0]).toEqual(
        expect.objectContaining({
          stock_uom_id: 1,
          purchase_uom_id: 3,
          price_unit_quantity: 1000,
        }),
      );
    });

    it('QUI-999: el listado POS marca is_producible solo por is_batch_produced (sin requerir receta activa)', async () => {
      const rows = [
        { id: 1, name: 'Torta', stock_levels: [], is_batch_produced: true, _count: { recipes: 1 } },
        { id: 2, name: 'Sopa', stock_levels: [], is_batch_produced: false, _count: { recipes: 1 } },
        { id: 3, name: 'Lote sin receta', stock_levels: [], is_batch_produced: true, _count: { recipes: 0 } },
        { id: 4, name: 'Gaseosa', stock_levels: [], is_batch_produced: false, _count: {} },
      ];
      mockPrismaService.products.findMany.mockResolvedValue(rows);
      mockPrismaService.products.count.mockResolvedValue(rows.length);
      mockPrismaService.stores.findUnique.mockResolvedValue({
        default_location_id: 1,
        industries: ['restaurant'],
      });
      mockPrismaService.products.findMany.mockClear();

      const pos = await service.findAll({
        page: 1,
        limit: 10,
        pos_optimized: true,
      });

      expect(pos.data.map((p: any) => p.is_producible)).toEqual([
        true,
        false,
        true,
        false,
      ]);
      // One batched query, and nothing about recipes: POS does not return it.
      expect(mockPrismaService.products.findMany).toHaveBeenCalledTimes(1);
      const args = mockPrismaService.products.findMany.mock.calls[0][0];
      expect(args.include).not.toHaveProperty('recipes');
    });

    it('QUI-1160 pulido: el listado expone rental_pricing_mode y variant_count sin include_variants', async () => {
      const rows = [
        {
          id: 1,
          name: 'Estación',
          stock_levels: [],
          product_type: 'service',
          requires_station: true,
          rental_pricing_mode: 'station_rate',
        },
        { id: 2, name: 'Tour', stock_levels: [], product_type: 'service' },
        { id: 3, name: 'Sin conteo', stock_levels: [] },
      ];
      mockPrismaService.products.findMany.mockResolvedValue(rows);
      mockPrismaService.products.count.mockResolvedValue(rows.length);

      mockPrismaService.stores.findUnique.mockResolvedValue({
        default_location_id: 1,
      });

      mockPrismaService.product_variants.groupBy.mockResolvedValueOnce([
        { product_id: 2, _count: { _all: 3 } },
      ]);

      const admin = await service.findAll({ page: 1, limit: 10 });
      // QUI-1396: solo cuenta las variantes de los productos de la página.
      expect(
        mockPrismaService.product_variants.groupBy.mock.lastCall[0].where,
      ).toEqual({ product_id: { in: [1, 2, 3] } });
      expect(admin.data.map((p: any) => p.rental_pricing_mode)).toEqual([
        'station_rate',
        null,
        null,
      ]);
      expect(admin.data.map((p: any) => p.variant_count)).toEqual([0, 3, 0]);
      // Without include_variants the admin list still ships no variant rows.
      expect(admin.data.map((p: any) => p.product_variants)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);

      mockPrismaService.products.findMany.mockResolvedValue([
        rows[0],
        {
          ...rows[1],
          product_variants: [1, 2, 3].map((id) => ({ id, stock_levels: [] })),
        },
        rows[2],
      ]);
      const pos = await service.findAll({ page: 1, limit: 10, pos_optimized: true });
      expect(pos.data.map((p: any) => p.rental_pricing_mode)).toEqual([
        'station_rate',
        null,
        null,
      ]);
      expect(pos.data.map((p: any) => p.variant_count)).toEqual([0, 3, 0]);
    });

    it('QUI-432: el POS muestra un combo con los combos que alcanzan sus productos incluidos (agotado si falta uno)', async () => {
      const rows = [
        { id: 10, name: 'Combo A', stock_levels: [], track_inventory: false, is_combo: true, _count: {} },
        { id: 11, name: 'Combo B', stock_levels: [], track_inventory: false, is_combo: true, _count: {} },
        { id: 12, name: 'Vaso', track_inventory: true, _count: {},
          stock_levels: [{ product_variant_id: null, quantity_available: 5 }] },
      ];
      mockPrismaService.products.findMany.mockResolvedValue(rows);
      mockPrismaService.products.count.mockResolvedValue(rows.length);
      mockPrismaService.stores.findUnique.mockResolvedValue({ default_location_id: 1 });
      const item = (id: number, name: string, quantity: number) => ({
        component_product_id: id, quantity, waste_percent: 0, waste_mode: 'percent', waste_absolute: 0,
        component_product: { id, name, track_inventory: true, is_batch_produced: false },
      });
      const raw = {
        stores: { findFirst: jest.fn().mockResolvedValue({ industries: ['retail'] }) },
        products: { findMany: jest.fn().mockResolvedValue([{ id: 10 }, { id: 11 }]) },
        recipes: { findMany: jest.fn().mockResolvedValue([
          { product_id: 10, yield_quantity: 1, waste_percent: 0, items: [item(12, 'Vaso', 2)] },
          { product_id: 11, yield_quantity: 1, waste_percent: 0, items: [item(13, 'Licuadora', 1)] },
        ]) },
        stock_levels: { findMany: jest.fn().mockResolvedValue([
          { product_id: 12, quantity_available: 5 },
        ]) },
      };
      (mockPrismaService as any).withoutScope = jest.fn().mockReturnValue(raw);

      try {
        const pos = await service.findAll({ page: 1, limit: 10, pos_optimized: true });
        const byId = new Map(pos.data.map((p: any) => [p.id, p]));
        expect(byId.get(10)).toMatchObject({
          available_stock: 2, is_available: true, effective_track_inventory: true, track_inventory: false,
        });
        expect(byId.get(11)).toMatchObject({ available_stock: 0, is_available: false });
        // A regular product keeps its own stock.
        expect(byId.get(12)).toMatchObject({ available_stock: 5, is_available: true });
      } finally {
        delete (mockPrismaService as any).withoutScope;
      }
    });

    describe('exclude_plans — el editor de pedidos del POS no lista planes (SERVICE_PLAN_030)', () => {
      // Positive form (not a NOT block): a normal service has a NULL
      // service_pricing_type and must keep showing.
      const notPlanWhere = {
        OR: [
          { service_pricing_type: null },
          { service_pricing_type: { not: 'package' } },
          { requires_booking: false },
          { requires_station: true, rental_pricing_mode: 'station_rate' },
        ],
      };
      const listArgs = async (query: any) => {
        mockPrismaService.products.findMany.mockResolvedValue([]);
        mockPrismaService.products.count.mockResolvedValue(0);
        mockPrismaService.products.findMany.mockClear();
        await service.findAll({ page: 1, limit: 10, ...query });
        return mockPrismaService.products.findMany.mock.calls[0][0];
      };

      it('con exclude_plans el listado del POS excluye planes y conserva el filtro de vendibles', async () => {
        const args = await listArgs({ pos_optimized: true, exclude_plans: true });
        expect(args.where.AND).toEqual(expect.arrayContaining([notPlanWhere]));
        expect(args.where.NOT).toBeDefined();
      });

      it('sin exclude_plans (venta nueva) los planes siguen apareciendo', async () => {
        for (const query of [{ pos_optimized: true }, {}]) {
          const args = await listArgs(query);
          expect(JSON.stringify(args.where)).not.toContain('service_pricing_type');
        }
      });
    });

    describe('QUI-1396 — cada página cuesta lo suyo, no el catálogo entero', () => {
      afterEach(() => mockPrismaService.products.findMany.mockReset());

      // Catálogo de 37: destacados, vendidos, fechas nulas y repetidas.
      const catalog = Array.from({ length: 37 }, (_, i) => ({
        id: i + 1,
        is_featured: i % 9 === 0 ? true : i % 5 === 0 ? null : false,
        created_at: i % 11 === 0 ? null : new Date(2026, 0, 1 + (i % 7)),
      }));
      const rank = new Map([
        [30, 0],
        [4, 1],
        [10, 2],
        [17, 3],
      ]);
      const time = (row: any) => row.created_at?.getTime() ?? -1;
      const byDate = (a: any, b: any) => time(b) - time(a) || b.id - a.id;
      const place = (row: any) => rank.get(row.id) ?? 999;

      it.each([true, false])(
        'destacados y más vendidos: las páginas unidas dan el mismo orden que ordenar todo (featured_first=%s)',
        async (featured) => {
          const isFirst = (row: any) =>
            rank.has(row.id) || (featured && row.is_featured === true);
          jest
            .spyOn(service as any, 'resolveBestSellingRank')
            .mockResolvedValue(rank);
          mockPrismaService.products.findMany.mockImplementation(
            async ({ where, skip = 0, take }: any) => {
              const rest = !!where.AND[1].NOT;
              const rows = catalog.filter((row) => isFirst(row) !== rest);
              if (rest) rows.sort(byDate);
              return rows.slice(skip, take ? skip + take : undefined);
            },
          );
          const expected = [...catalog]
            .sort(
              (a, b) =>
                (featured
                  ? Number(b.is_featured === true) -
                    Number(a.is_featured === true)
                  : 0) ||
                place(a) - place(b) ||
                byDate(a, b),
            )
            .map((row) => row.id);

          for (const limit of [3, 10, 50]) {
            const seen: number[] = [];
            for (let skip = 0; skip < catalog.length; skip += limit) {
              seen.push(
                ...(await (service as any).resolveBestSellingPageIds(
                  {},
                  skip,
                  limit,
                  featured,
                  Promise.resolve(catalog.length),
                  Infinity,
                )),
              );
            }
            expect(seen).toEqual(expected);
          }
        },
      );

      it('una página lejana resuelve primero los ids y conserva su orden', async () => {
        mockPrismaService.stores.findUnique.mockResolvedValue({
          default_location_id: 1,
        });
        mockPrismaService.products.count.mockResolvedValue(900);
        mockPrismaService.products.findMany.mockReset();
        mockPrismaService.products.findMany
          .mockResolvedValueOnce([{ id: 9 }, { id: 5 }])
          .mockResolvedValueOnce([
            { id: 5, name: 'B', stock_levels: [] },
            { id: 9, name: 'A', stock_levels: [] },
          ]);
        const result = await service.findAll({ page: 31, limit: 20 });
        const [ids, full] = mockPrismaService.products.findMany.mock.calls;
        expect(ids[0]).toMatchObject({ select: { id: true }, skip: 600, take: 20 });
        expect(full[0].where.id).toEqual({ in: [9, 5] });
        expect(full[0]).not.toHaveProperty('skip');
        expect(result.data.map((p: any) => p.id)).toEqual([9, 5]);
        expect(result.meta.total).toBe(900);
      });
    });

    describe('QUI-1527 — orden de los productos del POS', () => {
      const day = (n: number) => new Date(2026, 0, n);
      const iva19 = (is_inclusive: boolean) => [
        {
          is_inclusive,
          tax_categories: { is_inclusive, tax_rates: [{ rate: 0.19, is_inclusive }] },
        },
      ];
      // Precio de tarjeta: 1=3000 · 2=1190 (IVA encima) · 3=1000 (IVA incluido)
      // · 4=500 (su variante más barata) · 5=800 (oferta) · 6=3000 (más nuevo).
      const catalog: any[] = [
        { id: 1, name: 'Ñame', base_price: 3000, created_at: day(1) },
        { id: 2, name: 'arroz', base_price: 1000, created_at: day(2), product_tax_assignments: iva19(false) },
        { id: 3, name: 'Árbol', base_price: 1000, created_at: day(3), product_tax_assignments: iva19(true) },
        {
          id: 4, name: 'Zapato', base_price: 9000, created_at: day(4),
          product_variants: [{ id: 41, price_override: 7000 }, { id: 42, price_override: 500 }],
        },
        { id: 5, name: 'Talla 10', base_price: 5000, is_on_sale: true, sale_price: 800, created_at: day(5) },
        { id: 6, name: 'Talla 2', base_price: 3000, created_at: day(6), is_featured: true },
      ].map((row) => ({ is_featured: false, stock_levels: [], ...row }));

      let rank: Map<number, number>;
      // Se restauran uno a uno: `restoreAllMocks` borraría los mocks comunes.
      const spies: jest.SpyInstance[] = [];
      const spyOnService = (method: string) => {
        const spy = jest.spyOn(service as any, method);
        spies.push(spy);
        return spy;
      };
      const matches = (row: any, where: any): boolean =>
        Object.entries(where ?? {}).every(([key, rule]: any) => {
          if (key === 'AND') return [rule].flat().every((w: any) => matches(row, w));
          if (key === 'NOT') return [rule].flat().every((w: any) => !matches(row, w));
          if (key === 'OR') return rule.some((w: any) => matches(row, w));
          if (key === 'id') return rule.in.includes(row.id);
          if (key === 'is_featured') return row.is_featured === rule;
          return true;
        });

      beforeEach(() => {
        rank = new Map();
        spyOnService('resolveBestSellingRank')
          .mockImplementation(async () => rank);
        // El where propio del POS (vendible, estado…) no es de este bloque.
        spyOnService('buildProductWhere').mockReturnValue({});
        mockPrismaService.stores.findUnique.mockResolvedValue({ default_location_id: 1 });
        mockPrismaService.products.count.mockImplementation(async ({ where }: any) =>
          catalog.filter((row) => matches(row, where)).length,
        );
        mockPrismaService.products.findMany.mockImplementation(
          async ({ where, orderBy, skip = 0, take }: any) => {
            const rows = catalog.filter((row) => matches(row, where));
            if (orderBy) rows.sort((a, b) => b.id - a.id);
            return rows.slice(skip, take ? skip + take : undefined);
          },
        );
        mockCacheManager.get.mockResolvedValue(null);
        mockCacheManager.set.mockClear();
      });
      afterEach(() => {
        spies.splice(0).forEach((spy) => spy.mockRestore());
        mockPrismaService.products.findMany.mockReset();
        mockPrismaService.products.count.mockReset();
      });

      const list = async (query: any, limit = 2) => {
        const ids: number[] = [];
        for (let page = 1; page <= Math.ceil(catalog.length / limit); page++) {
          const res = await service.findAll({ page, limit, pos_optimized: true, ...query });
          ids.push(...res.data.map((row: any) => row.id));
        }
        return ids;
      };
      const featuredOrder = { featured_first: true, best_selling_first: true, sort_by: 'price_asc' };

      it.each([
        ['price_asc', [4, 5, 3, 2, 6, 1]],
        ['price_desc', [6, 1, 2, 3, 5, 4]],
        ['name_asc', [3, 2, 1, 6, 5, 4]],
        ['name_desc', [4, 5, 6, 1, 2, 3]],
        ['newest', [6, 5, 4, 3, 2, 1]],
      ])('%s ordena todo el catálogo y no solo cada página', async (sort_by, expected) => {
        expect(await list({ sort_by })).toEqual(expected);
      });

      it('más vendidos: primero los que más venden y luego los más recientes', async () => {
        rank = new Map([[2, 0], [5, 1]]);
        expect(await list({ sort_by: 'best_selling' })).toEqual([2, 5, 6, 4, 3, 1]);
      });

      it('más vendidos no se pierde en catálogos muy grandes', async () => {
        rank = new Map([[2, 0], [5, 1]]);
        mockPrismaService.products.count.mockResolvedValue(20_000);
        expect(await list({ sort_by: 'best_selling' })).toEqual([2, 5, 6, 4, 3, 1]);
      });

      it('destacados y más vendidos: el resto va de menor a mayor precio', async () => {
        rank = new Map([[1, 0]]);
        expect(await list(featuredOrder)).toEqual([6, 1, 4, 5, 3, 2]);
      });

      it('destacados y más vendidos en una tienda sin ventas: destacados → menor precio', async () => {
        expect(await list(featuredOrder)).toEqual([6, 4, 5, 3, 2, 1]);
      });

      it('sin sort_by el resto sigue por los más recientes (otras pantallas no cambian)', async () => {
        rank = new Map([[1, 0]]);
        expect(await list({ featured_first: true, best_selling_first: true })).toEqual([6, 1, 5, 4, 3, 2]);
      });

      it('la promoción vigente cuenta: ordena por el precio que muestra la tarjeta', async () => {
        spyOnService('loadListingPromotions').mockResolvedValue([{ id: 9 }]);
        const engine = (service as any).promotionEngine;
        const original = engine.findActiveAutoPromotionsForProducts;
        engine.findActiveAutoPromotionsForProducts = jest.fn(async (inputs: any[]) =>
          new Map(
            inputs
              .filter((input) => input.product_id === 1)
              .map((input) => [1, { promotional_price: input.unit_price / 10 }]),
          ),
        );
        try {
          expect(await list({ sort_by: 'price_asc' })).toEqual([1, 4, 5, 3, 2, 6]);
        } finally {
          engine.findActiveAutoPromotionsForProducts = original;
        }
      });

      it('con búsqueda el orden elegido manda sobre la relevancia y no pierde resultados', async () => {
        spyOnService('resolveSmartSearchFor')
          .mockResolvedValue({ path: 'trigram', smartAllowed: true });
        const ranked = spyOnService('searchIdsRankedTrigram')
          .mockResolvedValue({ pageIds: [1, 2, 4], total: 3 });
        const res = await service.findAll({
          page: 1, limit: 2, pos_optimized: true, search: 'zapato', sort_by: 'price_asc',
        } as any);
        expect(res.data.map((row: any) => row.id)).toEqual([4, 2]);
        expect(res.meta.total).toBe(3);
        expect(ranked).toHaveBeenCalledWith(expect.objectContaining({ skip: 0 }));
      });

      it('la página 2 reusa el orden de la primera; la primera siempre recalcula', async () => {
        mockCacheManager.get.mockResolvedValue({ ids: [1, 2, 3, 4, 5, 6], total: 6 });
        const page = async (n: number) =>
          (await service.findAll({ page: n, limit: 2, pos_optimized: true, sort_by: 'price_asc' } as any))
            .data.map((row: any) => row.id);
        expect(await page(1)).toEqual([4, 5]);
        expect(await page(2)).toEqual([3, 4]);
      });

      it('QUI-1535: los productos sin precio van al final, también al ordenar de mayor a menor', async () => {
        const free = { id: 7, name: 'Sin precio', base_price: 0, created_at: day(7), is_featured: false, stock_levels: [] };
        catalog.push(free);
        try {
          expect(await list({ sort_by: 'price_asc' })).toEqual([4, 5, 3, 2, 6, 1, 7]);
          expect(await list({ sort_by: 'price_desc' })).toEqual([6, 1, 2, 3, 5, 4, 7]);
        } finally {
          catalog.pop();
        }
      });

      it.each([{ pos_optimized: true }, { include_variants: true }])(
        'QUI-1535: con variantes devuelve el precio por el que ordena, con promoción (%j)',
        async (mode) => {
          const engine = (service as any).promotionEngine;
          const original = engine.findActiveAutoPromotionsForProducts;
          spyOnService('loadListingPromotions').mockResolvedValue([{ id: 1 }]);
          engine.findActiveAutoPromotionsForProducts = jest.fn(async (inputs: any[]) =>
            new Map(inputs.filter((p) => p.product_id === 4)
              .map((p) => [4, { promotional_price: p.unit_price / 2 }])),
          );
          try {
            const res = await service.findAll({ page: 1, limit: 10, sort_by: 'price_asc', ...mode } as any);
            const row = (id: number): any => res.data.find((product: any) => product.id === id);
            expect(res.data[0].id).toBe(4);
            expect(row(4).variants_price).toEqual({ price: 250, regular_price: 500, from: true });
            expect(row(1).variants_price).toBeNull();
          } finally {
            engine.findActiveAutoPromotionsForProducts = original;
          }
        },
      );

      it('QUI-1535: por encima del tope, los sin precio también van al final y no se repite ni falta ninguno', async () => {
        const rows = [
          ...[10, 20, 30].map((base_price, i) => ({ id: i + 1, base_price })),
          { id: 8, base_price: 0 },
          { id: 9, base_price: 0 },
        ];
        const inSegment = (where: any) =>
          rows.filter((row) =>
            where.AND[1].base_price.gt === 0 ? row.base_price > 0 : row.base_price <= 0,
          );
        mockPrismaService.products.count.mockImplementation(async ({ where }: any) => inSegment(where).length);
        mockPrismaService.products.findMany.mockImplementation(async ({ where, skip, take }: any) =>
          inSegment(where).slice(skip, skip + take),
        );
        const seen: number[] = [];
        for (const skip of [0, 2, 4]) {
          seen.push(...(await (service as any).resolveCheapestPageIds({}, skip, 2)));
        }
        expect(seen).toEqual([1, 2, 3, 8, 9]);
      });

      it('un catálogo por encima del tope se ordena en la base, sin leerlo entero', async () => {
        mockPrismaService.products.count.mockResolvedValue(10_001);
        await service.findAll({ page: 1, limit: 2, pos_optimized: true, sort_by: 'price_asc' } as any);
        const [ids, page] = mockPrismaService.products.findMany.mock.calls.map(([args]: any) => args);
        expect(mockPrismaService.products.findMany).toHaveBeenCalledTimes(2);
        expect(page.where.id.in).toHaveLength(2);
        expect(ids).toMatchObject({
          select: { id: true },
          take: 2,
          orderBy: [{ base_price: 'asc' }, { created_at: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
        });
      });
    });

    describe('S13 — la subconsulta de receta corre solo donde se usa', () => {
      const list = async (
        industries: string[] | null,
        activeRecipe: { id: number } | null,
        query: any,
      ) => {
        const rows = [
          { id: 1, name: 'Camiseta', stock_levels: [], is_batch_produced: true, _count: {} },
        ];
        mockPrismaService.products.findMany.mockResolvedValue(rows);
        mockPrismaService.products.count.mockResolvedValue(rows.length);
        mockPrismaService.stores.findUnique.mockResolvedValue({
          default_location_id: 1,
          industries,
        });
        mockPrismaService.recipes.findFirst.mockResolvedValue(activeRecipe);
        mockPrismaService.recipes.findFirst.mockClear();
        mockPrismaService.products.findMany.mockClear();
        const res = await service.findAll({ page: 1, limit: 10, ...query });
        return {
          res,
          args: mockPrismaService.products.findMany.mock.calls[0][0],
        };
      };

      afterEach(() => {
        mockPrismaService.recipes.findFirst.mockResolvedValue({ id: 1 });
      });

      it.each([
        ['retail', ['retail']],
        ['sin industrias (default retail)', []],
        ['restaurante sin recetas todavía', ['restaurant']],
      ])('%s sin recetas activas: ni el listado ni el POS piden recetas y el POS conserva is_producible por is_batch_produced', async (_n, industries) => {
        for (const query of [{}, { pos_optimized: true }]) {
          const { res, args } = await list(industries, null, query);
          if (query.pos_optimized) {
            expect(mockPrismaService.recipes.findFirst).not.toHaveBeenCalled();
          } else {
            expect(mockPrismaService.recipes.findFirst).toHaveBeenCalledWith({
              where: { store_id: 1, is_active: true },
              select: { id: true },
            });
          }
          expect(args.include).not.toHaveProperty('recipes');
          if (query.pos_optimized) {
            expect((res.data[0] as any).is_producible).toBe(true);
          }
        }
      });

      it('con alguna receta activa pide la subconsulta en cualquier industria, también retail', async () => {
        for (const industries of [['restaurant'], ['manufacturing'], ['retail'], []]) {
          const { args } = await list(industries, { id: 7 }, {});
          expect(args.include.recipes).toEqual({
            where: { is_active: true },
            select: { id: true },
            take: 1,
          });
        }
      });
    });
  });

  /**
   * Vexi (`get_product_pricing`) calcula `price_with_tax` con
   * `getEffectiveTaxRate` sobre la fila de `findProductPricingForAgent`. Si el
   * select no trae `is_inclusive`, un producto con IVA incluido se lee como IVA
   * adicional y Vexi le suma el 19 % encima. La fila se proyecta con el select
   * REAL: solo llega lo que el select pide, como en Prisma. Spec S11.
   */
  describe('findProductPricingForAgent — IVA incluido', () => {
    const project = (row: any, select: any): any => {
      if (row == null || typeof row !== 'object') return row;
      if (Array.isArray(row)) return row.map((r) => project(r, select));
      const out: any = {};
      for (const [key, rule] of Object.entries(select ?? {})) {
        if (!(key in row)) continue;
        const nested = (rule as any)?.select;
        out[key] = nested ? project(row[key], nested) : row[key];
      }
      return out;
    };

    const dbRow = {
        id: 1,
        base_price: 11900,
        is_on_sale: false,
        sale_price: null,
        product_tax_assignments: [
          {
            is_inclusive: true,
            tax_categories: {
              is_inclusive: true,
              tax_rates: [{ rate: 0.19, name: 'IVA 19%', is_inclusive: true }],
            },
          },
        ],
      };

    it('un producto con IVA incluido no suma impuesto en el precio de Vexi', async () => {
      mockPrismaService.products.findFirst.mockImplementation(({ select }: any) =>
        Promise.resolve(project(dbRow, select)),
      );

      const product = await service.findProductPricingForAgent(1);

      expect(service.getEffectiveTaxRate(product)).toBe(0);
    });

    it('find_product tampoco suma impuesto a un producto con IVA incluido', async () => {
      mockPrismaService.products.findMany.mockImplementation(({ select }: any) =>
        Promise.resolve([project(dbRow, select)]),
      );

      const [card] = await service.findProductCardsForAgent([1]);

      expect(service.getEffectiveTaxRate(card)).toBe(0);
    });
  });

  describe('findOne', () => {
    it('should return a product by ID', async () => {
      const storedProduct = {
        id: 1,
        store_id: 1,
        name: 'Test Product',
        base_price: 99.99,
        state: ProductState.ACTIVE,
        // The reader reduces over stock_levels to derive the stock totals, so
        // the relation must exist even when empty.
        stock_levels: [],
        product_variants: [],
        product_images: [],
        product_categories: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };

      // findFirst, not findUnique: the read carries `state: { not: archived }`
      // alongside the id, which findUnique cannot express.
      mockPrismaService.products.findFirst.mockResolvedValue(storedProduct);

      const result = await service.findOne(1);

      // Doble cinturón de tenant: el cliente Prisma ya inyecta store_id, y
      // findOne lo vuelve a poner desde el contexto ALS salvo super admin —
      // un super admin sale del scope del cliente, así que la cláusula
      // explícita es la que impide leer productos de otra tienda.
      expect(mockPrismaService.products.findFirst).toHaveBeenCalledWith({
        where: { id: 1, state: { not: ProductState.ARCHIVED }, store_id: 1 },
        include: expect.any(Object),
      });
      // findOne returns an enriched projection: identity plus derived stock.
      expect(result).toEqual(
        expect.objectContaining({
          id: 1,
          name: 'Test Product',
          base_price: 99.99,
          total_stock_available: 0,
          total_stock_reserved: 0,
        }),
      );
    });

    it('should throw VendixHttpException if product not found', async () => {
      mockPrismaService.products.findFirst.mockResolvedValue(null);

      await expect(service.findOne(999)).rejects.toThrow(VendixHttpException);
    });

    // QUI-1097: abrir por URL un producto eliminado dice que fue eliminado.
    it('un producto archivado de la tienda responde PROD_ARCHIVED_001 (no PROD_FIND_001)', async () => {
      mockPrismaService.products.findFirst.mockImplementation(({ where }) =>
        Promise.resolve(where.state === ProductState.ARCHIVED ? { id: 5 } : null),
      );

      await expect(service.findOne(5)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'PROD_ARCHIVED_001' }),
      });
      expect(mockPrismaService.products.findFirst).toHaveBeenLastCalledWith({
        where: { id: 5, state: ProductState.ARCHIVED, store_id: 1 },
        select: { id: true },
      });
    });

    // The edit form patches both fields from this read: a missing one shows "No es un
    // alquiler" / minutes, and saving the form would silently overwrite the stored value.
    it('returns the rental pricing mode and the duration unit of a station service', async () => {
      mockPrismaService.products.findFirst.mockResolvedValue({
        id: 7,
        store_id: 1,
        name: 'Alquiler Sala',
        base_price: 0,
        state: ProductState.ACTIVE,
        product_type: 'service',
        requires_station: true,
        service_duration_minutes: 120,
        service_duration_unit: 'hour',
        rental_pricing_mode: 'station_rate',
        stock_levels: [],
        product_variants: [],
        product_images: [],
        product_categories: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      });

      const result = await service.findOne(7);

      expect(result).toEqual(
        expect.objectContaining({
          service_duration_minutes: 120,
          service_duration_unit: 'hour',
          rental_pricing_mode: 'station_rate',
        }),
      );
    });
  });

  // El editor reenvía al guardar lo que leyó del detalle.
  describe('excluido de IVA y categoría fiscal: abrir, editar y guardar', () => {
    let row: any;

    beforeEach(() => {
      row = {
        id: 9,
        store_id: 1,
        name: 'Huevos',
        slug: 'huevos',
        base_price: 100,
        state: ProductState.ACTIVE,
        iva_excluded: true,
        fiscal_category_code: 'HUEVOS',
        stock_levels: [],
        product_variants: [],
        product_images: [],
        product_categories: [],
        product_tax_assignments: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };
      // Sin impuestos asignados: otros casos dejan un IVA programado en el doble.
      mockPrismaService.product_tax_assignments.findMany.mockResolvedValue([]);
      mockPrismaService.tax_categories.findMany.mockResolvedValue([]);
      mockPrismaService.products.findFirst.mockImplementation(async () => ({ ...row }));
      mockPrismaService.products.update.mockImplementation(async ({ data }: any) => {
        row = { ...row, ...data };
        return row;
      });
      mockPrismaService.$transaction.mockImplementation((callback) =>
        callback(mockPrismaService),
      );
    });

    /** Lo fiscal, tal como el editor lo lee del detalle y lo envía. */
    const openEditor = async () => {
      const detail: any = await service.findOne(9);
      return {
        tax_category_ids: detail.product_tax_assignments.map((ta: any) => ta.tax_category_id),
        fiscal_category_code: detail.fiscal_category_code || null,
        iva_excluded: detail.iva_excluded === true,
      };
    };

    it('cambiar solo el precio conserva ambos datos', async () => {
      const form = await openEditor();
      await service.update(9, { ...form, base_price: 150 } as UpdateProductDto);

      expect(row).toMatchObject({
        base_price: 150,
        iva_excluded: true,
        fiscal_category_code: 'HUEVOS',
      });
      expect(await openEditor()).toEqual(form);
    });

    it('apagar la marca a propósito sí la quita', async () => {
      const form = await openEditor();
      await service.update(9, { ...form, iva_excluded: false } as UpdateProductDto);

      expect(await openEditor()).toEqual({
        ...form,
        iva_excluded: false,
        fiscal_category_code: 'HUEVOS',
      });
    });
  });

  // Mismo recorrido que el editor: lee el detalle, cambia algo y reenvía todo.
  describe('cuenta de ingreso, venta suelta y producción: abrir, editar y guardar', () => {
    let row: any;
    let variants: any[];

    beforeEach(() => {
      variants = [];
      row = {
        id: 9,
        store_id: 1,
        name: 'Gaseosa',
        slug: 'gaseosa',
        sku: 'GAS',
        base_price: 100,
        state: ProductState.ACTIVE,
        account_code: '413550',
        has_multiple_price_tiers: true,
        offer_loose_unit: false,
        is_batch_produced: true,
        production_site: 'plant',
        production_plant_id: 4,
        is_eligible_for_home_service: true,
        stock_levels: [],
        product_images: [],
        product_categories: [],
        product_tax_assignments: [],
      };
      mockAutoEntryService.validateProductAccountCodes.mockClear();
      mockPrismaService.product_tax_assignments.findMany.mockResolvedValue([]);
      mockPrismaService.tax_categories.findMany.mockResolvedValue([]);
      mockPrismaService.stock_reservations.findFirst.mockResolvedValue(null);
      mockPrismaService.manufacturing_plants.findFirst.mockResolvedValue({ id: 4 });
      mockPrismaService.products.findFirst.mockImplementation(async () => ({
        ...row,
        product_variants: variants.map((v) => ({ ...v })),
        _count: { product_variants: variants.length, product_images: 0, reviews: 0 },
      }));
      mockPrismaService.products.update.mockImplementation(async ({ data }: any) => {
        row = { ...row, ...data };
        return row;
      });
      mockPrismaService.product_variants.findMany.mockImplementation(async () =>
        variants.map((v) => ({ ...v })),
      );
      mockPrismaService.product_variants.count.mockImplementation(async () => variants.length);
      mockVariantService.updateVariant.mockImplementation(async (id: number, data: any) => {
        variants = variants.map((v) => (v.id === id ? { ...v, ...data } : v));
        return variants.find((v) => v.id === id);
      });
      mockPrismaService.$transaction.mockImplementation((callback) =>
        callback(mockPrismaService),
      );
    });

    afterEach(() => {
      mockPrismaService.product_variants.findMany.mockReset();
      mockPrismaService.product_variants.count.mockReset();
      mockVariantService.updateVariant.mockReset();
    });

    /** Lo que el editor arma con el detalle (`patchForm` + `sendProduct`). */
    const openEditor = async () => {
      const detail: any = await service.findOne(9);
      return {
        account_code: detail.account_code || null,
        has_multiple_price_tiers: !!detail.has_multiple_price_tiers,
        offer_loose_unit: detail.has_multiple_price_tiers
          ? detail.offer_loose_unit !== false
          : true,
        is_batch_produced: !!detail.is_batch_produced,
        production_site: detail.production_site || null,
        production_plant_id:
          detail.production_site === 'plant' ? (detail.production_plant_id ?? null) : null,
        is_eligible_for_home_service: !!detail.is_eligible_for_home_service,
        variants: detail.product_variants.map((v: any) => ({
          id: v.id,
          sku: v.sku,
          account_code: v.account_code || null,
        })),
      };
    };
    const save = (dto: any) => service.update(9, dto as UpdateProductDto);

    it('cambiar solo el precio conserva todos los datos', async () => {
      const form = await openEditor();
      await save({ ...form, base_price: 150 });

      expect(row).toMatchObject({
        base_price: 150,
        account_code: '413550',
        offer_loose_unit: false,
        production_site: 'plant',
        production_plant_id: 4,
        is_eligible_for_home_service: true,
      });
      expect(await openEditor()).toEqual(form);
    });

    it('vaciar la cuenta o el sitio a propósito sí los quita', async () => {
      await save({
        ...(await openEditor()),
        account_code: null,
        production_site: 'kitchen',
        production_plant_id: null,
        offer_loose_unit: true,
        is_eligible_for_home_service: false,
      });

      expect(await openEditor()).toMatchObject({
        account_code: null,
        production_site: 'kitchen',
        production_plant_id: null,
        offer_loose_unit: true,
        is_eligible_for_home_service: false,
      });
    });

    it('lo que estaba vacío o apagado no se enciende solo', async () => {
      Object.assign(row, {
        account_code: null,
        production_site: null,
        production_plant_id: null,
        is_batch_produced: false,
        is_eligible_for_home_service: false,
      });
      await save({ ...(await openEditor()), base_price: 150 });

      expect(row).toMatchObject({
        account_code: null,
        production_site: null,
        production_plant_id: null,
        offer_loose_unit: false,
        is_eligible_for_home_service: false,
      });
    });

    it('cada variante conserva su cuenta y solo se quita la que se vacía', async () => {
      Object.assign(row, { has_multiple_price_tiers: false, offer_loose_unit: true });
      variants = [
        { id: 21, product_id: 9, sku: 'GAS-1', account_code: '413505', stock_quantity: 0 },
        { id: 22, product_id: 9, sku: 'GAS-2', account_code: '413510', stock_quantity: 0 },
      ];
      const codes = () => variants.map((v) => v.account_code);

      await save({ ...(await openEditor()), base_price: 150 });
      expect(codes()).toEqual(['413505', '413510']);

      const form = await openEditor();
      form.variants[1].account_code = null;
      await save(form);
      expect(codes()).toEqual(['413505', null]);
    });

    it('una cuenta vieja que ya no existe se reenvía como ya guardada y deja editar', async () => {
      // La regla real vive en AutoEntryService: exime el código ya guardado.
      mockAutoEntryService.validateProductAccountCodes.mockImplementation(
        async (_org: number, codes: any[], options: any) => {
          if (codes.some((c) => c && !options.already_stored.includes(c))) {
            throw new VendixHttpException(ErrorCodes.PROD_VALIDATE_001);
          }
        },
      );
      try {
        await save({ ...(await openEditor()), base_price: 150 });
        expect(row).toMatchObject({ base_price: 150, account_code: '413550' });

        await expect(
          save({ ...(await openEditor()), account_code: '999999' }),
        ).rejects.toThrow(VendixHttpException);
        expect(row.account_code).toBe('413550');
      } finally {
        mockAutoEntryService.validateProductAccountCodes.mockReset();
        mockAutoEntryService.validateProductAccountCodes.mockResolvedValue(undefined);
      }
    });
  });

  describe('update', () => {
    const updateDto: UpdateProductDto = {
      name: 'Updated Product',
      base_price: 149.99,
    };

    it('should update a product successfully', async () => {
      // update() cierra devolviendo findOne(id): la misma fila se lee dos veces
      // (guard de existencia + relectura enriquecida), así que la fixture debe
      // traer las relaciones que el enriquecedor recorre.
      const existingProduct = {
        id: 1,
        store_id: 1,
        name: 'Original Product',
        base_price: 99.99,
        state: ProductState.ACTIVE,
        stock_levels: [],
        product_variants: [],
        product_images: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };

      const updatedProduct = {
        ...existingProduct,
        ...updateDto,
      };

      mockPrismaService.products.findFirst.mockResolvedValue(existingProduct);
      mockPrismaService.$transaction.mockImplementation((callback) => {
        return callback(mockPrismaService);
      });
      mockPrismaService.products.update.mockResolvedValue(updatedProduct);

      const result = await service.update(1, updateDto);

      // Lo que vuelve es la proyección de findOne, no la fila de products.update.
      expect(result).toEqual(expect.objectContaining({ id: 1 }));
      expect(mockPrismaService.products.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: expect.objectContaining({
          name: updateDto.name,
          base_price: updateDto.base_price,
        }),
      });
    });

    // PR 2123 · «Reintentar» cambia la foto de la galería que una variante también usa.
    it('al cambiar la galería conserva el archivo que usa una variante y borra el que nadie usa', async () => {
      const key = (name: string) =>
        `organizations/acme-1/stores/tienda-1/products/${name}.webp`;
      const row = {
        id: 1, store_id: 1, name: 'Camisa', slug: 'camisa', state: ProductState.ACTIVE,
        stock_levels: [], product_variants: [], product_images: [],
        _count: { product_variants: 1, product_images: 3, reviews: 0 },
      };
      // La fila de la variante sigue; la consulta de la galería no la incluye.
      let rows = [
        { image_url: key('compartida'), ofVariant: true },
        { image_url: key('compartida'), ofVariant: false },
        { image_url: key('suelta'), ofVariant: false },
      ];
      const images = mockPrismaService.product_images;
      images.findMany.mockImplementation(async () => rows.filter((r) => !r.ofVariant));
      images.deleteMany.mockImplementation(async () => {
        rows = rows.filter((r) => r.ofVariant);
      });
      images.createMany.mockImplementation(async ({ data }: any) => {
        rows.push(...data.map((d: any) => ({ image_url: d.image_url, ofVariant: false })));
      });
      images.count.mockImplementation(
        async ({ where }: any) => rows.filter((r) => r.image_url === where.image_url).length,
      );
      mockPrismaService.products.findFirst.mockResolvedValue(row);
      mockPrismaService.products.update.mockResolvedValue(row);
      mockPrismaService.$transaction.mockImplementation((callback) => callback(mockPrismaService));
      mockS3Service.deleteFile.mockReset().mockResolvedValue(undefined);
      jest.spyOn(service as any, 'getStoreWithOrgContext').mockResolvedValue({ org: {}, store: {} });
      jest
        .spyOn(service as any, 'handleImageUploads')
        .mockImplementation(async (list: any) => list);

      await service.update(1, { images: [{ image_url: key('nueva'), is_main: true }] });

      expect(rows.map((r) => r.image_url)).toEqual([key('compartida'), key('nueva')]);
      expect(mockS3Service.deleteFile.mock.calls.map(([k]) => k)).toEqual([
        key('suelta'),
        key('thumb_suelta'),
      ]);
    });

    it('si el guardado se rechaza después de quitar una foto, su archivo no se borra', async () => {
      const key = 'organizations/acme-1/stores/tienda-1/products/suelta.webp';
      const row = {
        id: 1, store_id: 1, name: 'Camisa', slug: 'camisa', state: ProductState.ACTIVE,
        stock_levels: [], product_variants: [], product_images: [],
        _count: { product_variants: 0, product_images: 1, reviews: 0 },
      };
      const images = mockPrismaService.product_images;
      images.findMany.mockResolvedValue([{ image_url: key }]);
      images.deleteMany.mockResolvedValue({ count: 1 });
      images.count.mockResolvedValue(0);
      mockPrismaService.products.findFirst.mockResolvedValue(row);
      mockPrismaService.products.update.mockResolvedValue(row);
      mockS3Service.deleteFile.mockReset().mockResolvedValue(undefined);
      jest.spyOn(service as any, 'getStoreWithOrgContext').mockResolvedValue({ org: {}, store: {} });
      jest.spyOn(service as any, 'handleImageUploads').mockImplementation(async (list: any) => list);

      // Todo el guardado corre y la base de datos lo rechaza al confirmarlo.
      mockPrismaService.$transaction.mockImplementation(async (callback) => {
        await callback(mockPrismaService);
        throw new Error('commit rechazado');
      });
      await expect(service.update(1, { images: [] })).rejects.toThrow('commit rechazado');
      expect(images.deleteMany).toHaveBeenCalled();
      expect(mockS3Service.deleteFile).not.toHaveBeenCalled();

      mockPrismaService.$transaction.mockImplementation((callback) => callback(mockPrismaService));
      await service.update(1, { images: [] });
      expect(mockS3Service.deleteFile).toHaveBeenCalledWith(key);
    });

    // QUI-1119 — borrar el SKU y guardar decía "guardado" pero no lo borraba.
    describe('borrar el SKU (QUI-1119)', () => {
      const existing = {
        id: 1,
        store_id: 1,
        name: 'Camisa',
        sku: 'ABC-001',
        base_price: 99.99,
        state: ProductState.ACTIVE,
        stock_levels: [],
        product_variants: [],
        product_images: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };

      beforeEach(() => {
        mockPrismaService.$transaction.mockImplementation((callback) =>
          callback(mockPrismaService),
        );
        mockPrismaService.products.findFirst.mockResolvedValue(existing);
        mockPrismaService.products.update.mockResolvedValue({
          ...existing,
          sku: null,
        });
      });

      it("sku '' sin variantes: guarda null (no '') y no busca duplicados", async () => {
        mockPrismaService.product_variants.count.mockResolvedValue(0);

        await service.update(1, { sku: '' } as UpdateProductDto);

        expect(mockPrismaService.products.update).toHaveBeenCalledWith({
          where: { id: 1 },
          data: expect.objectContaining({ sku: null }),
        });
        const skuLookups = mockPrismaService.products.findFirst.mock.calls
          .map(([args]) => args?.where)
          .filter((where) => where && 'sku' in where);
        expect(skuLookups).toHaveLength(0);
      });

      it('sku solo espacios: también se guarda null', async () => {
        mockPrismaService.product_variants.count.mockResolvedValue(0);

        await service.update(1, { sku: '   ' } as UpdateProductDto);

        expect(mockPrismaService.products.update).toHaveBeenCalledWith({
          where: { id: 1 },
          data: expect.objectContaining({ sku: null }),
        });
      });

      it('con variantes existentes: rechaza con PROD_VALIDATE_002 y no guarda', async () => {
        mockPrismaService.product_variants.count.mockResolvedValue(2);

        await expect(
          service.update(1, { sku: '' } as UpdateProductDto),
        ).rejects.toMatchObject({ errorCode: 'PROD_VALIDATE_002' });
        expect(mockPrismaService.products.update).not.toHaveBeenCalled();
      });

      it('con variantes en el payload: rechaza aunque el producto tenía SKU', async () => {
        await expect(
          service.update(1, {
            sku: '',
            variants: [{ sku: 'ABC-001-R', price_override: 10 }],
          } as unknown as UpdateProductDto),
        ).rejects.toMatchObject({ errorCode: 'PROD_VALIDATE_002' });
        expect(mockPrismaService.products.update).not.toHaveBeenCalled();
      });

      it('sin sku en el payload: no toca el SKU guardado', async () => {
        await service.update(1, { name: 'Camisa azul' } as UpdateProductDto);

        const data = mockPrismaService.products.update.mock.calls[0][0].data;
        expect(data).not.toHaveProperty('sku');
      });

      it('cambiar el SKU por otro valor sigue guardándolo', async () => {
        mockPrismaService.products.findFirst.mockImplementation(({ where }) =>
          Promise.resolve(where?.sku ? null : existing),
        );

        await service.update(1, { sku: 'XYZ-002' } as UpdateProductDto);

        expect(mockPrismaService.products.update).toHaveBeenCalledWith({
          where: { id: 1 },
          data: expect.objectContaining({ sku: 'XYZ-002' }),
        });
      });
    });

    // QUI-1097 — «Archivado» = eliminado (soft delete): archivar solo por
    // `remove()` y un archivado nunca vuelve a otro estado.
    describe('archivado = eliminado (QUI-1097)', () => {
      const existing = {
        id: 1,
        store_id: 1,
        name: 'Tour en lancha',
        base_price: 99.99,
        state: ProductState.ACTIVE,
        stock_levels: [],
        product_variants: [],
        product_images: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };

      beforeEach(() => {
        mockPrismaService.$transaction.mockImplementation((callback) =>
          callback(mockPrismaService),
        );
      });

      it('rechaza archivar desde update con PROD_ARCHIVE_VIA_DELETE_001 y no escribe', async () => {
        mockPrismaService.products.findFirst.mockResolvedValue(existing);

        await expect(
          service.update(1, { state: ProductState.ARCHIVED } as UpdateProductDto),
        ).rejects.toMatchObject({
          response: expect.objectContaining({
            error_code: 'PROD_ARCHIVE_VIA_DELETE_001',
          }),
        });
        expect(mockPrismaService.products.update).not.toHaveBeenCalled();
      });

      it.each([ProductState.ACTIVE, ProductState.INACTIVE])(
        'un producto archivado no pasa a %s: PROD_ARCHIVED_001 y no escribe',
        async (target) => {
          // La guardia (no archivado) no lo encuentra; la segunda lectura sí
          // lo ve archivado en la misma tienda.
          mockPrismaService.products.findFirst.mockImplementation(({ where }) =>
            Promise.resolve(
              where.state === ProductState.ARCHIVED
                ? { id: 1 }
                : null,
            ),
          );

          await expect(
            service.update(1, { state: target } as UpdateProductDto),
          ).rejects.toMatchObject({
            response: expect.objectContaining({
              error_code: 'PROD_ARCHIVED_001',
              message: 'Este producto fue eliminado: no se puede abrir, editar ni cambiar de estado.',
            }),
          });
          expect(mockPrismaService.products.findFirst).toHaveBeenLastCalledWith({
            where: { id: 1, state: ProductState.ARCHIVED, store_id: 1 },
            select: { id: true },
          });
          expect(mockPrismaService.products.update).not.toHaveBeenCalled();
        },
      );

      it('un id que no existe sigue respondiendo PROD_FIND_001', async () => {
        mockPrismaService.products.findFirst.mockResolvedValue(null);

        await expect(
          service.update(999, { name: 'X' } as UpdateProductDto),
        ).rejects.toMatchObject({
          response: expect.objectContaining({ error_code: 'PROD_FIND_001' }),
        });
      });

      it('un update normal sigue releyendo con findOne (oculta archivados)', async () => {
        mockPrismaService.products.findFirst.mockResolvedValue(existing);
        mockPrismaService.products.update.mockResolvedValue({
          ...existing,
          name: 'Otro nombre',
        });

        const result = await service.update(1, {
          name: 'Otro nombre',
        } as UpdateProductDto);

        expect(result).toEqual(
          expect.objectContaining({ id: 1, state: ProductState.ACTIVE }),
        );
        expect(mockPrismaService.products.findFirst).toHaveBeenLastCalledWith({
          where: { id: 1, state: { not: ProductState.ARCHIVED }, store_id: 1 },
          include: expect.any(Object),
        });
      });
    });

    // QUI-575 (decisión 24A): con un separado, un traslado o una remisión
    // activa el producto se guarda si el cambio no toca su inventario.
    describe('reservas activas del producto (QUI-575, decisión 24A)', () => {
      const existing = {
        id: 1,
        store_id: 1,
        name: 'Bicicleta',
        base_price: 100,
        state: ProductState.ACTIVE,
        product_type: 'physical',
        stock_quantity: 5,
        track_inventory: true,
        stock_uom_id: null,
        requires_serial_numbers: false,
        requires_batch_tracking: false,
        stock_levels: [],
        product_variants: [],
        product_images: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };

      beforeEach(() => {
        mockPrismaService.$transaction.mockImplementation((callback) =>
          callback(mockPrismaService),
        );
        mockPrismaService.products.findFirst.mockResolvedValue(existing);
        mockPrismaService.products.update.mockResolvedValue(existing);
        // Un separado activo sobre la fila base del producto.
        mockPrismaService.stock_reservations.findFirst.mockResolvedValue({
          id: 77,
        });
        mockPrismaService.product_variants.count.mockResolvedValue(0);
      });

      afterEach(() => {
        mockPrismaService.stock_reservations.findFirst.mockReset();
        mockPrismaService.product_variants.count.mockReset();
      });

      const rejection = async (dto: UpdateProductDto) => {
        let thrown: any;
        await service.update(1, dto).catch((error) => {
          thrown = error;
        });
        return thrown;
      };

      it('guardar el precio con un separado activo: pasa', async () => {
        await service.update(1, {
          base_price: 120,
          // El editor reenvía el formulario entero: el eco del inventario no
          // cuenta como cambio.
          stock_quantity: 5,
          track_inventory: true,
          product_type: 'physical',
          requires_serial_numbers: false,
        } as unknown as UpdateProductDto);

        expect(mockPrismaService.products.update).toHaveBeenCalledWith({
          where: { id: 1 },
          data: expect.objectContaining({ base_price: 120 }),
        });
        expect(mockStockLevelManager.updateStock).not.toHaveBeenCalled();
      });

      it('cambiar el stock con un separado: 409 PROD_HAS_RESERVATIONS_001 y nada se escribe', async () => {
        const thrown = await rejection({
          base_price: 120,
          stock_quantity: 8,
        } as UpdateProductDto);

        expect(thrown).toBeInstanceOf(VendixHttpException);
        expect(thrown.errorCode).toBe(
          ErrorCodes.PROD_HAS_RESERVATIONS_001.code,
        );
        expect(thrown.getStatus()).toBe(409);
        expect(thrown.getResponse()).toEqual(
          expect.objectContaining({
            message: expect.stringContaining(
              'entrega o anula el separado, traslado o remisión',
            ),
            details: { reserved_inventory_fields: ['stock_quantity'] },
          }),
        );
        expect(mockPrismaService.products.update).not.toHaveBeenCalled();
        expect(mockStockLevelManager.updateStock).not.toHaveBeenCalled();
      });

      it('apagar el control de inventario con reservas: bloquea', async () => {
        const thrown = await rejection({
          track_inventory: false,
        } as UpdateProductDto);

        expect(thrown.errorCode).toBe(
          ErrorCodes.PROD_HAS_RESERVATIONS_001.code,
        );
        expect(thrown.getResponse().details).toEqual({
          reserved_inventory_fields: ['track_inventory'],
        });
        expect(mockPrismaService.products.update).not.toHaveBeenCalled();
      });

      // QUI-1097: archivar desde Editar ya no existe; se rechaza antes de
      // mirar reservas (archivar solo por `remove()`).
      it('archivar desde Editar con reservas: sigue bloqueado', async () => {
        const thrown = await rejection({
          state: ProductState.ARCHIVED,
        } as UpdateProductDto);

        expect(thrown.errorCode).toBe(
          ErrorCodes.PROD_ARCHIVE_VIA_DELETE_001.code,
        );
        expect(mockPrismaService.products.update).not.toHaveBeenCalled();
      });

      it('sin reservas activas el guardado sigue igual', async () => {
        mockPrismaService.stock_reservations.findFirst.mockResolvedValue(null);

        await service.update(1, { track_inventory: false } as UpdateProductDto);

        // Solo cuentan las reservas activas de la fila base del producto.
        expect(mockPrismaService.stock_reservations.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { product_id: 1, product_variant_id: null, status: 'active' },
          }),
        );
        expect(mockPrismaService.products.update).toHaveBeenCalled();
      });
    });

    // QUI-754 review #1482 r3 P2-2: guardia optimista de los ajustes masivos.
    describe('expected_values (guardia optimista)', () => {
      const existing = {
        id: 1,
        store_id: 1,
        name: 'Arroz',
        base_price: 1000,
        cost_price: 600,
        state: ProductState.ACTIVE,
        stock_levels: [],
        product_variants: [],
        product_images: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };

      beforeEach(() => {
        mockPrismaService.products.findFirst.mockResolvedValue(existing);
        mockPrismaService.$transaction.mockImplementation((callback) =>
          callback(mockPrismaService),
        );
        mockPrismaService.products.update.mockResolvedValue({
          ...existing,
          cost_price: 660,
        });
      });

      it('compara el valor esperado dentro de la transacción y luego escribe', async () => {
        mockPrismaService.products.updateMany.mockResolvedValue({ count: 1 });

        await service.update(1, { cost_price: 660 } as UpdateProductDto, {
          lean: true,
          expected_values: { cost_price: 600 },
        });

        expect(mockPrismaService.products.updateMany).toHaveBeenCalledWith({
          where: { id: 1, store_id: 1, cost_price: 600 },
          data: { updated_at: expect.any(Date) },
        });
        expect(mockPrismaService.products.update).toHaveBeenCalled();
      });

      it('si el valor cambió, falla con 409 y no escribe el producto', async () => {
        mockPrismaService.products.updateMany.mockResolvedValue({ count: 0 });

        const error = await service
          .update(1, { cost_price: 660 } as UpdateProductDto, {
            lean: true,
            expected_values: { cost_price: 600 },
          })
          .catch((e) => e);

        expect(error).toBeInstanceOf(VendixHttpException);
        expect(error.getStatus()).toBe(409);
        expect(error.getResponse().message).toContain(
          'El precio de este producto cambió mientras se aplicaba el ajuste',
        );
        expect(mockPrismaService.products.update).not.toHaveBeenCalled();
      });

      // Review #1482 r8 P3-2: ADD/REMOVE masivo de categorías como delta.
      it('category_delta: inserta las que faltan con skipDuplicates y borra solo las indicadas, con scope de tienda', async () => {
        mockPrismaService.categories.count.mockResolvedValue(1);

        await service.update(1, {} as UpdateProductDto, {
          lean: true,
          category_delta: { add: [5], remove: [2] },
        });

        expect(mockPrismaService.product_categories.deleteMany).toHaveBeenCalledWith({
          where: {
            product_id: 1,
            category_id: { in: [2] },
            products: { store_id: 1 },
          },
        });
        expect(mockPrismaService.categories.count).toHaveBeenCalledWith({
          where: { id: { in: [5] }, store_id: 1 },
        });
        expect(mockPrismaService.product_categories.createMany).toHaveBeenCalledWith({
          data: [{ product_id: 1, category_id: 5 }],
          skipDuplicates: true,
        });
        // Nunca un borrado del conjunto completo.
        expect(
          mockPrismaService.product_categories.deleteMany,
        ).not.toHaveBeenCalledWith({ where: { product_id: 1 } });
      });

      it('category_delta con una categoría de otra tienda ⇒ 400 y no inserta', async () => {
        mockPrismaService.categories.count.mockResolvedValue(0);

        const error = await service
          .update(1, {} as UpdateProductDto, {
            lean: true,
            category_delta: { add: [99], remove: [] },
          })
          .catch((e) => e);

        expect(error).toBeInstanceOf(VendixHttpException);
        expect(error.getStatus()).toBe(400);
        expect(mockPrismaService.product_categories.createMany).not.toHaveBeenCalled();
      });

      it('sin expected_values no hay guardia (edición normal)', async () => {
        await service.update(1, { cost_price: 660 } as UpdateProductDto, {
          lean: true,
        });
        expect(mockPrismaService.products.updateMany).not.toHaveBeenCalled();
        expect(mockPrismaService.products.update).toHaveBeenCalled();
      });
    });

    it('should throw VendixHttpException if product to update not found', async () => {
      mockPrismaService.products.findFirst.mockResolvedValue(null);

      await expect(service.update(999, updateDto)).rejects.toThrow(
        VendixHttpException,
      );
    });

    it('should handle slug changes', async () => {
      const updateWithSlug: UpdateProductDto = {
        name: 'New Product Name',
        slug: 'new-product-slug',
      };

      const existingProduct = {
        id: 1,
        store_id: 1,
        name: 'Original Product',
        slug: 'original-product',
        state: ProductState.ACTIVE,
        stock_levels: [],
        product_variants: [],
        product_images: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };

      // 1ª llamada: el producto a actualizar. 2ª: el chequeo de unicidad del
      // slug dentro de la tienda (null = libre). 3ª: la lectura de organización
      // y categoría para el evento de reindexado. 4ª: la relectura de findOne
      // con la que update() cierra. Todas son findFirst — findUnique no puede
      // expresar el filtro de estado ni el scope de tienda.
      mockPrismaService.products.findFirst
        .mockResolvedValueOnce(existingProduct)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          stores: { organization_id: 1 },
          product_categories: [],
        })
        .mockResolvedValueOnce(existingProduct);
      mockPrismaService.$transaction.mockImplementation((callback) => {
        return callback(mockPrismaService);
      });

      await service.update(1, updateWithSlug);

      expect(mockPrismaService.products.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: expect.objectContaining({
          slug: 'new-product-slug',
        }),
      });
    });
  });

  describe('insumos nunca se publican en ecommerce (sanitizeIngredientPayload)', () => {
    const sanitize = (dto: any, existing?: boolean | null) =>
      (service as any).sanitizeIngredientPayload(dto, existing);

    it('insumo vendible con ecommerce=true guarda available_for_ecommerce=false e is_featured=false sin tocar is_sellable ni precio', () => {
      const out = sanitize({
        is_ingredient: true,
        is_sellable: true,
        base_price: 50,
        available_for_ecommerce: true,
        is_featured: true,
      });
      expect(out.available_for_ecommerce).toBe(false);
      expect(out.is_featured).toBe(false);
      expect(out.is_sellable).toBe(true);
      expect(out.base_price).toBe(50);
    });

    it('insumo puro sigue neutralizando todo', () => {
      const out = sanitize({
        is_ingredient: true,
        is_sellable: false,
        base_price: 50,
        available_for_ecommerce: true,
        is_featured: true,
      });
      expect(out.base_price).toBe(0);
      expect(out.available_for_ecommerce).toBe(false);
      expect(out.is_featured).toBe(false);
      expect(out.online_purchase_url).toBeNull();
    });

    it('is_ingredient=false explicito no fuerza aunque el existente sea insumo', () => {
      const out = sanitize(
        { is_ingredient: false, available_for_ecommerce: true, is_featured: true },
        true,
      );
      expect(out.available_for_ecommerce).toBe(true);
      expect(out.is_featured).toBe(true);
    });

    it('payload sin is_ingredient sobre producto existente insumo fuerza false', () => {
      const out = sanitize(
        { available_for_ecommerce: true, is_featured: true },
        true,
      );
      expect(out.available_for_ecommerce).toBe(false);
      expect(out.is_featured).toBe(false);
    });

    it('producto normal no se toca', () => {
      const dto = { available_for_ecommerce: true, is_featured: true };
      expect(sanitize(dto, false)).toEqual(dto);
    });

    it('update sin is_ingredient sobre producto ya insumo guarda ecommerce=false', async () => {
      const existingProduct = {
        id: 1,
        store_id: 1,
        name: 'Insumo',
        is_ingredient: true,
        state: ProductState.ACTIVE,
        stock_levels: [],
        product_variants: [],
        product_images: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };
      mockPrismaService.products.findFirst.mockResolvedValue(existingProduct);
      mockPrismaService.$transaction.mockImplementation((cb) =>
        cb(mockPrismaService),
      );
      mockPrismaService.products.update.mockResolvedValue(existingProduct);

      await service.update(1, {
        available_for_ecommerce: true,
        is_featured: true,
      } as UpdateProductDto);

      expect(mockPrismaService.products.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: expect.objectContaining({
          available_for_ecommerce: false,
          is_featured: false,
        }),
      });
    });
  });

  describe('deactivate', () => {
    it('should deactivate a product successfully', async () => {
      const existingProduct = {
        id: 1,
        name: 'Test Product',
        state: ProductState.ACTIVE,
      };

      mockPrismaService.products.findFirst.mockResolvedValue(existingProduct);
      mockPrismaService.products.update.mockResolvedValue({
        ...existingProduct,
        state: ProductState.INACTIVE,
      });

      await service.deactivate(1);

      expect(mockPrismaService.products.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { state: ProductState.INACTIVE, updated_at: expect.any(Date) },
      });
    });

    it('should throw VendixHttpException if product not found', async () => {
      mockPrismaService.products.findFirst.mockResolvedValue(null);

      await expect(service.deactivate(999)).rejects.toThrow(VendixHttpException);
    });
  });

  // Hotelería (H0.2): the "Noche – {type}" product belongs to its room type.
  describe('producto noche de un tipo de habitación', () => {
    const nightProduct = {
      id: 40,
      store_id: 1,
      name: 'Noche – Doble',
      product_type: 'service',
      state: ProductState.ACTIVE,
    };
    const expectOwnedByRoomType = async (promise: Promise<unknown>) => {
      const error = await promise.catch((e) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      expect((error as VendixHttpException).errorCode).toBe(
        'LODGING_UNIT_TYPE_PRODUCT_001',
      );
      expect((error as VendixHttpException).message).toBe(
        'Este servicio pertenece al tipo de habitación "Doble"; edítalo desde Hotelería',
      );
    };

    beforeEach(() => {
      mockPrismaService.products.findFirst.mockResolvedValue(nightProduct);
      mockPrismaService.lodging_unit_types.findFirst.mockResolvedValue({
        name: 'Doble',
      });
    });
    // clearAllMocks keeps implementations: later tests must see no room type.
    afterEach(() => mockPrismaService.lodging_unit_types.findFirst.mockReset());

    it('no se archiva ni se desactiva desde Productos', async () => {
      await expectOwnedByRoomType(service.remove(40));
      await expectOwnedByRoomType(service.deactivate(40));
      expect(mockPrismaService.products.update).not.toHaveBeenCalled();
    });

    it('no se renombra ni cambia de estado desde Productos', async () => {
      await expectOwnedByRoomType(service.update(40, { name: 'Otro' }));
      await expectOwnedByRoomType(
        service.update(40, { state: ProductState.INACTIVE }),
      );
      expect(mockPrismaService.products.update).not.toHaveBeenCalled();
    });

    it('el precio sí se edita desde Productos sin consultar el tipo', async () => {
      await service.update(40, { base_price: 300000 }).catch(() => undefined);
      expect(mockPrismaService.lodging_unit_types.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    // `remove` is a LOGICAL delete: it archives. A product is referenced by
    // order_items, invoice_items and inventory_transactions, so physically
    // deleting the row would orphan historical documents. Hard deletion lives
    // behind a separate `admin_delete` path with its own permission.
    it('should archive the product instead of deleting the row', async () => {
      const existingProduct = {
        id: 1,
        store_id: 1,
        name: 'Test Product',
        state: ProductState.ACTIVE,
        stock_levels: [],
        product_variants: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };

      // remove() delegates existence checking to findOne(), which reads through
      // findFirst and enriches with stock — hence the relations above.
      mockPrismaService.products.findFirst.mockResolvedValue(existingProduct);
      mockPrismaService.$transaction.mockImplementation((callback) => {
        return callback(mockPrismaService);
      });
      mockPrismaService.products.update.mockResolvedValue({
        ...existingProduct,
        state: 'archived',
      });

      await service.remove(1);

      expect(mockPrismaService.products.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { state: 'archived', updated_at: expect.any(Date) },
      });
      expect(mockPrismaService.products.delete).not.toHaveBeenCalled();
    });

    it('should throw VendixHttpException if product to delete not found', async () => {
      mockPrismaService.products.findFirst.mockResolvedValue(null);

      await expect(service.remove(999)).rejects.toThrow(VendixHttpException);
    });
  });

  // ===========================================================================
  // D.4 / D.7 / D.8 — archivar con existencias
  // ===========================================================================
  // El defecto de origen: archivar dejaba las existencias colgando invisibles y
  // el promedio ponderado las seguía contando, así que recomprar un producto
  // «borrado» lo costeaba contra inventario fantasma. La decisión es castigar
  // el inventario al archivar; lo que estos tests protegen es que el castigo
  // sea VISIBLE y CONSENTIDO antes de ocurrir, y trazable después.
  describe('remove — castigo de inventario del archivado (D.4/D.7/D.8)', () => {
    const productWithStock = {
      id: 7,
      store_id: 1,
      name: 'Cerveza 330ml',
      sku: 'CER-330',
      state: 'active',
      cost_price: 1200,
      stock_quantity: 30,
      track_inventory: true,
    };

    const stockRow = (overrides: any = {}) => ({
      product_id: 7,
      location_id: 4,
      product_variant_id: null,
      quantity_on_hand: 30,
      cost_per_unit: 1000,
      inventory_locations: { id: 4, name: 'Bodega tienda', store_id: 1 },
      product_variants: null,
      ...overrides,
    });

    beforeEach(() => {
      mockPrismaService.products.findFirst.mockResolvedValue(productWithStock);
      mockPrismaService.stock_reservations.findFirst.mockResolvedValue(null);
      mockPrismaService.products.update.mockResolvedValue({
        ...productWithStock,
        state: 'archived',
      });
      mockPrismaService.audit_logs.create.mockResolvedValue({ id: 1 });
      mockPrismaService.$transaction.mockImplementation((callback: any) =>
        callback(mockPrismaService),
      );
      mockInventoryAdjustments.createAdjustmentInTransaction.mockResolvedValue({
        adjustment: { id: 55 },
        quantity_change: -30,
        cost_amount: -30000,
      });
    });

    it('sin existencias archiva igual, pero AHORA deja fila de auditoría', async () => {
      mockPrismaService.stock_levels.findMany.mockResolvedValue([]);

      await service.remove(7);

      expect(
        mockInventoryAdjustments.createAdjustmentInTransaction,
      ).not.toHaveBeenCalled();
      expect(mockPrismaService.products.update).toHaveBeenCalledWith({
        where: { id: 7 },
        data: { state: 'archived', updated_at: expect.any(Date) },
      });
      expect(mockPrismaService.audit_logs.create).toHaveBeenCalledTimes(1);
    });

    it('con existencias y SIN confirmación rechaza 409 y devuelve el plan completo', async () => {
      mockPrismaService.stock_levels.findMany.mockResolvedValue([stockRow()]);

      let thrown: any;
      await service.remove(7).catch((error) => {
        thrown = error;
      });

      expect(thrown).toBeInstanceOf(VendixHttpException);
      expect(thrown.getStatus()).toBe(409);
      const details = (thrown.getResponse() as any)?.details;
      expect(details.archive_write_off).toEqual(
        expect.objectContaining({
          product_id: 7,
          requires_confirmation: true,
          total_units: 30,
          total_value: 30000,
          zero_cost_units: 0,
        }),
      );
      expect(details.archive_write_off.lines).toEqual([
        expect.objectContaining({
          location_id: 4,
          location_name: 'Bodega tienda',
          quantity_on_hand: 30,
          unit_cost: 1000,
          value: 30000,
          has_known_cost: true,
        }),
      ]);
      // Nada se tocó: el rechazo es ANTES de la transacción.
      expect(mockPrismaService.products.update).not.toHaveBeenCalled();
      expect(
        mockInventoryAdjustments.createAdjustmentInTransaction,
      ).not.toHaveBeenCalled();
    });

    it('Flujos P1.3: una baja gobernada pendiente de aprobación no archiva ni abre la transacción', async () => {
      mockPrismaService.stock_levels.findMany.mockResolvedValue([stockRow()]);
      mockInventoryAdjustments.requestAdjustmentApprovals.mockRejectedValueOnce(
        new VendixHttpException(
          ErrorCodes.WORKFLOW_APPROVAL_PENDING,
          'Pendiente de aprobación',
        ),
      );

      await expect(
        service.remove(7, { confirm_stock_write_off: true }),
      ).rejects.toMatchObject({ errorCode: 'WORKFLOW_APPROVAL_PENDING' });

      expect(
        mockInventoryAdjustments.requestAdjustmentApprovals,
      ).toHaveBeenCalledWith([
        expect.objectContaining({
          product_id: 7,
          location_id: 4,
          type: 'loss',
          quantity_after: 0,
        }),
      ]);
      expect(mockPrismaService.$transaction).not.toHaveBeenCalled();
      expect(mockPrismaService.products.update).not.toHaveBeenCalled();
    });

    it('Flujos P1.3: la baja aprobada se usa dentro de la transacción del archivado', async () => {
      mockPrismaService.stock_levels.findMany.mockResolvedValue([stockRow()]);
      const approved = { status: 'approved', gate: { id: 5 } };
      mockInventoryAdjustments.requestAdjustmentApprovals.mockResolvedValueOnce(
        [approved] as never,
      );

      await service.remove(7, { confirm_stock_write_off: true });

      expect(
        mockInventoryAdjustments.createAdjustmentInTransaction,
      ).toHaveBeenCalledWith(
        mockPrismaService,
        expect.objectContaining({ product_id: 7, location_id: 4 }),
        expect.objectContaining({ approval: approved }),
      );
    });

    it('con confirmación castiga a cero, archiva DESPUÉS y audita, todo en una transacción', async () => {
      // `cost_price: 0` en el producto es DELIBERADO: la cadena canónica cae
      // `stock_levels.cost_per_unit -> variante -> producto`, así que sin este
      // cero la segunda línea heredaría el costo del producto y el caso del
      // 63,9 % de unidades sin costo no se probaría nunca.
      mockPrismaService.products.findFirst.mockResolvedValue({
        ...productWithStock,
        cost_price: 0,
      });
      mockPrismaService.stock_levels.findMany.mockResolvedValue([
        stockRow(),
        stockRow({
          location_id: 9,
          product_variant_id: 21,
          quantity_on_hand: 5,
          cost_per_unit: 0,
          inventory_locations: { id: 9, name: 'Mostrador', store_id: 1 },
          product_variants: { sku: 'CER-330-L', cost_price: 0 },
        }),
      ]);

      await service.remove(7, { confirm_stock_write_off: true });

      expect(mockPrismaService.$transaction).toHaveBeenCalledTimes(1);
      expect(
        mockInventoryAdjustments.createAdjustmentInTransaction,
      ).toHaveBeenCalledTimes(2);
      expect(
        mockInventoryAdjustments.createAdjustmentInTransaction,
      ).toHaveBeenNthCalledWith(
        1,
        mockPrismaService,
        expect.objectContaining({
          product_id: 7,
          location_id: 4,
          type: 'loss',
          quantity_after: 0,
          reason_code: 'product_archived',
        }),
        expect.anything(),
      );
      // La variante viaja: sin ella el ajuste castigaría la fila equivocada.
      expect(
        mockInventoryAdjustments.createAdjustmentInTransaction,
      ).toHaveBeenNthCalledWith(
        2,
        mockPrismaService,
        expect.objectContaining({
          product_variant_id: 21,
          location_id: 9,
          quantity_after: 0,
        }),
        expect.anything(),
      );

      // DB-16: el estado se escribe DESPUÉS de las bajas.
      const updateOrder =
        mockPrismaService.products.update.mock.invocationCallOrder[0];
      const lastAdjustmentOrder =
        mockInventoryAdjustments.createAdjustmentInTransaction.mock
          .invocationCallOrder[1];
      expect(updateOrder).toBeGreaterThan(lastAdjustmentOrder);

      const auditRow =
        mockPrismaService.audit_logs.create.mock.calls[0][0].data;
      expect(auditRow.action).toBe('PRODUCT_ARCHIVE');
      expect(auditRow.resource).toBe('products');
      expect(auditRow.resource_id).toBe(7);
      expect(auditRow.store_id).toBe(1);
      expect(auditRow.metadata.confirmation).toEqual(
        expect.objectContaining({
          confirmed: true,
          required: true,
          approved_units: 35,
        }),
      );
      // El 63,9 % de las unidades fantasma no tiene costo: la fila lo dice en
      // vez de dejar que el silencio del asiento contable lo esconda.
      expect(auditRow.metadata.write_off.zero_cost_units).toBe(5);

      // El evento contable se emite DESPUÉS del commit, uno por ajuste.
      expect(mockInventoryAdjustments.emitInventoryAdjusted).toHaveBeenCalledTimes(
        2,
      );
    });

    it('las existencias fuera del alcance de la tienda BLOQUEAN aunque haya confirmación', async () => {
      mockPrismaService.stock_levels.findMany.mockResolvedValue([stockRow()]);
      mockGlobalPrisma.stock_levels.findMany.mockResolvedValue([
        {
          product_id: 7,
          location_id: 99,
          quantity_on_hand: 1386,
          inventory_locations: {
            id: 99,
            name: 'Bodega central',
            store_id: null,
          },
        },
      ]);

      await expect(
        service.remove(7, { confirm_stock_write_off: true }),
      ).rejects.toThrow(VendixHttpException);

      expect(mockPrismaService.products.update).not.toHaveBeenCalled();
    });

    it('D.7: las reservas activas rechazan con PROD_HAS_RESERVATIONS_001', async () => {
      mockPrismaService.stock_reservations.findFirst.mockResolvedValue({
        id: 3,
      });

      let thrown: any;
      await service.remove(7).catch((error) => {
        thrown = error;
      });

      expect(thrown).toBeInstanceOf(VendixHttpException);
      expect(thrown.errorCode).toBe(
        ErrorCodes.PROD_HAS_RESERVATIONS_001.code,
      );
      expect(mockPrismaService.products.update).not.toHaveBeenCalled();
    });

    it('D.8: si la auditoría falla, el archivado entero revierte y no se emite evento', async () => {
      mockPrismaService.stock_levels.findMany.mockResolvedValue([stockRow()]);
      mockPrismaService.audit_logs.create.mockRejectedValue(
        new Error('audit_logs down'),
      );

      await expect(
        service.remove(7, { confirm_stock_write_off: true }),
      ).rejects.toThrow('audit_logs down');

      expect(
        mockInventoryAdjustments.emitInventoryAdjusted,
      ).not.toHaveBeenCalled();
    });
  });

  // Variant CRUD moved out of ProductsService: these three methods are pure
  // delegations to ProductVariantService, which owns SKU uniqueness, the
  // attribute matrix and the stock_levels rows. The contract to protect here is
  // therefore the delegation itself (right collaborator, right arguments, value
  // passed through untouched) — asserting `product_variants.create` again would
  // duplicate ProductVariantService's own spec and break on every refactor there.
  describe('VARIANTS OPERATIONS', () => {
    const createVariantDto: CreateProductVariantDto = {
      sku: 'TEST-VAR-001',
      name: 'Test Variant',
      price_override: 109.99,
      stock_quantity: 50,
      attributes: { color: 'red', size: 'L' },
    };

    it('should delegate variant creation and return the variant', async () => {
      const expectedVariant = {
        id: 1,
        product_id: 1,
        ...createVariantDto,
      };

      mockVariantService.createVariant.mockResolvedValue(expectedVariant);

      const result = await service.createVariant(1, createVariantDto);

      expect(result).toEqual(expectedVariant);
      expect(mockVariantService.createVariant).toHaveBeenCalledWith(
        1,
        createVariantDto,
      );
    });

    it('should propagate the collaborator rejection when the product does not exist', async () => {
      // Product existence is validated inside ProductVariantService, so the
      // failure surfaces here as a rejection travelling through the delegation.
      mockVariantService.createVariant.mockRejectedValue(
        new VendixHttpException(ErrorCodes.PROD_FIND_001),
      );

      await expect(
        service.createVariant(999, createVariantDto),
      ).rejects.toThrow(VendixHttpException);
    });

    it('should delegate variant update and return the updated variant', async () => {
      const updateVariantDto: UpdateProductVariantDto = {
        price_override: 119.99,
        stock_quantity: 45,
      };

      const updatedVariant = {
        id: 1,
        sku: 'TEST-VAR-001',
        ...updateVariantDto,
      };

      mockVariantService.updateVariant.mockResolvedValue(updatedVariant);

      const result = await service.updateVariant(1, updateVariantDto);

      expect(result).toEqual(updatedVariant);
      expect(mockVariantService.updateVariant).toHaveBeenCalledWith(
        1,
        updateVariantDto,
      );
    });

    it('should delegate variant removal', async () => {
      mockVariantService.removeVariant.mockResolvedValue({ id: 1 });

      await service.removeVariant(1);

      expect(mockVariantService.removeVariant).toHaveBeenCalledWith(1);
    });
  });

  describe('PRODUCT IMAGES', () => {
    const imageDto: ProductImageDto = {
      image_url: 'https://example.com/image.jpg',
      is_main: true,
      alt_text: 'Product image',
    };

    it('should add an image to product', async () => {
      const expectedImage = {
        id: 1,
        product_id: 1,
        ...imageDto,
      };

      const existingProduct = {
        id: 1,
        name: 'Test Product',
      };

      mockPrismaService.products.findFirst.mockResolvedValue(existingProduct);
      mockPrismaService.$transaction.mockImplementation((callback) => {
        return callback(mockPrismaService);
      });
      mockPrismaService.product_images.create.mockResolvedValue(expectedImage);

      const result = await service.addImage(1, imageDto);

      expect(result).toEqual(expectedImage);
      expect(mockPrismaService.product_images.create).toHaveBeenCalledWith({
        data: {
          product_id: 1,
          image_url: imageDto.image_url,
          is_main: imageDto.is_main,
          alt_text: imageDto.alt_text,
        },
      });
    });

    it('should set image as main if is_main is true', async () => {
      const imageDtoWithMain: ProductImageDto = {
        image_url: 'https://example.com/image.jpg',
        is_main: true,
      };

      const existingProduct = {
        id: 1,
        name: 'Test Product',
      };

      mockPrismaService.products.findFirst.mockResolvedValue(existingProduct);
      mockPrismaService.$transaction.mockImplementation((callback) => {
        return callback(mockPrismaService);
      });
      mockPrismaService.product_images.updateMany.mockResolvedValue({
        count: 1,
      });
      mockPrismaService.product_images.create.mockResolvedValue({
        id: 1,
        ...imageDtoWithMain,
      });

      await service.addImage(1, imageDtoWithMain);

      expect(mockPrismaService.product_images.updateMany).toHaveBeenCalledWith({
        where: { product_id: 1 },
        data: { is_main: false },
      });
    });
  });

  describe('getProductStats', () => {
    it('should return product statistics for store', async () => {
      // CP-PURCHASE-TRANSPARENCY D.3 — el archivado (10 × 20 = 200) SALE de
      // las cuatro cifras agregadas y viaja etiquetado aparte. Antes de D.3
      // este bloque afirmaba `total_value: 500`, `low_stock_products: 3` y
      // `products_without_images: 3`, es decir el arnés daba fe de que el
      // panel sumara existencia fantasma.
      const expectedStats = {
        total_products: 3,
        active_products: 2,
        inactive_products: 1,
        archived_products: 1,
        low_stock_products: 2,
        out_of_stock_products: 1,
        products_without_images: 2,
        total_value: 300,
        categories_count: 2,
        brands_count: 1,
        archived_stock_value: 200,
        archived_stock_units: 10,
        // Pestañas: el insumo puro heredado cuenta como Insumo; el archivado no cuenta.
        usage_nature_counts: { sale: 1, supply: 1, internal_use: 1 },
      };

      mockPrismaService.products.findMany.mockResolvedValue([
        {
          state: ProductState.ACTIVE,
          stock_quantity: 2,
          base_price: 100,
          product_images: [],
        },
        {
          state: ProductState.ACTIVE,
          stock_quantity: 0,
          base_price: 100,
          product_images: [{ id: 1 }],
          usage_nature: 'sale',
          is_ingredient: true,
          is_sellable: false,
        },
        {
          state: ProductState.INACTIVE,
          stock_quantity: 5,
          base_price: 20,
          product_images: [],
          usage_nature: 'internal_use',
        },
        {
          state: ProductState.ARCHIVED,
          stock_quantity: 10,
          base_price: 20,
          product_images: [],
        },
      ]);
      mockPrismaService.categories.count.mockResolvedValue(2);
      mockPrismaService.brands.count.mockResolvedValue(1);

      const result = await service.getProductStats(1);

      expect(result).toEqual(expectedStats);
    });

    it('should use store low stock threshold when product threshold is not set', async () => {
      mockPrismaService.store_settings.findFirst.mockResolvedValue({
        settings: { inventory: { low_stock_threshold: 8 } },
      });
      mockPrismaService.products.findMany.mockResolvedValue([
        {
          state: ProductState.ACTIVE,
          stock_quantity: 8,
          min_stock_level: 0,
          reorder_point: 0,
          base_price: 10,
          product_images: [],
        },
        {
          state: ProductState.ACTIVE,
          stock_quantity: 9,
          min_stock_level: 0,
          reorder_point: 0,
          base_price: 10,
          product_images: [],
        },
      ]);
      mockPrismaService.categories.count.mockResolvedValue(0);
      mockPrismaService.brands.count.mockResolvedValue(0);

      const result = await service.getProductStats(1);

      expect(result.low_stock_products).toBe(1);
    });
  });

  /**
   * CP-PURCHASE-TRANSPARENCY D.3 — las cifras AGREGADAS excluyen archivados.
   *
   * EL DEFECTO QUE CIERRA
   * ---------------------
   * Archivar un producto nunca borró su `stock_quantity`. D.2 sacó esas
   * unidades del motor de COSTEO, pero el panel las seguía LEYENDO como
   * existencia real. Medido en la base local (tienda 10): `total_value`
   * 16.362.306.320 con 5.040.064.000 aportados por 25 productos archivados.
   *
   * LA LÍNEA QUE NO SE CRUZA
   * ------------------------
   * El criterio es de AGREGADO, no de visibilidad. `archived_products` sigue
   * contando, `archived_stock_value` publica lo que se restó, y las lecturas
   * de DETALLE (listado con `state=archived`, vista previa del castigo) siguen
   * devolviendo los datos del archivado. Un archivado existió: esconderlo
   * rompería la trazabilidad tanto como sumarlo rompía el total.
   */
  describe('getProductStats — el archivado sale del agregado (D.3)', () => {
    const producto = (over: Partial<any> = {}) => ({
      state: ProductState.ACTIVE,
      stock_quantity: 0,
      base_price: 0,
      product_images: [{ id: 1 }],
      ...over,
    });

    beforeEach(() => {
      mockPrismaService.categories.count.mockResolvedValue(0);
      mockPrismaService.brands.count.mockResolvedValue(0);
      mockPrismaService.store_settings.findFirst.mockResolvedValue({
        settings: { inventory: { low_stock_threshold: 5 } },
      });
    });

    it('EL DEFECTO: un archivado con existencia ya no infla total_value', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([
        producto({ stock_quantity: 3, base_price: 1000 }),
        producto({
          state: ProductState.ARCHIVED,
          stock_quantity: 20000,
          base_price: 3,
        }),
      ]);

      const result = await service.getProductStats(1);

      // 3 × 1.000. Las 20.000 unidades fantasma a 3,00 ya no entran.
      expect(result.total_value).toBe(3000);
      // Y no desaparecen sin rastro: viajan etiquetadas.
      expect(result.archived_stock_value).toBe(60000);
      expect(result.archived_stock_units).toBe(20000);
    });

    it('un producto activo con existencia da exactamente la misma cifra que antes', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([
        producto({ stock_quantity: 14, base_price: 1620000 }),
      ]);

      const result = await service.getProductStats(1);

      expect(result.total_value).toBe(22680000);
      expect(result.archived_stock_value).toBe(0);
      expect(result.archived_stock_units).toBe(0);
    });

    it('el archivado tampoco cuenta como «sin stock», «bajo mínimo» ni «sin imagen»', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([
        producto({
          state: ProductState.ARCHIVED,
          stock_quantity: 0,
          product_images: [],
        }),
        producto({
          state: ProductState.ARCHIVED,
          stock_quantity: 2,
          base_price: 10,
          product_images: [],
        }),
      ]);

      const result = await service.getProductStats(1);

      expect(result.out_of_stock_products).toBe(0);
      expect(result.low_stock_products).toBe(0);
      expect(result.products_without_images).toBe(0);
      // Pero siguen existiendo, y el panel puede decirlo.
      expect(result.archived_products).toBe(2);
    });

    it('una tienda cuyo valor es TODO archivado cae a cero limpio, sin NaN', async () => {
      // Caso límite real: en producción hay organizaciones donde lo archivado
      // es el 100 % del valor mostrado. Pasan de una cifra a cero exacto — no
      // a NaN, no a null, no a una división por cero.
      mockPrismaService.products.findMany.mockResolvedValue([
        producto({
          state: ProductState.ARCHIVED,
          stock_quantity: 500,
          base_price: 8453,
        }),
      ]);

      const result = await service.getProductStats(1);

      expect(result.total_value).toBe(0);
      expect(Number.isNaN(result.total_value)).toBe(false);
      expect(result.total_products).toBe(0);
      expect(result.archived_stock_value).toBe(4226500);
      expect(result.archived_stock_units).toBe(500);
    });

    it('un stock_quantity nulo no envenena la huella archivada con NaN', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([
        producto({
          state: ProductState.ARCHIVED,
          stock_quantity: null,
          base_price: 900,
        }),
      ]);

      const result = await service.getProductStats(1);

      expect(result.archived_stock_units).toBe(0);
      expect(result.archived_stock_value).toBe(0);
      expect(Number.isNaN(result.archived_stock_value)).toBe(false);
    });

    it('EL DETALLE NO CAMBIA: pedir el listado de archivados sigue devolviéndolos con su stock', async () => {
      // Esta es la prueba que impide «arreglar de más». D.3 sólo toca
      // agregados; la consulta de detalle por estado sigue intacta.
      const archivado = {
        id: 378,
        name: 'Producto archivado',
        state: ProductState.ARCHIVED,
        base_price: 3,
        track_inventory: true,
        product_images: [],
        product_variants: [],
        product_categories: [],
        stock_levels: [
          {
            product_variant_id: null,
            quantity_available: 20000,
            quantity_reserved: 0,
            inventory_locations: { id: 1, name: 'Bodega', type: 'warehouse' },
          },
        ],
      };
      mockPrismaService.products.findMany.mockResolvedValue([archivado]);
      mockPrismaService.products.count.mockResolvedValue(1);

      const result: any = await service.findAll({
        page: 1,
        limit: 10,
        state: ProductState.ARCHIVED,
        include_inactive: true,
      } as any);

      expect(result.data).toHaveLength(1);
      // Sigue llegando con identidad Y con su existencia: 20.000 unidades que
      // el agregado ya no suma pero que el detalle sigue mostrando.
      expect(result.data[0]).toEqual(
        expect.objectContaining({
          id: 378,
          state: ProductState.ARCHIVED,
          stock_quantity: 20000,
          total_stock_available: 20000,
        }),
      );
    });
  });

  describe('findAll — buscador de adiciones (QUI-993)', () => {
    it('trae is_ingredient y el código de la unidad de stock para precargar la adición', async () => {
      const azucar = {
        id: 501,
        name: 'Azúcar',
        state: ProductState.ACTIVE,
        base_price: 0,
        product_type: 'physical',
        is_ingredient: true,
        track_inventory: false,
        stock_uom_id: 3,
        stock_uom: { code: 'g' },
        product_images: [],
        product_variants: [],
        product_categories: [],
        stock_levels: [],
      };
      const sinUnidad = { ...azucar, id: 502, name: 'Servilleta', is_ingredient: false, stock_uom_id: null, stock_uom: null };
      mockPrismaService.products.findMany.mockResolvedValue([azucar, sinUnidad]);
      mockPrismaService.products.count.mockResolvedValue(2);

      const result: any = await service.findAll({ page: 1, limit: 20, search: 'az' } as any);

      expect(result.data[0]).toEqual(
        expect.objectContaining({ id: 501, is_ingredient: true, stock_uom: { code: 'g' } }),
      );
      expect(result.data[1]).toEqual(
        expect.objectContaining({ id: 502, is_ingredient: false, stock_uom: null }),
      );
      const args = mockPrismaService.products.findMany.mock.calls.at(-1)[0];
      expect(args.include.stock_uom).toEqual({ select: { code: true } });
    });

    it('expone has_active_recipe: true solo si el producto tiene una receta activa', async () => {
      const base = {
        state: ProductState.ACTIVE,
        base_price: 0,
        product_type: 'prepared',
        is_ingredient: false,
        track_inventory: false,
        stock_uom_id: null,
        stock_uom: null,
        product_images: [],
        product_variants: [],
        product_categories: [],
        stock_levels: [],
      };
      mockPrismaService.products.findMany.mockResolvedValue([
        { ...base, id: 601, name: 'Con receta', recipes: [{ id: 9 }] },
        { ...base, id: 602, name: 'Sin receta', recipes: [] },
      ]);
      mockPrismaService.products.count.mockResolvedValue(2);

      const result: any = await service.findAll({ page: 1, limit: 20 } as any);

      expect(result.data[0]).toEqual(expect.objectContaining({ id: 601, has_active_recipe: true }));
      expect(result.data[1]).toEqual(expect.objectContaining({ id: 602, has_active_recipe: false }));
      const args = mockPrismaService.products.findMany.mock.calls.at(-1)[0];
      expect(args.include.recipes).toEqual({ where: { is_active: true }, select: { id: true }, take: 1 });
    });
  });

  describe('ADVANCED SCENARIOS', () => {
    it('should handle product creation with multiple stock locations', async () => {
      const productWithStock: CreateProductDto = {
        name: 'Product with Stock',
        base_price: 199.99,
        stock_by_location: [
          {
            location_id: 1,
            quantity: 50,
            notes: 'Main warehouse',
          },
          {
            location_id: 2,
            quantity: 25,
            notes: 'Secondary warehouse',
          },
        ],
      };

      const expectedProduct = {
        id: 1,
        ...productWithStock,
        state: ProductState.ACTIVE,
        // create() reloads the row inside the same transaction to compute the
        // stock totals and resolve the main image, so the reload must carry
        // both relations.
        stock_levels: [],
        product_variants: [],
        product_images: [],
        _count: { product_variants: 0, product_images: 0, reviews: 0 },
      };

      mockPrismaService.products.create.mockResolvedValue(expectedProduct);
      mockPrismaService.products.findUnique.mockResolvedValue(expectedProduct);
      mockPrismaService.$transaction.mockImplementation((callback) => {
        return callback(mockPrismaService);
      });

      await service.create(productWithStock);

      // El stock inicial NO se escribe con stock_levels.createMany: pasa por
      // StockLevelManager una vez por ubicación, dentro de la misma transacción.
      // La diferencia no es cosmética — createMany crearía saldo sin fila en
      // inventory_transactions, y el libro de movimientos quedaría en desacuerdo
      // con el saldo desde el primer segundo de vida del producto. De ahí que
      // `create_movement: true` sea obligatorio en cada llamada.
      expect(mockPrismaService.stock_levels.createMany).not.toHaveBeenCalled();
      expect(mockStockLevelManager.updateStock).toHaveBeenCalledTimes(2);
      expect(mockStockLevelManager.updateStock).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          product_id: 1,
          location_id: 1,
          quantity_change: 50,
          movement_type: 'initial',
          create_movement: true,
          validate_availability: false,
        }),
        mockPrismaService,
      );
      expect(mockStockLevelManager.updateStock).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          product_id: 1,
          location_id: 2,
          quantity_change: 25,
          movement_type: 'initial',
        }),
        mockPrismaService,
      );
    });

    it('should handle complex filtering with multiple criteria', async () => {
      const complexQuery: ProductQueryDto = {
        search: 'smartphone',
        category_id: 1,
        brand_id: 2,
        state: ProductState.ACTIVE,
        pos_optimized: true,
        include_variants: true,
        include_stock: true,
      };

      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      await service.findAll(complexQuery);

      // The filters are siblings in a flat `where`, not entries of an `AND`
      // array: Prisma already ANDs sibling keys, and flattening keeps the query
      // planner able to use the per-column indexes. `category_id` in particular
      // travels through the product_categories join — a product belongs to many
      // categories, so there is no category_id column on products.
      expect(mockPrismaService.products.findMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          OR: [
            { name: { contains: 'smartphone', mode: 'insensitive' } },
            { description: { contains: 'smartphone', mode: 'insensitive' } },
            { sku: { contains: 'smartphone', mode: 'insensitive' } },
          ],
          state: ProductState.ACTIVE,
          brand_id: 2,
          product_categories: { some: { category_id: 1 } },
        }),
        omit: expect.any(Object),
        include: expect.any(Object),
        skip: 0,
        take: 10,
        orderBy: { created_at: 'desc' },
      });
    });
  });

  describe('filtros without_category / without_brand (findAll)', () => {
    const run = async (extra: Partial<ProductQueryDto>) => {
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);
      mockPrismaService.products.findMany.mockClear();
      await service.findAll({ page: 1, limit: 10, ...extra } as ProductQueryDto);
      return mockPrismaService.products.findMany.mock.calls[0][0].where;
    };

    it('without_category=true agrega product_categories none', async () => {
      const where = await run({ without_category: true });
      expect(where.product_categories).toEqual({ none: {} });
      expect(where).not.toHaveProperty('brand_id');
    });

    it('without_brand=true agrega brand_id null', async () => {
      const where = await run({ without_brand: true });
      expect(where.brand_id).toBeNull();
      expect(where).not.toHaveProperty('product_categories');
    });

    it('sin los params o con false no aparecen en el where', async () => {
      for (const extra of [{}, { without_category: false, without_brand: false }]) {
        const where = await run(extra);
        expect(where).not.toHaveProperty('product_categories');
        expect(where).not.toHaveProperty('brand_id');
      }
    });

    it('se combina con los filtros existentes', async () => {
      const where = await run({ without_brand: true, category_id: 5 });
      expect(where.brand_id).toBeNull();
      expect(where.product_categories).toEqual({ some: { category_id: 5 } });
    });
  });

  // QUI-1364 — «Seleccionar los N del filtro» debe tomar los mismos productos
  // que la lista: un filtro ignorado por findIds editaría productos de más.
  describe('filtro category_ids: findIds usa el mismo where que findAll', () => {
    const inCategories = {
      product_categories: { some: { category_id: { in: [3, 7] } } },
    };
    const wheres = async (extra: Partial<ProductQueryDto>) => {
      const { findMany, count } = mockPrismaService.products;
      findMany.mockResolvedValue([]);
      count.mockResolvedValue(0);
      findMany.mockClear();
      count.mockClear();
      await service.findAll({ page: 1, limit: 10, ...extra } as ProductQueryDto);
      const list = findMany.mock.calls[0][0].where;
      findMany.mockClear();
      count.mockClear();
      await service.findIds(extra as ProductQueryDto);
      expect(findMany.mock.calls[0][0].where).toEqual(list);
      expect(count.mock.calls[0][0].where).toEqual(list);
      return list;
    };

    it('varias categorías: en cualquiera de ellas', async () => {
      const where = await wheres({ category_ids: [3, 7] });
      expect(where.AND.slice(1)).toEqual([inCategories]);
    });

    it('con «Sin categoría» une, no intersecta', async () => {
      const where = await wheres({ category_ids: [3, 7], without_category: true });
      expect(where.AND.slice(1)).toEqual([
        { OR: [inCategories, { product_categories: { none: {} } }] },
      ]);
      expect(where.AND[0]).not.toHaveProperty('product_categories');
    });

    it('se suma a la búsqueda, el estado, el tipo y la naturaleza', async () => {
      const where = await wheres({
        category_ids: [3, 7],
        search: 'cafe',
        state: 'active' as any,
        product_type: 'physical' as any,
        usage_nature: 'sale' as any,
      });
      expect(where.AND[0]).toMatchObject({
        state: 'active',
        product_type: 'physical',
        OR: expect.any(Array),
      });
      expect(where.AND).toHaveLength(3);
      expect(where.AND[1]).toEqual(inCategories);
    });

    it('vacío no filtra', async () => {
      const where = await wheres({ category_ids: [] });
      expect(where).not.toHaveProperty('AND');
    });
  });

  // e2-11 — «Ver productos importados» → «Seleccionar todos» toma esos mismos.
  describe('filtro import_run («Ver lo importado»)', () => {
    const RUN = '00000000-0000-4000-8000-000000000012';
    const RANGE = { id: { gte: 501, lte: 620 } };
    let queryRaw: jest.Mock;

    beforeEach(() => {
      queryRaw = jest.fn().mockResolvedValue([{ from: 501, to: 620 }]);
      (mockPrismaService as any).$queryRaw = queryRaw;
      mockPrismaService.products.findMany.mockReset().mockResolvedValue([]);
      mockPrismaService.products.count.mockReset().mockResolvedValue(0);
    });
    afterEach(() => {
      delete (mockPrismaService as any).$queryRaw;
    });

    const whereOf = async (run: () => Promise<unknown>) => {
      mockPrismaService.products.findMany.mockClear();
      mockPrismaService.products.count.mockClear();
      await run();
      const { where } = mockPrismaService.products.findMany.mock.calls[0][0];
      expect(mockPrismaService.products.count.mock.calls[0][0].where).toEqual(where);
      return where;
    };

    it('findAll y findIds usan el mismo where, sumado a los demás filtros', async () => {
      const query = { import_run: RUN, brand_id: 4 } as ProductQueryDto;
      const list = await whereOf(() => service.findAll({ ...query, page: 1, limit: 10 }));
      const ids = await whereOf(() => service.findIds(query));
      expect(list.AND).toEqual([expect.objectContaining({ brand_id: 4 }), RANGE]);
      expect(ids).toEqual(list);
      // La tienda es la del contexto, nunca de la consulta.
      expect(queryRaw.mock.calls[0][0].values).toEqual(expect.arrayContaining([1, RUN, 'products']));
    });

    it('una importación de otra tienda deja la lista vacía, no la lista completa', async () => {
      queryRaw.mockResolvedValue([]);
      const query = { import_run: RUN } as ProductQueryDto;
      expect((await whereOf(() => service.findAll(query))).AND[1]).toEqual({ id: { in: [] } });
      expect((await whereOf(() => service.findIds(query))).AND[1]).toEqual({ id: { in: [] } });
    });

    it('sin import_run no consulta nada ni cambia el where', async () => {
      expect(await whereOf(() => service.findAll({} as ProductQueryDto))).not.toHaveProperty('AND');
      expect(queryRaw).not.toHaveBeenCalled();
    });

    it('la búsqueda guardada cambia con la importación y al deshacer parte de ella', () => {
      const key = (where: unknown) =>
        (service as any).buildSmartSearchCacheKey(1, 'cafe', {}, null, where);
      expect(key(RANGE)).not.toBe(key(null));
      expect(key({ id: { gte: 501, lte: 610 } })).not.toBe(key(RANGE));
    });
  });

  describe('Hotelería R5 — noches "Noche – {tipo}" (findAll)', () => {
    const run = async (extra: Partial<ProductQueryDto>) => {
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);
      mockPrismaService.products.findMany.mockClear();
      await service.findAll({ page: 1, limit: 10, ...extra } as ProductQueryDto);
      return mockPrismaService.products.findMany.mock.calls[0][0].where;
    };

    it('el POS (pos_optimized) excluye las noches de hotel por defecto', async () => {
      const where = await run({ pos_optimized: true });
      expect(where.lodging_unit_type).toEqual({ is: null });
      expect(where.state).toBe(ProductState.ACTIVE);
    });

    it('is_lodging=true deja solo las noches (filtro "Hotelería")', async () => {
      const where = await run({ is_lodging: true });
      expect(where.lodging_unit_type).toEqual({ isNot: null });
    });

    it('is_lodging=false las excluye del listado admin', async () => {
      const where = await run({ is_lodging: false });
      expect(where.lodging_unit_type).toEqual({ is: null });
    });

    it('el explícito gana al default del POS', async () => {
      const where = await run({ pos_optimized: true, is_lodging: true });
      expect(where.lodging_unit_type).toEqual({ isNot: null });
    });

    it('sin el param el listado admin no filtra (comportamiento previo)', async () => {
      const where = await run({ is_ingredient: false });
      expect(where).not.toHaveProperty('lodging_unit_type');
      expect(where.is_ingredient).toBe(false);
    });
  });

  /**
   * QUI-1006 — POS con alcance "Bodega de la caja": sin caja abierta no hay
   * catálogo (ni grilla, ni búsqueda, ni escaneo); con caja, solo lo que su
   * bodega tiene. "Todas las bodegas" / "Bodega principal" no cambian.
   */
  describe('QUI-1006 — POS con alcance "Bodega de la caja" (findAll)', () => {
    const CASHIER_ID = 5;
    let userIdSpy: jest.SpyInstance;

    const registerClause = (locationId: number) => ({
      OR: [
        { track_inventory: false },
        { product_variants: { some: { track_inventory_override: false } } },
        {
          stock_levels: {
            some: expect.objectContaining({
              location_id: locationId,
              quantity_on_hand: { gt: 0 },
              // La bodega se cruza con las ubicaciones vendibles DE ESTA
              // tienda: una caja con bodega ajena no lista nada.
              inventory_locations: expect.objectContaining({
                store_id: 1,
                is_active: true,
              }),
            }),
          },
        },
      ],
    });

    /** `registerLocationId`: bodega de la caja abierta; `'none'` = sin sesión. */
    const primeScope = (
      scope: 'main_location' | 'all_locations' | 'register_location',
      registerLocationId: number | null | 'none',
    ) => {
      mockPrismaService.store_settings.findFirst.mockResolvedValue({
        settings: { inventory: { pos_stock_scope: scope } },
      });
      mockPrismaService.stores.findUnique.mockResolvedValue({
        default_location_id: 1,
      });
      mockPrismaService.cash_register_sessions.findFirst.mockResolvedValue(
        registerLocationId === 'none'
          ? null
          : { register: { location_id: registerLocationId } },
      );
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);
      mockPrismaService.products.findMany.mockClear();
      mockPrismaService.products.count.mockClear();
    };

    const run = (extra: Partial<ProductQueryDto> = {}) =>
      service.findAll({
        page: 1,
        limit: 20,
        pos_optimized: true,
        ...extra,
      } as ProductQueryDto);

    beforeEach(() => {
      userIdSpy = jest
        .spyOn(RequestContextService, 'getUserId')
        .mockReturnValue(CASHIER_ID);
    });

    afterEach(() => {
      userIdSpy.mockRestore();
      // clearAllMocks conserva implementaciones: los demás tests no deben
      // heredar el alcance ni la sesión de estos.
      mockPrismaService.store_settings.findFirst.mockReset();
      mockPrismaService.stores.findUnique.mockReset();
      mockPrismaService.cash_register_sessions.findFirst.mockReset();
    });

    it.each([
      ['la grilla', {}],
      ['la búsqueda', { search: 'cafe' }],
      ['el escaneo de código de barras', { barcode: '7701234567890' }],
    ])(
      'sin caja abierta, %s devuelve vacío y no consulta productos (no cae a la bodega principal)',
      async (_label, extra) => {
        primeScope('register_location', 'none');

        const result = await run(extra);

        expect(result).toEqual({
          data: [],
          meta: { total: 0, page: 1, limit: 20, totalPages: 0, search: undefined },
        });
        expect(mockPrismaService.products.findMany).not.toHaveBeenCalled();
        expect(mockPrismaService.products.count).not.toHaveBeenCalled();
        // La caja sale de la sesión abierta del cajero en la tienda del
        // contexto; el cliente nunca elige una caja ajena.
        expect(
          mockPrismaService.cash_register_sessions.findFirst,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { store_id: 1, opened_by: CASHIER_ID, status: 'open' },
          }),
        );
      },
    );

    it('caja abierta sin bodega asignada: también vacío', async () => {
      primeScope('register_location', null);

      const result = await run();

      expect(result.data).toEqual([]);
      expect(result.meta.total).toBe(0);
      expect(mockPrismaService.products.findMany).not.toHaveBeenCalled();
    });

    it('con caja abierta, lista solo lo que tiene su bodega y el stock mostrado es el de esa bodega', async () => {
      primeScope('register_location', 2);

      await run();

      const args = mockPrismaService.products.findMany.mock.calls[0][0];
      expect(args.where.AND).toEqual([registerClause(2)]);
      expect(args.include.stock_levels.where).toEqual(
        expect.objectContaining({ location_id: 2 }),
      );
      // El total de la paginación cuenta el mismo conjunto filtrado.
      expect(mockPrismaService.products.count.mock.calls[0][0].where).toEqual(
        args.where,
      );
    });

    it.each([
      ['la búsqueda', { search: 'cafe' }],
      ['el escaneo de código de barras', { barcode: '7701234567890' }],
    ])('con caja abierta, %s respeta el mismo filtro', async (_label, extra) => {
      primeScope('register_location', 2);

      await run(extra);

      const where = mockPrismaService.products.findMany.mock.calls[0][0].where;
      expect(where.AND).toContainEqual(registerClause(2));
      if ('barcode' in extra) {
        // El OR del código de barras sigue intacto al lado del filtro.
        expect(where.OR).toEqual(
          expect.arrayContaining([
            { barcode: { equals: '7701234567890' } },
          ]),
        );
      }
    });

    it.each(['all_locations', 'main_location'] as const)(
      'con alcance %s nada cambia: sin consulta de caja ni filtro de catálogo',
      async (scope) => {
        primeScope(scope, 'none');

        await run();

        expect(
          mockPrismaService.cash_register_sessions.findFirst,
        ).not.toHaveBeenCalled();
        const where = mockPrismaService.products.findMany.mock.calls[0][0].where;
        expect(where).not.toHaveProperty('AND');
      },
    );

    it('fuera del POS (listado admin) la bodega de la caja no aplica', async () => {
      primeScope('register_location', 'none');

      await service.findAll({ page: 1, limit: 20 } as ProductQueryDto);

      expect(
        mockPrismaService.cash_register_sessions.findFirst,
      ).not.toHaveBeenCalled();
      expect(mockPrismaService.products.findMany).toHaveBeenCalled();
      expect(
        mockPrismaService.products.findMany.mock.calls[0][0].where,
      ).not.toHaveProperty('AND');
    });

    it('con búsqueda trigram, rankea en memoria sobre el where filtrado (el SQL crudo no conoce la bodega)', async () => {
      primeScope('register_location', 2);
      mockSearchPath.resolveSearchPathFor.mockResolvedValue({
        path: 'trigram',
        trigramCapable: true,
        killSwitch: false,
      });
      mockCacheManager.get.mockResolvedValue(null);
      const withoutScope = jest.fn();
      (mockPrismaService as any).withoutScope = withoutScope;

      try {
        await run({ search: 'cafe' });
      } finally {
        delete (mockPrismaService as any).withoutScope;
        mockSearchPath.resolveSearchPathFor.mockReset();
      }

      expect(withoutScope).not.toHaveBeenCalled();
      const scan = mockPrismaService.products.findMany.mock.calls[0][0];
      expect(scan.select).toBeDefined();
      expect(scan.where.AND).toContainEqual(registerClause(2));
    });

    it('la lista rankeada en caché se separa por bodega de la caja', async () => {
      mockSearchPath.resolveSearchPathFor.mockResolvedValue({
        path: 'l2',
        trigramCapable: false,
        killSwitch: false,
      });
      mockCacheManager.get.mockResolvedValue(null);
      const keys: string[] = [];
      try {
        for (const locationId of [2, 3]) {
          primeScope('register_location', locationId);
          mockCacheManager.get.mockClear();
          await run({ search: 'cafe' });
          keys.push(mockCacheManager.get.mock.calls[0][0]);
        }
      } finally {
        mockSearchPath.resolveSearchPathFor.mockReset();
      }

      expect(keys[0]).toMatch(/^products:smartsearch:1:/);
      expect(keys[0]).not.toBe(keys[1]);
    });
  });

  describe('naturaleza de uso — pestañas y POS (findAll)', () => {
    const run = async (extra: Partial<ProductQueryDto>) => {
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);
      mockPrismaService.products.findMany.mockClear();
      await service.findAll({ page: 1, limit: 10, ...extra } as ProductQueryDto);
      return mockPrismaService.products.findMany.mock.calls[0][0].where;
    };
    const legacyPure = { usage_nature: 'sale', is_ingredient: true, is_sellable: false };

    it('sin pestaña no filtra por naturaleza (comportamiento previo)', async () => {
      const where = await run({});
      expect(where).not.toHaveProperty('AND');
      expect(where).not.toHaveProperty('NOT');
    });

    it('Venta excluye el insumo puro heredado', async () => {
      const where = await run({ usage_nature: 'sale' } as any);
      expect(where.AND[1]).toEqual({
        usage_nature: 'sale',
        NOT: { is_ingredient: true, is_sellable: false },
      });
    });

    it('Insumos incluye el insumo puro heredado', async () => {
      const where = await run({ usage_nature: 'supply' } as any);
      expect(where.AND[1]).toEqual({ OR: [{ usage_nature: 'supply' }, legacyPure] });
    });

    it('scale_code filtra por coincidencia exacta y no archivados', async () => {
      const where = await run({ scale_code: 3 } as any);
      expect(where.scale_code).toBe(3);
      expect(where.state).toEqual({ not: 'archived' });
    });

    it('sin scale_code el where no lo incluye', async () => {
      const where = await run({});
      expect(where).not.toHaveProperty('scale_code');
    });

    it('Uso interno filtra por su naturaleza', async () => {
      const where = await run({ usage_nature: 'internal_use' } as any);
      expect(where.AND[1]).toEqual({ usage_nature: 'internal_use' });
    });

    it('el POS fuerza Venta en el servidor aunque el cliente pida Insumos', async () => {
      const where = await run({ pos_optimized: true, usage_nature: 'supply' } as any);
      expect(where).not.toHaveProperty('AND');
      expect(where.NOT).toEqual({
        OR: [
          { usage_nature: { not: 'sale' } },
          { is_ingredient: true, is_sellable: false },
        ],
      });
    });
  });

  describe('STATE FILTER PRIORITY (findAll)', () => {
    // Regression: previously, the state filter was set with a ternary
    // (pos_optimized ? ACTIVE : include_inactive ? undefined : { not: ARCHIVED })
    // and then overridden by a spread `...(state && { state })`. The spread
    // did not propagate correctly, so filtering by 'archived' returned 0
    // products. Fix computes `effectiveState` with explicit priority.

    const buildStateQuery = (
      overrides: Partial<ProductQueryDto> = {},
    ): ProductQueryDto =>
      ({
        page: 1,
        limit: 10,
        ...overrides,
      }) as ProductQueryDto;

    const getFindManyStateFilter = (callArgs: any): any => {
      // The service wraps `where` inside an `AND` array when there are other
      // filters; we unwrap it here so tests only assert the `state` clause.
      const where = callArgs?.where ?? {};
      if (Array.isArray(where.AND)) {
        const stateEntry = where.AND.find(
          (clause: any) => clause && 'state' in clause,
        );
        return stateEntry?.state;
      }
      return where.state;
    };

    it('uses the explicit `state` param when the caller asks for archived', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      await service.findAll(
        buildStateQuery({ state: ProductState.ARCHIVED, include_inactive: true }),
      );

      const lastCall =
        mockPrismaService.products.findMany.mock.calls[
          mockPrismaService.products.findMany.mock.calls.length - 1
        ][0];
      expect(getFindManyStateFilter(lastCall)).toBe(ProductState.ARCHIVED);
    });

    it('forces ACTIVE when pos_optimized=true and no explicit state', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      await service.findAll(buildStateQuery({ pos_optimized: true }));

      const lastCall =
        mockPrismaService.products.findMany.mock.calls[
          mockPrismaService.products.findMany.mock.calls.length - 1
        ][0];
      expect(getFindManyStateFilter(lastCall)).toBe(ProductState.ACTIVE);
    });

    it('omits the state filter when include_inactive=true and no explicit state', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      await service.findAll(buildStateQuery({ include_inactive: true }));

      const lastCall =
        mockPrismaService.products.findMany.mock.calls[
          mockPrismaService.products.findMany.mock.calls.length - 1
        ][0];
      // No `state` clause should appear at all.
      expect(getFindManyStateFilter(lastCall)).toBeUndefined();
    });

    it('excludes archived by default when no flags are set', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      await service.findAll(buildStateQuery({}));

      const lastCall =
        mockPrismaService.products.findMany.mock.calls[
          mockPrismaService.products.findMany.mock.calls.length - 1
        ][0];
      expect(getFindManyStateFilter(lastCall)).toEqual({
        not: ProductState.ARCHIVED,
      });
    });

    it('explicit `state` wins over pos_optimized (caller priority)', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      await service.findAll(
        buildStateQuery({
          state: ProductState.INACTIVE,
          pos_optimized: true,
        }),
      );

      const lastCall =
        mockPrismaService.products.findMany.mock.calls[
          mockPrismaService.products.findMany.mock.calls.length - 1
        ][0];
      // Even though pos_optimized is true, explicit INACTIVE should win.
      expect(getFindManyStateFilter(lastCall)).toBe(ProductState.INACTIVE);
    });
  });

  describe('ACTIVE PROMOTIONS ON LISTING', () => {
    const buildListedProduct = (override: Partial<any> = {}) => ({
      id: override.id ?? 1,
      name: 'Sample Product',
      slug: 'sample-product',
      description: 'desc',
      base_price: 100,
      sale_price: null,
      is_on_sale: false,
      sku: 'SKU-1',
      cost_price: null,
      profit_margin: null,
      min_stock_level: null,
      reorder_point: null,
      state: ProductState.ACTIVE,
      pricing_type: 'unit',
      product_type: 'physical',
      track_inventory: true,
      available_for_ecommerce: true,
      is_featured: false,
      allow_pos_price_override: false,
      requires_batch_tracking: false,
      requires_booking: false,
      booking_mode: null,
      buffer_minutes: 0,
      is_recurring: false,
      service_duration_minutes: null,
      service_modality: null,
      service_pricing_type: null,
      service_instructions: null,
      product_images: [],
      brands: null,
      product_categories: override.product_categories ?? [],
      product_tax_assignments: [],
      product_price_tier_assignments: [],
      product_variants: [],
      stock_levels: [],
      stores: { id: 1, name: 'T', slug: 't' },
      _count: { product_variants: 0, product_images: 0, reviews: 0 },
      ...override,
    });

    it('attaches active_promotion when the engine returns one for the product', async () => {
      const product = buildListedProduct({ id: 10 });
      mockPrismaService.products.findMany.mockResolvedValue([product]);
      mockPrismaService.products.count.mockResolvedValue(1);
      mockPromotionEngineService.findActiveAutoPromotionsForProducts.mockResolvedValueOnce(
        new Map([
          [
            10,
            {
              id: 55,
              name: 'Direct 15%',
              type: 'percentage',
              scope: 'product',
              discount_percentage: 15,
              promotional_price: 85,
              badge_label: '-15% OFF',
              priority: 2,
            },
          ],
        ]),
      );

      const result = await service.findAll({ page: 1, limit: 10 });

      expect(result.data).toHaveLength(1);
      expect((result.data[0] as any).active_promotion).toMatchObject({
        id: 55,
        promotional_price: 85,
        badge_label: '-15% OFF',
      });
    });

    it('forwards product category ids so the engine can resolve scope=category eligibility', async () => {
      const product = buildListedProduct({
        id: 20,
        product_categories: [
          { category_id: 5, categories: { id: 5, name: 'Cat A' } },
        ],
      });
      mockPrismaService.products.findMany.mockResolvedValue([product]);
      mockPrismaService.products.count.mockResolvedValue(1);
      mockPromotionEngineService.findActiveAutoPromotionsForProducts.mockResolvedValueOnce(
        new Map([
          [
            20,
            {
              id: 77,
              name: 'Cat 10%',
              type: 'percentage',
              scope: 'category',
              discount_percentage: 10,
              promotional_price: 90,
              badge_label: '-10% OFF',
              priority: 1,
            },
          ],
        ]),
      );

      const result = await service.findAll({ page: 1, limit: 10 });

      const callArgs =
        mockPromotionEngineService.findActiveAutoPromotionsForProducts.mock
          .calls[0][0];
      expect(callArgs[0].category_ids).toContain(5);
      expect((result.data[0] as any).active_promotion).toMatchObject({
        id: 77,
        scope: 'category',
      });
    });

    it('returns active_promotion=null when the engine does not match the product', async () => {
      const product = buildListedProduct({ id: 30 });
      mockPrismaService.products.findMany.mockResolvedValue([product]);
      mockPrismaService.products.count.mockResolvedValue(1);
      mockPromotionEngineService.findActiveAutoPromotionsForProducts.mockResolvedValueOnce(
        new Map(),
      );

      const result = await service.findAll({ page: 1, limit: 10 });

      expect((result.data[0] as any).active_promotion).toBeNull();
    });
  });

  /**
   * Bulk-edit prerequisites: el sanitizer de insumo puro debe llegar de verdad
   * al `prisma.products.update()`, el retorno ligero debe evitar el `findOne()`
   * completo, y `findIds()` debe materializar ids con tope explícito.
   */
  describe('BULK-EDIT PREREQUISITES', () => {
    const existingProduct = {
      id: 42,
      store_id: 1,
      name: 'Harina de trigo',
      sku: 'ING-042',
      slug: 'harina-de-trigo',
      state: ProductState.ACTIVE,
      base_price: 12000,
      product_type: 'physical',
      track_inventory: true,
      stock_quantity: 0,
      requires_booking: false,
      consultation_template_id: null,
      preconsultation_template_id: null,
      send_preconsultation: false,
      stock_uom_id: null,
      purchase_uom_id: null,
      online_purchase_url: null,
      online_purchase_qr_code: null,
      online_purchase_domain_id: null,
    };

    let findOneSpy: jest.SpyInstance;

    /**
     * Prepara el camino feliz de `update()`: producto existente, tienda con
     * industria que soporta insumos, sin reservas activas y transacción que
     * ejecuta el callback contra el propio mock de Prisma.
     */
    const primeUpdatePath = (
      updatedRow: Record<string, any> = {
        ...existingProduct,
        base_price: 0,
      },
    ) => {
      mockPrismaService.products.findFirst.mockReset();
      mockPrismaService.products.findFirst.mockResolvedValueOnce(
        existingProduct,
      );
      mockPrismaService.stores.findUnique.mockReset();
      mockPrismaService.stores.findUnique.mockResolvedValue({
        industries: ['restaurant'],
      });
      mockPrismaService.stock_reservations.findFirst.mockReset();
      mockPrismaService.product_variants.count.mockReset();
      mockPrismaService.product_variants.count.mockResolvedValue(0);
      mockPrismaService.products.update.mockReset();
      mockPrismaService.products.update.mockResolvedValue(updatedRow);
      mockPrismaService.$transaction.mockImplementation((callback: any) =>
        callback(mockPrismaService),
      );
    };

    beforeEach(() => {
      findOneSpy = jest
        .spyOn(service, 'findOne')
        .mockResolvedValue({ id: existingProduct.id } as any);
    });

    afterEach(() => {
      findOneSpy.mockRestore();
    });

    it('QUI-978 — cambiar la UoM de stock sin reenviar sale_uoms revalida las persistidas', async () => {
      // Producto con venta en g; pasar el stock a kg dejaría "g" (menor que
      // el stock) guardada sin que nadie la revisara.
      primeUpdatePath();
      mockPrismaService.units_of_measure.findFirst.mockResolvedValueOnce({
        id: 2,
        code: 'kg',
        is_active: true,
        is_stock_eligible: true,
      });
      mockPrismaService.product_sale_uoms.findMany.mockResolvedValueOnce([
        { uom_id: 1, is_principal: true },
      ]);
      mockPrismaService.units_of_measure.findMany.mockResolvedValueOnce([
        { id: 2, code: 'kg', dimension: 'mass', factor_to_base: 1000, is_active: true },
        { id: 1, code: 'g', dimension: 'mass', factor_to_base: 1, is_active: true },
      ]);

      await expect(
        service.update(existingProduct.id, {
          stock_uom_id: 2,
        } as UpdateProductDto),
      ).rejects.toThrow(/no puede ser menor que la de stock \(kg\)/);

      expect(mockPrismaService.product_sale_uoms.findMany).toHaveBeenCalledWith({
        where: { product_id: existingProduct.id },
        select: { uom_id: true, is_principal: true },
      });
      expect(mockPrismaService.products.update).not.toHaveBeenCalled();
    });

    describe('PR #1062 error 1 — la unidad principal fija price_unit_quantity', () => {
      const gram = { id: 1, code: 'g', dimension: 'mass', factor_to_base: 1, is_active: true, is_stock_eligible: true };
      const kilo = { id: 2, code: 'kg', dimension: 'mass', factor_to_base: 1000, is_active: true, is_stock_eligible: true };

      it('stock g + principal kg + escala 1 en el payload ⇒ persiste 1000', async () => {
        // $7.500/kg con escala 1 cobraba $7.500 POR GRAMO (300 g = $2.250.000).
        primeUpdatePath();
        mockPrismaService.units_of_measure.findFirst.mockResolvedValueOnce(gram);
        mockPrismaService.units_of_measure.findMany.mockResolvedValueOnce([gram, kilo]);

        await service.update(existingProduct.id, {
          stock_uom_id: 1,
          price_unit_quantity: 1,
          sale_uoms: [{ uom_id: 1 }, { uom_id: 2, is_principal: true }],
        } as UpdateProductDto);

        expect(mockPrismaService.products.update).toHaveBeenCalledWith({
          where: { id: existingProduct.id },
          data: expect.objectContaining({ price_unit_quantity: 1000 }),
        });
      });

      it('solo price_unit_quantity (edición masiva) respeta la principal persistida', async () => {
        primeUpdatePath();
        mockPrismaService.products.findFirst.mockReset();
        mockPrismaService.products.findFirst.mockResolvedValueOnce({
          ...existingProduct,
          stock_uom_id: 1,
        });
        mockPrismaService.product_sale_uoms.findMany.mockResolvedValueOnce([
          { uom_id: 2, is_principal: true },
        ]);
        mockPrismaService.units_of_measure.findMany.mockResolvedValueOnce([gram, kilo]);

        await service.update(existingProduct.id, {
          price_unit_quantity: 1,
        } as UpdateProductDto);

        expect(mockPrismaService.products.update).toHaveBeenCalledWith({
          where: { id: existingProduct.id },
          data: expect.objectContaining({ price_unit_quantity: 1000 }),
        });
      });

      it('una principal que no es un entero de stock se rechaza', async () => {
        primeUpdatePath();
        const ounce = { id: 3, code: 'oz', dimension: 'mass', factor_to_base: 28.349523, is_active: true };
        mockPrismaService.units_of_measure.findFirst.mockResolvedValueOnce(gram);
        mockPrismaService.units_of_measure.findMany.mockResolvedValueOnce([gram, ounce]);

        await expect(
          service.update(existingProduct.id, {
            stock_uom_id: 1,
            sale_uoms: [{ uom_id: 3, is_principal: true }],
          } as UpdateProductDto),
        ).rejects.toThrow(/debe equivaler a un número entero de g/);
        expect(mockPrismaService.products.update).not.toHaveBeenCalled();
      });
    });

    // product-sale-unit-consolidation S5/S9/S10 — reglas del núcleo
    // `@money-kernel/uom-conversion` en el guardado del producto.
    describe('unidad de venta consolidada — compatibilidad (S5, S10)', () => {
      const gram = { id: 1, code: 'g', name: 'Gramo', dimension: 'mass', factor_to_base: 1, is_active: true, is_stock_eligible: true };
      const kilo = { id: 3, code: 'kg', name: 'Kilogramo', dimension: 'mass', factor_to_base: 1000, is_active: true, is_stock_eligible: true };
      const pound = { id: 7, code: 'lb', name: 'Libra', dimension: 'mass', factor_to_base: 500, is_active: true, is_stock_eligible: true };
      const ml = { id: 4, code: 'ml', name: 'Mililitro', dimension: 'volume', factor_to_base: 1, is_active: true, is_stock_eligible: true };
      const liter = { id: 5, code: 'L', name: 'Litro', dimension: 'volume', factor_to_base: 1000, is_active: true, is_stock_eligible: true };
      const gallon = { id: 12, code: 'gal', name: 'Galón', dimension: 'volume', factor_to_base: 3785.411784, is_active: true, is_stock_eligible: false };

      it('principal kg con inventario g, también g y lb, por peso ⇒ guarda escala 1000', async () => {
        primeUpdatePath();
        mockPrismaService.units_of_measure.findFirst.mockResolvedValueOnce(gram);
        mockPrismaService.units_of_measure.findMany.mockResolvedValueOnce([gram, kilo, pound]);

        await service.update(existingProduct.id, {
          pricing_type: 'weight',
          stock_uom_id: 1,
          sale_uoms: [{ uom_id: 3, is_principal: true }, { uom_id: 1 }, { uom_id: 7 }],
        } as UpdateProductDto);

        expect(mockPrismaService.products.update).toHaveBeenCalledWith({
          where: { id: existingProduct.id },
          data: expect.objectContaining({ price_unit_quantity: 1000 }),
        });
      });

      it('S5(b) LOMO AHUMADO: inventario kg con principal kg se rechaza (etiqueta de 0,245 kg daría 0)', async () => {
        primeUpdatePath();
        mockPrismaService.units_of_measure.findFirst.mockResolvedValueOnce(kilo);
        mockPrismaService.units_of_measure.findMany.mockResolvedValueOnce([kilo]);

        await expect(
          service.update(existingProduct.id, {
            pricing_type: 'weight',
            stock_uom_id: 3,
            sale_uoms: [{ uom_id: 3, is_principal: true }],
          } as UpdateProductDto),
        ).rejects.toThrow(/el stock debe contarse en g/);
        expect(mockPrismaService.products.update).not.toHaveBeenCalled();
      });

      it('S5(a): principal de peso con pricing_type unit se rechaza', async () => {
        primeUpdatePath();
        mockPrismaService.units_of_measure.findFirst.mockResolvedValueOnce(gram);
        mockPrismaService.units_of_measure.findMany.mockResolvedValueOnce([gram, kilo]);

        await expect(
          service.update(existingProduct.id, {
            pricing_type: 'unit',
            stock_uom_id: 1,
            sale_uoms: [{ uom_id: 3, is_principal: true }],
          } as UpdateProductDto),
        ).rejects.toThrow(/debe venderse por peso/);
        expect(mockPrismaService.products.update).not.toHaveBeenCalled();
      });

      it('S10: una unidad adicional que no es un entero del inventario se rechaza (galón sobre ml)', async () => {
        primeUpdatePath();
        mockPrismaService.units_of_measure.findFirst.mockResolvedValueOnce(ml);
        mockPrismaService.units_of_measure.findMany.mockResolvedValueOnce([ml, liter, gallon]);

        await expect(
          service.update(existingProduct.id, {
            pricing_type: 'unit',
            stock_uom_id: 4,
            sale_uoms: [{ uom_id: 5, is_principal: true }, { uom_id: 12 }],
          } as UpdateProductDto),
        ).rejects.toThrow(/La unidad de venta \(gal\) debe equivaler a un número entero de ml/);
        expect(mockPrismaService.products.update).not.toHaveBeenCalled();
      });

      it('S10: la unidad de compra no puede ser menor que la de stock', async () => {
        primeUpdatePath();
        mockPrismaService.units_of_measure.findFirst.mockResolvedValueOnce(kilo);
        mockPrismaService.units_of_measure.findMany.mockResolvedValueOnce([kilo, gram]);

        await expect(
          service.update(existingProduct.id, {
            stock_uom_id: 3,
            purchase_uom_id: 1,
          } as UpdateProductDto),
        ).rejects.toThrow(/La unidad de compra \(g\) no puede ser menor que la de stock \(kg\)/);
        expect(mockPrismaService.products.update).not.toHaveBeenCalled();
      });
    });

    describe('S9 — cambiar la unidad de stock con datos explica qué se convierte', () => {
      it('el 400 PROD_UOM_CONVERSION_REQUIRED trae unidades y conteos legibles', async () => {
        const gram = { id: 1, code: 'g', name: 'Gramo', dimension: 'mass', factor_to_base: 1, is_active: true, is_stock_eligible: true };
        const kilo = { id: 3, code: 'kg', name: 'Kilogramo', dimension: 'mass', factor_to_base: 1000, is_active: true, is_stock_eligible: true };
        primeUpdatePath();
        mockPrismaService.products.findFirst.mockReset();
        mockPrismaService.products.findFirst.mockResolvedValueOnce({
          ...existingProduct,
          stock_uom_id: 3,
        });
        mockPrismaService.units_of_measure.findFirst.mockResolvedValueOnce(gram);
        mockPrismaService.product_sale_uoms.findMany.mockResolvedValueOnce([]);
        mockPrismaService.units_of_measure.findMany.mockResolvedValue([gram, kilo]);
        (mockPrismaService as any).stock_levels.count = jest.fn().mockResolvedValue(1);
        (mockPrismaService as any).inventory_cost_layers = { count: jest.fn().mockResolvedValue(2) };
        (mockPrismaService as any).inventory_batches = { count: jest.fn().mockResolvedValue(0) };
        (mockPrismaService as any).recipe_items = { count: jest.fn().mockResolvedValue(0) };

        let thrown: any;
        try {
          await service.update(existingProduct.id, { stock_uom_id: 1 } as UpdateProductDto);
        } catch (error) {
          thrown = error;
        }
        mockPrismaService.units_of_measure.findMany.mockReset();

        expect(thrown?.errorCode).toBe('PROD_UOM_CONVERSION_REQUIRED');
        const body = thrown.getResponse();
        expect(body.details).toEqual({
          from_uom_code: 'kg',
          from_uom_name: 'Kilogramo',
          to_uom_code: 'g',
          to_uom_name: 'Gramo',
          factor: 1000,
          stock_levels: 1,
          cost_layers: 2,
          batches: 0,
          recipe_items: 0,
        });
        expect(body.message).not.toContain('stock_uom_conversion');
        expect(mockPrismaService.products.update).not.toHaveBeenCalled();
      });
    });

    it('persiste las neutralizaciones del sanitizer de insumo puro', async () => {
      primeUpdatePath();

      await service.update(existingProduct.id, {
        is_ingredient: true,
        is_sellable: false,
      } as UpdateProductDto);

      expect(mockPrismaService.products.update).toHaveBeenCalledWith({
        where: { id: existingProduct.id },
        data: expect.objectContaining({
          is_ingredient: true,
          is_sellable: false,
          base_price: 0,
          sale_price: 0,
          is_on_sale: false,
          allow_pos_price_override: false,
          has_multiple_price_tiers: false,
          available_for_ecommerce: false,
          is_featured: false,
          online_purchase_url: null,
        }),
      });
    });

    it('con { lean: true } devuelve solo { id, name, sku } y no invoca findOne', async () => {
      primeUpdatePath({
        ...existingProduct,
        name: 'Harina de trigo',
        sku: 'ING-042',
        base_price: 0,
      });

      const result = await service.update(
        existingProduct.id,
        { is_featured: false } as UpdateProductDto,
        { lean: true },
      );

      expect(result).toEqual({
        id: existingProduct.id,
        name: 'Harina de trigo',
        sku: 'ING-042',
      });
      expect(findOneSpy).not.toHaveBeenCalled();
    });

    describe('reindexado semántico (product.updated)', () => {
      it('emite product.updated con el payload tras el commit', async () => {
        primeUpdatePath({
          ...existingProduct,
          description: 'Harina fina',
        });
        mockPrismaService.products.findFirst.mockResolvedValueOnce({
          stores: { organization_id: 7 },
          product_categories: [{ categories: { name: 'Despensa' } }],
        });
        mockEventEmitter.emit.mockClear();

        await service.update(existingProduct.id, {
          is_featured: false,
        } as UpdateProductDto);

        expect(mockEventEmitter.emit).toHaveBeenCalledWith('product.updated', {
          store_id: 1,
          organization_id: 7,
          product_id: existingProduct.id,
          name: 'Harina de trigo',
          description: 'Harina fina',
          category: 'Despensa',
        });
      });

      it('NO emite si la transacción falla', async () => {
        primeUpdatePath();
        mockPrismaService.$transaction.mockRejectedValue(new Error('boom'));
        mockEventEmitter.emit.mockClear();

        await expect(
          service.update(existingProduct.id, {
            is_featured: false,
          } as UpdateProductDto),
        ).rejects.toThrow('boom');

        expect(mockEventEmitter.emit).not.toHaveBeenCalled();
      });

      it('skip_embedding_event suprime la emisión (lo usa la edición masiva)', async () => {
        primeUpdatePath();
        mockPrismaService.products.findFirst.mockResolvedValueOnce({
          stores: { organization_id: 7 },
          product_categories: [],
        });
        mockEventEmitter.emit.mockClear();

        await service.update(
          existingProduct.id,
          { is_featured: false } as UpdateProductDto,
          { lean: true, skip_embedding_event: true },
        );

        expect(mockEventEmitter.emit).not.toHaveBeenCalled();
      });

      it('un fallo del emit no rompe la respuesta', async () => {
        primeUpdatePath();
        mockPrismaService.products.findFirst.mockResolvedValueOnce({
          stores: { organization_id: 7 },
          product_categories: [],
        });
        mockEventEmitter.emit.mockImplementationOnce(() => {
          throw new Error('listener down');
        });

        await expect(
          service.update(
            existingProduct.id,
            { is_featured: false } as UpdateProductDto,
            { lean: true },
          ),
        ).resolves.toMatchObject({ id: existingProduct.id });
      });
    });

    it('sin opciones sigue delegando en findOne (retrocompatibilidad)', async () => {
      primeUpdatePath();

      await service.update(existingProduct.id, {
        is_featured: false,
      } as UpdateProductDto);

      expect(findOneSpy).toHaveBeenCalledWith(existingProduct.id);
    });

    it('findIds marca capped y trunca los ids en MAX_PRODUCT_IDS', async () => {
      const rows = Array.from({ length: MAX_PRODUCT_IDS }, (_, index) => ({
        id: index + 1,
      }));
      mockPrismaService.products.findMany.mockResolvedValue(rows);
      mockPrismaService.products.count.mockResolvedValue(MAX_PRODUCT_IDS + 25);

      const result = await service.findIds({
        state: ProductState.ACTIVE,
      } as ProductQueryDto);

      expect(result.capped).toBe(true);
      expect(result.total).toBe(MAX_PRODUCT_IDS + 25);
      expect(result.ids).toHaveLength(MAX_PRODUCT_IDS);
      expect(mockPrismaService.products.findMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ state: ProductState.ACTIVE }),
        select: { id: true },
        orderBy: { created_at: 'desc' },
        take: MAX_PRODUCT_IDS,
      });
    });

    it('findIds no marca capped cuando el total cabe en el tope', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([
        { id: 7 },
        { id: 9 },
      ]);
      mockPrismaService.products.count.mockResolvedValue(2);

      const result = await service.findIds({} as ProductQueryDto);

      expect(result).toEqual({ ids: [7, 9], total: 2, capped: false });
    });
  });

  // ===========================================================================
  // B.3 — CP-pos-smart-search Fase A: where tokenizado (B.1/ADR-02) + rank en
  // memoria con fail-open (B.2/ADR-03). Las expectativas de orden se derivan a
  // mano de la tabla de pesos (search-score.util.ts), NO reutilizando el
  // scorer: estos specs son oráculo independiente del wiring B.2.
  // ===========================================================================
  describe('POS SMART SEARCH (B.1/B.2 — CP-pos-smart-search)', () => {
    const primeSearchPath = (
      path: string,
      over: { capable?: boolean; kill?: boolean } = {},
    ) => {
      mockSearchPath.resolveSearchPathFor.mockResolvedValue({
        path,
        trigramCapable: over.capable ?? path === 'trigram',
        killSwitch: over.kill ?? false,
      });
    };

    // Fila ligera del scan rank (F-017): id + texto + featured/created_at.
    const lightRow = (over: Record<string, any>) => ({
      description: null,
      sku: null,
      barcode: null,
      is_featured: false,
      created_at: new Date('2024-06-01T00:00:00.000Z'),
      ...over,
    });

    // Fila hidratada: mismo shape que el mapper no-pos recorre (copia del
    // builder de ACTIVE PROMOTIONS + created_at/is_featured para el re-score).
    const fullRow = (over: Record<string, any>) => ({
      id: over.id ?? 1,
      name: 'Sample Product',
      slug: 'sample-product',
      description: null,
      base_price: 100,
      sale_price: null,
      is_on_sale: false,
      sku: null,
      barcode: null,
      cost_price: null,
      profit_margin: null,
      min_stock_level: null,
      reorder_point: null,
      state: ProductState.ACTIVE,
      pricing_type: 'unit',
      product_type: 'physical',
      track_inventory: false,
      available_for_ecommerce: true,
      is_featured: false,
      allow_pos_price_override: false,
      requires_batch_tracking: false,
      requires_booking: false,
      booking_mode: null,
      buffer_minutes: 0,
      is_recurring: false,
      service_duration_minutes: null,
      service_modality: null,
      service_pricing_type: null,
      service_instructions: null,
      created_at: new Date('2024-06-01T00:00:00.000Z'),
      product_images: [],
      brands: null,
      product_categories: [],
      product_tax_assignments: [],
      product_price_tier_assignments: [],
      stock_levels: [],
      stores: { id: 1, name: 'T', slug: 't' },
      _count: { product_variants: 0, product_images: 0, reviews: 0 },
      ...over,
    });

    // Enruta el `findMany` doble del path rank: la light (select, sin include)
    // devuelve `light`; el hydrate (include) devuelve las filas pedidas en
    // ORDEN INVERSO — Prisma no respeta el orden del `in`, el servicio debe
    // restaurarlo (re-sort por pageIds + re-score tier-2).
    const routeScanHydrate = (
      light: any[],
      fullById: Map<number, any>,
      onSelect?: (args: any) => any,
    ) => {
      mockPrismaService.products.findMany.mockImplementation((args: any) => {
        if (args?.select && !args?.include) {
          if (onSelect) return onSelect(args);
          return Promise.resolve(light);
        }
        const ids: number[] | undefined = args?.where?.id?.in;
        const rows = ids
          ? ids.map((id) => fullById.get(id)).filter(Boolean)
          : [...fullById.values()];
        return Promise.resolve([...rows].reverse());
      });
    };

    beforeEach(() => {
      // Cada test smart parte de legacy + miss: mockResolvedValue persiste
      // entre tests (clearAllMocks no lo borra) y un l2 de un test anterior
      // contaminaría al siguiente.
      primeSearchPath('legacy');
      mockCacheManager.get.mockResolvedValue(null);
    });

    it('path l1 + mult-token → AND×OR con tokens normalizados, orden legacy', async () => {
      primeSearchPath('l1');
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      const result = await service.findAll({
        search: 'cafe chocolate',
        page: 1,
        limit: 10,
      });

      const where = mockPrismaService.products.findMany.mock.calls[0][0].where;
      // Un AND por token (ADR-02); el OR legacy de frase desaparece.
      expect(where.AND).toHaveLength(2);
      expect(where.OR).toBeUndefined();
      // Tokens normalizados (lower + símbolos→espacio).
      expect(where.AND[0].OR).toContainEqual({
        name: { contains: 'cafe', mode: 'insensitive' },
      });
      expect(where.AND[1].OR).toContainEqual({
        name: { contains: 'chocolate', mode: 'insensitive' },
      });
      // 3 escalares + 2 de variantes por token (unión sobre 5 espacios).
      expect(where.AND[0].OR).toHaveLength(5);
      expect(where.AND[0].OR).toContainEqual({
        product_variants: {
          some: { name: { contains: 'cafe', mode: 'insensitive' } },
        },
      });
      expect(where.AND[0].OR).toContainEqual({
        product_variants: {
          some: { sku: { contains: 'cafe', mode: 'insensitive' } },
        },
      });
      // L1 = recall nuevo, orden legacy by design (el rank es L2).
      expect(mockPrismaService.products.findMany).toHaveBeenCalledTimes(1);
      expect(result.meta.search).toEqual({
        rank_mode: 'legacy',
        layer: 'l1',
        degraded: false,
      });
    });

    it('path l1 + query acentuada → frase legacy (paridad, finding #2)', async () => {
      primeSearchPath('l1');
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      const result = await service.findAll({
        search: 'café chocolate',
        page: 1,
        limit: 10,
      });

      // `café`→`cafe` en el tokenizer volvería el AND inmatcheable en
      // `contains` (accent-sensitive): legacy byte-idéntico a prod.
      const where = mockPrismaService.products.findMany.mock.calls[0][0].where;
      expect(where.AND).toBeUndefined();
      expect(where.OR).toEqual([
        { name: { contains: 'café chocolate', mode: 'insensitive' } },
        { description: { contains: 'café chocolate', mode: 'insensitive' } },
        { sku: { contains: 'café chocolate', mode: 'insensitive' } },
      ]);
      expect(result.meta.search).toEqual({
        rank_mode: 'legacy',
        layer: 'l1',
        degraded: false,
      });
    });

    it('path legacy + mult-token → OR de frase legacy intacto (fail-closed)', async () => {
      primeSearchPath('legacy');
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      const result = await service.findAll({
        search: 'cafe chocolate',
        page: 1,
        limit: 10,
      });

      const where = mockPrismaService.products.findMany.mock.calls[0][0].where;
      expect(where.AND).toBeUndefined();
      expect(where.OR).toEqual([
        { name: { contains: 'cafe chocolate', mode: 'insensitive' } },
        { description: { contains: 'cafe chocolate', mode: 'insensitive' } },
        { sku: { contains: 'cafe chocolate', mode: 'insensitive' } },
      ]);
      expect(result.meta.search).toEqual({
        rank_mode: 'legacy',
        layer: 'legacy',
        degraded: false,
      });
    });

    it('rank-1: el exacto en nombre gana al parcial featured + skip-count (F-005)', async () => {
      primeSearchPath('l2');
      // Pesos: name word 40, description word 15, fullCoverage 15,
      // allInPrimary 25. A: 40+40+15+25=120. B: 15+0=15 (coverage 1, sin
      // bonus). 120 > 15 ⇒ A primero aunque B sea featured.
      const light = [
        lightRow({
          id: 11,
          name: 'Café molido',
          sku: 'CAF-MOL-001',
          created_at: new Date('2024-01-01T00:00:00.000Z'),
        }),
        lightRow({
          id: 22,
          name: 'Azúcar morena',
          description: 'Endulza tu café de la mañana',
          sku: 'AZU-001',
          is_featured: true,
        }),
      ];
      const fullById = new Map([
        [
          11,
          fullRow({
            id: 11,
            name: 'Café molido',
            sku: 'CAF-MOL-001',
            created_at: new Date('2024-01-01T00:00:00.000Z'),
          }),
        ],
        [
          22,
          fullRow({
            id: 22,
            name: 'Azúcar morena',
            description: 'Endulza tu café de la mañana',
            sku: 'AZU-001',
            is_featured: true,
          }),
        ],
      ]);
      routeScanHydrate(light, fullById);

      const result = await service.findAll({
        search: 'cafe molido',
        page: 1,
        limit: 10,
      });

      // El hydrate devolvió [22,11]; el servicio restaura [11,22].
      expect(result.data.map((row: any) => row.id)).toEqual([11, 22]);
      expect(result.meta).toEqual({
        total: 2,
        page: 1,
        limit: 10,
        totalPages: 1,
        search: { rank_mode: 'ranked', layer: 'l2', degraded: false },
      });
      // F-005: con rank el total es el conjunto rankeado — sin `count`.
      expect(mockPrismaService.products.count).not.toHaveBeenCalled();
      // Scan + hydrate: exactamente 2 round-trips.
      expect(mockPrismaService.products.findMany).toHaveBeenCalledTimes(2);
      expect(
        mockPrismaService.products.findMany.mock.calls[1][0].where.id,
      ).toEqual({ in: [11, 22] });
      // F-046: id-list completa cacheada 45s (no solo la página).
      expect(mockCacheManager.set).toHaveBeenCalledWith(
        expect.stringMatching(/^products:smartsearch:1:[0-9a-f]{12}:[0-9a-f]{12}$/),
        { ids: [11, 22], total: 2 },
        45_000,
      );
    });

    it('featured desempat: a igual score/coverage gana featured', async () => {
      primeSearchPath('l2');
      // 'cafe' vs name 'Café' (exacto 120) + fullCoverage 15 + allInPrimary
      // 25 = 160 en ambas; coverage 1 en ambas ⇒ decide featured.
      const created = new Date('2024-06-01T00:00:00.000Z');
      const light = [
        lightRow({ id: 44, name: 'Café', created_at: created }),
        lightRow({
          id: 33,
          name: 'Café',
          is_featured: true,
          created_at: created,
        }),
      ];
      const fullById = new Map([
        [44, fullRow({ id: 44, name: 'Café', created_at: created })],
        [
          33,
          fullRow({
            id: 33,
            name: 'Café',
            is_featured: true,
            created_at: created,
          }),
        ],
      ]);
      routeScanHydrate(light, fullById);

      const result = await service.findAll({
        search: 'cafe',
        page: 1,
        limit: 10,
      });

      expect(result.data.map((row: any) => row.id)).toEqual([33, 44]);
      expect(result.meta.search).toEqual({
        rank_mode: 'ranked',
        layer: 'l2',
        degraded: false,
      });
    });

    it('orden determinista: input invertido → mismo orden; id DESC cierra', async () => {
      primeSearchPath('l2');
      // Gemelas en todo (160/1/no-featured/mismo created_at): solo queda el
      // id DESC. Sort estable + id ⇒ sin flips entre llamadas.
      const created = new Date('2024-06-01T00:00:00.000Z');
      const e = lightRow({ id: 55, name: 'Café', created_at: created });
      const f = lightRow({ id: 66, name: 'Café', created_at: created });
      const fullById = new Map([
        [55, fullRow({ id: 55, name: 'Café', created_at: created })],
        [66, fullRow({ id: 66, name: 'Café', created_at: created })],
      ]);
      const query = { search: 'cafe', page: 1, limit: 10 };

      routeScanHydrate([e, f], fullById);
      const first = await service.findAll(query);
      routeScanHydrate([f, e], fullById);
      const second = await service.findAll(query);

      expect(first.data.map((row: any) => row.id)).toEqual([66, 55]);
      expect(second.data.map((row: any) => row.id)).toEqual([66, 55]);
    });

    it('cache hit: página 2 no re-escanea ni cuenta (F-046)', async () => {
      primeSearchPath('l2');
      mockCacheManager.get.mockResolvedValueOnce({
        ids: [11, 22, 33, 44, 55],
        total: 5,
      });
      const fullById = new Map([
        [33, fullRow({ id: 33, name: 'Café molido', sku: 'C-33' })],
        [
          44,
          fullRow({
            id: 44,
            name: 'Azúcar',
            description: 'para el cafe',
            sku: 'A-44',
          }),
        ],
      ]);
      mockPrismaService.products.findMany.mockImplementation((args: any) => {
        if (args?.select && !args?.include) {
          throw new Error('el hit no debe escanear');
        }
        const ids: number[] = args?.where?.id?.in ?? [];
        return Promise.resolve(ids.map((id) => fullById.get(id)));
      });

      const result = await service.findAll({
        search: 'cafe molido',
        page: 2,
        limit: 2,
      });

      // Slice [33,44] de la id-list; el re-score tier-2 confirma el orden
      // (120 vs 15) en vez de confiarlo a ciegas.
      expect(result.data.map((row: any) => row.id)).toEqual([33, 44]);
      expect(result.meta.total).toBe(5);
      expect(result.meta.search).toEqual({
        rank_mode: 'ranked',
        layer: 'l2',
        degraded: false,
      });
      expect(mockPrismaService.products.count).not.toHaveBeenCalled();
      expect(mockPrismaService.products.findMany).toHaveBeenCalledTimes(1);
    });

    // ---- FAIL-OPEN (B.2/ERR-17): over-cap o throw ⇒ legacy + meta ---------

    it('over scan-cap → orderBy legacy + meta unranked_scan_cap (fail-open)', async () => {
      const envKey = 'POS_SMART_SEARCH_SCAN_CAP';
      const prev = process.env[envKey];
      process.env[envKey] = '3';
      try {
        primeSearchPath('l2');
        const light = [1, 2, 3, 4].map((id) =>
          lightRow({ id, name: `Café ${id}` }),
        );
        const fullById = new Map(
          [1, 2, 3, 4].map((id) => [
            id,
            fullRow({ id, name: `Café ${id}` }),
          ]),
        );
        // El scan pide cap+1 para detectar el desborde sin segundo round-trip.
        routeScanHydrate(light, fullById, (args: any) => {
          expect(args.take).toBe(4);
          return Promise.resolve(light);
        });
        mockPrismaService.products.count.mockResolvedValue(4);

        const result = await service.findAll({
          search: 'cafe',
          page: 1,
          limit: 10,
        });

        // La grilla NO se vacía: llegan las 4 filas por el path legacy.
        expect(result.data).toHaveLength(4);
        expect(result.meta.total).toBe(4);
        expect(result.meta.search).toEqual({
          rank_mode: 'unranked_scan_cap',
          layer: 'l2',
          degraded: true,
        });
        // Degradado ⇒ recount legacy + hydrate con skip/take.
        expect(mockPrismaService.products.count).toHaveBeenCalledTimes(1);
        expect(mockPrismaService.products.findMany).toHaveBeenCalledTimes(2);
        const legacyCall =
          mockPrismaService.products.findMany.mock.calls[1][0];
        expect(legacyCall.skip).toBe(0);
        expect(legacyCall.take).toBe(10);
        expect(legacyCall.where.id).toBeUndefined();
        // Sin rank no hay nada que cachear.
        expect(mockCacheManager.set).not.toHaveBeenCalled();
      } finally {
        if (prev === undefined) delete process.env[envKey];
        else process.env[envKey] = prev;
      }
    });

    it('hydrate lanza → re-fetch legacy + meta unranked_error (fail-open)', async () => {
      primeSearchPath('l2');
      const light = [
        lightRow({ id: 11, name: 'Café molido', sku: 'CAF-MOL-001' }),
        lightRow({
          id: 22,
          name: 'Azúcar morena',
          description: 'Endulza tu café de la mañana',
          sku: 'AZU-001',
        }),
      ];
      const fullById = new Map([
        [11, fullRow({ id: 11, name: 'Café molido', sku: 'CAF-MOL-001' })],
        [
          22,
          fullRow({
            id: 22,
            name: 'Azúcar morena',
            description: 'Endulza tu café de la mañana',
            sku: 'AZU-001',
          }),
        ],
      ]);
      let hydrateCalls = 0;
      mockPrismaService.products.findMany.mockImplementation((args: any) => {
        if (args?.select && !args?.include) {
          return Promise.resolve(light);
        }
        // Solo el hydrate acotado a la página rankeada falla; el re-fetch
        // legacy (mismo where, sin id.in) sana.
        if (args?.where?.id?.in) {
          hydrateCalls += 1;
          return Promise.reject(new Error('hydrate down'));
        }
        return Promise.resolve([...fullById.values()]);
      });
      mockPrismaService.products.count.mockResolvedValue(2);

      const result = await service.findAll({
        search: 'cafe molido',
        page: 1,
        limit: 10,
      });

      expect(hydrateCalls).toBe(1);
      expect(result.data).toHaveLength(2);
      expect(result.meta.total).toBe(2);
      expect(result.meta.search).toEqual({
        rank_mode: 'unranked_error',
        layer: 'l2',
        degraded: true,
      });
      // Scan + hydrate-roto + re-fetch legacy.
      expect(mockPrismaService.products.findMany).toHaveBeenCalledTimes(3);
      expect(mockPrismaService.products.count).toHaveBeenCalledTimes(1);
    });

    it('cutover rechaza → legacy fail-closed (never-throw)', async () => {
      mockSearchPath.resolveSearchPathFor.mockRejectedValueOnce(
        new Error('cutover down'),
      );
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      const result = await service.findAll({
        search: 'cafe chocolate',
        page: 1,
        limit: 10,
      });

      const where = mockPrismaService.products.findMany.mock.calls[0][0].where;
      expect(where.AND).toBeUndefined();
      expect(where.OR).toEqual([
        { name: { contains: 'cafe chocolate', mode: 'insensitive' } },
        { description: { contains: 'cafe chocolate', mode: 'insensitive' } },
        { sku: { contains: 'cafe chocolate', mode: 'insensitive' } },
      ]);
      expect(result.meta.search).toEqual({
        rank_mode: 'legacy',
        layer: 'legacy',
        degraded: false,
      });
      expect(mockPrismaService.products.findMany).toHaveBeenCalledTimes(1);
    });

    // ---- GATE tokens>0 (B.2/F-013): 1-char/stopwords ⇒ legacy -------------

    it("search 1-char 'e' + l2 → legacy, sin rank ni caché", async () => {
      primeSearchPath('l2');
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      const result = await service.findAll({
        search: 'e',
        page: 1,
        limit: 10,
      });

      // 0 tokens: el where cae a la frase legacy y el rank ni se intenta.
      const where = mockPrismaService.products.findMany.mock.calls[0][0].where;
      expect(where.AND).toBeUndefined();
      expect(where.OR).toEqual([
        { name: { contains: 'e', mode: 'insensitive' } },
        { description: { contains: 'e', mode: 'insensitive' } },
        { sku: { contains: 'e', mode: 'insensitive' } },
      ]);
      // layer=l2 (cutover) pero rank_mode=legacy (gate): la distinción que
      // impide que meta.search mienta `ranked` sobre conjunto legacy.
      expect(result.meta.search).toEqual({
        rank_mode: 'legacy',
        layer: 'l2',
        degraded: false,
      });
      expect(mockPrismaService.products.findMany).toHaveBeenCalledTimes(1);
      expect(mockCacheManager.get).not.toHaveBeenCalled();
      expect(mockPrismaService.products.count).toHaveBeenCalledTimes(1);
    });

    it("search solo-stopwords 'de la' + l2 → fallback frase legacy", async () => {
      primeSearchPath('l2');
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      const result = await service.findAll({
        search: 'de la',
        page: 1,
        limit: 10,
      });

      const where = mockPrismaService.products.findMany.mock.calls[0][0].where;
      expect(where.AND).toBeUndefined();
      expect(where.OR).toEqual([
        { name: { contains: 'de la', mode: 'insensitive' } },
        { description: { contains: 'de la', mode: 'insensitive' } },
        { sku: { contains: 'de la', mode: 'insensitive' } },
      ]);
      expect(result.meta.search).toEqual({
        rank_mode: 'legacy',
        layer: 'l2',
        degraded: false,
      });
      expect(mockPrismaService.products.findMany).toHaveBeenCalledTimes(1);
      expect(mockCacheManager.get).not.toHaveBeenCalled();
    });

    // ---- BARCODE — RAMA INTACTA (FB-02/DB-01) -------------------------------

    it('barcode positivo: fixture producto/variante/tier intacto + scanned_price_tier_id', async () => {
      const row = fullRow({
        id: 5,
        name: 'Caja x12',
        sku: 'CJ-12',
        barcode: '7701234000012',
        product_variants: [
          {
            id: 51,
            name: 'Caja x12',
            sku: 'CJ-12',
            barcode: '7701234000012-V',
            price_override: 12000,
            cost_price: 9000,
            profit_margin: 25,
            is_on_sale: false,
            sale_price: null,
            stock_quantity: 7,
            track_inventory_override: null,
            service_duration_minutes: null,
            service_pricing_type: null,
            buffer_minutes: null,
            preparation_time_minutes: null,
            attributes: null,
            stock_levels: [],
          },
        ],
        product_price_tier_assignments: [
          { price_tier_id: 7, barcode: 'T-770' },
        ],
        _count: { product_variants: 1, product_images: 0, reviews: 0 },
      });
      mockPrismaService.products.findMany.mockResolvedValue([row]);
      mockPrismaService.products.count.mockResolvedValue(1);
      Object.assign(mockPrismaService, {
        price_tiers: {
          findMany: jest.fn().mockResolvedValue([
            { id: 7, name: 'Caja x12', kind: 'sale_unit', is_active: true, units_per_package: 12 },
          ]),
        },
        product_price_tier_overrides: {
          findMany: jest.fn().mockResolvedValue([
            { product_id: 5, price_tier_id: 7, variant_id: null, override_price: '100000', override_units_per_package: null },
          ]),
        },
      });

      const result = await service.findAll({
        barcode: 'T-770',
        include_variants: true,
        page: 1,
        limit: 10,
      });

      // OR exacto sobre los 3 espacios del namespace (producto/variante/tier).
      const where = mockPrismaService.products.findMany.mock.calls[0][0].where;
      expect(where.OR).toEqual([
        { barcode: { equals: 'T-770' } },
        { product_variants: { some: { barcode: { equals: 'T-770' } } } },
        {
          product_price_tier_assignments: {
            some: { barcode: { equals: 'T-770' } },
          },
        },
      ]);
      expect(where.AND).toBeUndefined();
      // La rama barcode no toca cutover ni rank.
      expect(mockSearchPath.resolveSearchPathFor).not.toHaveBeenCalled();
      expect(mockCacheManager.get).not.toHaveBeenCalled();
      expect(result.meta.search).toBeUndefined();
      // Fixture intacto: la variante mapea con su barcode y el tier escaneado
      // se resuelve (el POS cobra la presentación correcta sin adivinar).
      expect((result.data[0] as any).scanned_price_tier_id).toBe(7);
      // La caja llega con su precio: el Cajero no puede abrir las listas.
      expect((result.data[0] as any).scanned_presentation).toMatchObject({
        barcode: 'T-770',
        tier: { id: 7, units_per_package: 12 },
        overrides: [{ price_tier_id: 7, variant_id: null, override_price: 100000 }],
      });
      expect((result.data[0] as any).has_variants).toBe(true);
      expect((result.data[0] as any).product_variants[0]).toEqual(
        expect.objectContaining({
          id: 51,
          sku: 'CJ-12',
          barcode: '7701234000012-V',
        }),
      );
    });

    it('search⊗barcode: con barcode, search se anula (DB-01)', async () => {
      primeSearchPath('l2');
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      const result = await service.findAll({
        search: 'cafe',
        barcode: '7701234',
        page: 1,
        limit: 10,
      });

      const where = mockPrismaService.products.findMany.mock.calls[0][0].where;
      expect(where.OR).toEqual([
        { barcode: { equals: '7701234' } },
        { product_variants: { some: { barcode: { equals: '7701234' } } } },
        {
          product_price_tier_assignments: {
            some: { barcode: { equals: '7701234' } },
          },
        },
      ]);
      expect(where.AND).toBeUndefined();
      expect(JSON.stringify(where)).not.toContain('cafe');
      expect(mockSearchPath.resolveSearchPathFor).not.toHaveBeenCalled();
      expect(mockPrismaService.products.findMany).toHaveBeenCalledTimes(1);
      // Hay search, pero barcode fuerza legacy en ambos ejes.
      expect(result.meta.search).toEqual({
        rank_mode: 'legacy',
        layer: 'legacy',
        degraded: false,
      });
    });

    // ---- COCINA SIN DINERO (QUI-727/ADR-10) --------------------------------

    it('cocina no recibe dinero en findAll (ni en variantes)', async () => {
      jest
        .spyOn(RequestContextService, 'getRoles')
        .mockReturnValue(['kitchen']);
      const row = fullRow({
        id: 5,
        name: 'Bandeja paisa',
        base_price: 25000,
        cost_price: 12000,
        profit_margin: 52,
        product_variants: [
          {
            id: 51,
            name: 'Bandeja paisa',
            sku: 'BP-01',
            barcode: null,
            price_override: 27000,
            cost_price: 13000,
            profit_margin: 50,
            is_on_sale: false,
            sale_price: 24000,
            stock_quantity: 4,
            track_inventory_override: null,
            service_duration_minutes: null,
            service_pricing_type: null,
            buffer_minutes: null,
            preparation_time_minutes: 20,
            attributes: null,
            stock_levels: [],
          },
        ],
        _count: { product_variants: 1, product_images: 0, reviews: 0 },
      });
      mockPrismaService.products.findMany.mockResolvedValue([row]);
      mockPrismaService.products.count.mockResolvedValue(1);

      const result = await service.findAll({
        page: 1,
        limit: 10,
        include_variants: true,
      });

      const dto = result.data[0] as any;
      for (const money of [
        'cost_price',
        'profit_margin',
        'base_price',
        'sale_price',
        'final_price',
        'active_promotion',
        'sale_config_summary',
      ]) {
        expect(dto).not.toHaveProperty(money);
      }
      // Lo estructural y el stock sí viajan (cocina los consume).
      expect(dto).toEqual(
        expect.objectContaining({
          id: 5,
          name: 'Bandeja paisa',
          state: ProductState.ACTIVE,
          total_stock_available: 0,
        }),
      );
      const variant = dto.product_variants[0];
      for (const money of [
        'cost_price',
        'profit_margin',
        'sale_price',
        'price_override',
        'final_price',
      ]) {
        expect(variant).not.toHaveProperty(money);
      }
      expect(variant).toEqual(
        expect.objectContaining({ id: 51, sku: 'BP-01', stock_quantity: 4 }),
      );
    });

    // ---- findIds PARIDAD DE CONJUNTO (DB-17) ---------------------------------

    it('findIds usa el mismo where smart que findAll (select-all exacto)', async () => {
      primeSearchPath('l1');
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);
      const query = {
        search: 'cafe chocolate',
        state: ProductState.ACTIVE,
      } as ProductQueryDto;

      await service.findAll(query);
      const whereFindAll =
        mockPrismaService.products.findMany.mock.calls[0][0].where;
      expect(whereFindAll.AND).toHaveLength(2);

      mockPrismaService.products.findMany.mockClear();
      mockPrismaService.products.count.mockClear();
      mockSearchPath.resolveSearchPathFor.mockClear();

      const ids = await service.findIds(query);
      const whereFindIds =
        mockPrismaService.products.findMany.mock.calls[0][0].where;

      // Mismo conjunto: "seleccionar todo" opera sobre lo que se ve.
      expect(whereFindIds).toEqual(whereFindAll);
      expect(ids).toEqual({ ids: [], total: 0, capped: false });
      // findIds resuelve el cutover UNA vez (el path decide where + raw).
      // En l1 cae al ORM con el where idéntico.
      expect(mockSearchPath.resolveSearchPathFor).toHaveBeenCalledTimes(1);
    });

    // ---- TENANT NEGATIVO (DB-11) ----------------------------------------------

    it('cutover global + caché del rank por tienda del contexto', async () => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: 2, organization_id: 1, user_id: 9 } as any);
      jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(2);
      primeSearchPath('l2');
      routeScanHydrate(
        [lightRow({ id: 9, name: 'Café' })],
        new Map([[9, fullRow({ id: 9, name: 'Café' })]]),
      );

      await service.findAll({ search: 'cafe', page: 1, limit: 10 });

      expect(mockSearchPath.resolveSearchPathFor).toHaveBeenCalledWith();
      expect(mockCacheManager.set).toHaveBeenCalledWith(
        expect.stringMatching(/^products:smartsearch:2:/),
        expect.anything(),
        expect.anything(),
      );
    });

    it('tienda B≁A: la id-list rankeada de B nunca sirve a A', async () => {
      // Las filas las escopa StorePrismaService (DB-11, cubierto por sus
      // specs); aquí se fija que la CAPA RANK tampoco cruza tiendas: el cutover
      // es global pero la caché va por store_id: un hit de B es miss para A.
      primeSearchPath('l2');
      mockCacheManager.get.mockImplementation((key: string) =>
        Promise.resolve(
          key.includes(':2:') ? { ids: [99], total: 1 } : null,
        ),
      );
      const fullById = new Map([
        [7, fullRow({ id: 7, name: 'Café de A' })],
        [99, fullRow({ id: 99, name: 'Café de B' })],
      ]);
      mockPrismaService.products.findMany.mockImplementation((args: any) => {
        if (args?.select && !args?.include) {
          return Promise.resolve([lightRow({ id: 7, name: 'Café de A' })]);
        }
        const ids: number[] | undefined = args?.where?.id?.in;
        const rows = ids
          ? ids.map((id) => fullById.get(id)).filter(Boolean)
          : [...fullById.values()];
        return Promise.resolve(rows);
      });
      const query = { search: 'cafe', page: 1, limit: 10 };

      // Tienda 1 (contexto default): miss ⇒ re-escanea lo suyo.
      const resA = await service.findAll(query);
      const selectCallsA = mockPrismaService.products.findMany.mock.calls.filter(
        ([args]: any[]) => args?.select && !args?.include,
      );
      expect(selectCallsA).toHaveLength(1);
      expect(resA.data.map((row: any) => row.id)).toEqual([7]);

      // Tienda 2: hit de SU caché (ids de B, jamás los de A).
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: 2, organization_id: 1, user_id: 9 } as any);
      jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(2);
      mockPrismaService.products.findMany.mockClear();
      const resB = await service.findAll(query);
      const selectCallsB = mockPrismaService.products.findMany.mock.calls.filter(
        ([args]: any[]) => args?.select && !args?.include,
      );
      expect(selectCallsB).toHaveLength(0);
      expect(resB.data.map((row: any) => row.id)).toEqual([99]);
      expect(
        mockPrismaService.products.findMany.mock.calls[0][0].where.id,
      ).toEqual({ in: [99] });
    });

    // ---- META.SEARCH AUSENTE + ERR-06 (documentación) --------------------------

    it('sin search → meta.search ausente y cutover ni se resuelve', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);

      const result = await service.findAll({ page: 1, limit: 10 });

      expect(result.meta.search).toBeUndefined();
      expect(mockSearchPath.resolveSearchPathFor).not.toHaveBeenCalled();
      expect(mockCacheManager.get).not.toHaveBeenCalled();
    });

    it('page=-1: el servicio PROPAGA el rechazo de Prisma (ERR-06, no traga)', async () => {
      // ERR-06 documentado, NO cambiado: page/limit<=0 pasa el DTO (sin @Min)
      // y Prisma rechaza skip/take. El servicio deja propagar; el shape
      // `200 success:false` lo produce el catch del controller (ver
      // products.controller.spec.ts ERR-06). Si este test enrojece porque el
      // servicio empieza a retornar en vez de lanzar, es un cambio de
      // contrato que requiere decisión explícita.
      mockPrismaService.products.findMany.mockRejectedValue(
        new Error(
          'Invalid `prisma.products.findMany()` invocation: Argument `skip` must be greater than or equal to 0.',
        ),
      );

      await expect(
        service.findAll({ page: -1, limit: 10 }),
      ).rejects.toThrow(/skip/);
    });
  });

  describe('POS SMART SEARCH TRIGRAM (C.3 — CP-pos-smart-search)', () => {
    const CTX_1 = {
      store_id: 1,
      organization_id: 1,
      user_id: 1,
      request_id: 'req-c3-001',
    } as any;

    const primeTrigram = () => {
      mockSearchPath.resolveSearchPathFor.mockResolvedValue({
        path: 'trigram',
        trigramCapable: true,
        killSwitch: false,
      });
      mockCacheManager.get.mockResolvedValue(null);
    };

    // Tx interactiva mockeada: corre el callback con un tx doble y expone
    // orden de llamadas (SET LOCAL primero) + SQL/params enviados.
    const primeTx = (rankRows: any[], countTotal: number) => {
      const calls: { method: string; sql: string }[] = [];
      const tx = {
        $executeRawUnsafe: jest.fn(async (sql: string) => {
          calls.push({ method: 'exec', sql });
          return 0;
        }),
        $queryRawUnsafe: jest.fn(
          async (sql: string, ..._params: unknown[]) => {
            void _params;
            calls.push({ method: 'query', sql });
            if (!sql.includes('ORDER BY score')) return [{ total: countTotal }];
            return rankRows.map((row) => ({ ...row, total: countTotal }));
          },
        ),
      };
      (mockPrismaService as any).withoutScope = jest.fn(() => ({
        $transaction: jest.fn(async (fn: any) => fn(tx)),
      }));
      return { tx, calls };
    };

    const fullRow = (over: Record<string, any>) => ({
      id: over.id ?? 1,
      name: 'Sample Product',
      slug: 'sample-product',
      description: null,
      base_price: 100,
      sale_price: null,
      is_on_sale: false,
      sku: null,
      barcode: null,
      cost_price: null,
      profit_margin: null,
      min_stock_level: null,
      reorder_point: null,
      state: ProductState.ACTIVE,
      pricing_type: 'unit',
      product_type: 'physical',
      track_inventory: false,
      available_for_ecommerce: true,
      is_featured: false,
      allow_pos_price_override: false,
      requires_batch_tracking: false,
      requires_booking: false,
      booking_mode: null,
      buffer_minutes: 0,
      is_recurring: false,
      service_duration_minutes: null,
      service_modality: null,
      service_pricing_type: null,
      service_instructions: null,
      created_at: new Date('2024-06-01T00:00:00.000Z'),
      product_images: [],
      brands: null,
      product_categories: [],
      product_tax_assignments: [],
      product_price_tier_assignments: [],
      stock_levels: [],
      stores: { id: 1, name: 'T', slug: 't' },
      _count: { product_variants: 0, product_images: 0, reviews: 0 },
      ...over,
    });

    beforeEach(() => {
      primeTrigram();
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1,
        organization_id: 1,
        user_id: 1,
      } as any);
    });

    it('trigram: SET LOCAL primero + rank + COUNT twin + meta layer trigram', async () => {
      const { tx, calls } = primeTx(
        [
          { id: 11 },
          { id: 22 },
        ],
        2,
      );
      // Empate de score/coverage/featured a propósito: el re-score tier-2
      // post-hydrate re-ordena por created_at DESC (contrato compareSearchRank)
      // ⇒ 11 (más nuevo) primero. El SQL entrega la página, JS manda el orden.
      const byId = new Map([
        [
          11,
          fullRow({
            id: 11,
            name: 'Café molido',
            created_at: new Date('2024-06-02T00:00:00.000Z'),
          }),
        ],
        [
          22,
          fullRow({
            id: 22,
            name: 'Café en grano',
            created_at: new Date('2024-06-01T00:00:00.000Z'),
          }),
        ],
      ]);
      mockPrismaService.products.findMany.mockImplementation((args: any) =>
        Promise.resolve(
          (args?.where?.id?.in ?? []).map((id: number) => byId.get(id)),
        ),
      );

      const result = await RequestContextService.run(CTX_1, () =>
        service.findAll({ search: 'cafe', page: 1, limit: 10 }),
      );

      // Orden de tx: timeout → rank. El total viaja en las filas (QUI-1396).
      expect(calls.map((c) => c.method)).toEqual(['exec', 'query']);
      expect(calls[0]?.sql).toBe(
        "SELECT set_config('statement_timeout', '2000ms', true), set_config('jit', 'off', true)",
      );
      expect(calls[1]?.sql).toContain('ORDER BY score DESC');
      expect(calls[1]?.sql).toContain('COUNT(*) OVER()');
      // Placeholders, no interpolación: el token no aparece literal.
      expect(calls[1]?.sql).not.toContain('cafe');
      expect(tx.$queryRawUnsafe.mock.calls[0].slice(1)).toContain('%cafe%');
      // Scope $1 = tienda del ALS.
      expect(tx.$queryRawUnsafe.mock.calls[0][1]).toBe(1);
      // Outcome → hydrate por ids + total del twin (F-005, sin count Prisma).
      expect(mockPrismaService.products.count).not.toHaveBeenCalled();
      expect(result.meta.total).toBe(2);
      expect(result.meta.search).toEqual({
        rank_mode: 'ranked',
        layer: 'trigram',
        degraded: false,
      });
      expect(result.data.map((p: any) => p.id)).toEqual([11, 22]);
      // Hydrate trigram: ids + escalares, SIN el AND×OR de texto (el raw ya
      // filtró con acentos; re-aplicarlo vaciaría la página).
      const hydrateCall = mockPrismaService.products.findMany.mock.calls.find(
        (call: any[]) => Array.isArray(call[0]?.where?.id?.in),
      );
      expect(hydrateCall).toBeDefined();
      const hydrateWhere = hydrateCall[0].where;
      expect(hydrateWhere.id).toEqual({ in: [11, 22] });
      expect(hydrateWhere.AND).toBeUndefined();
      expect(hydrateWhere.OR).toBeUndefined();
      expect(hydrateWhere.state).toBeDefined();
    });

    it('QUI-1396: una página pasada del final conserva el total real (cuenta aparte)', async () => {
      const { calls } = primeTx([], 37);
      mockPrismaService.products.findMany.mockResolvedValue([]);
      const result = await RequestContextService.run(CTX_1, () =>
        service.findAll({ search: 'cafe', page: 9, limit: 10 }),
      );
      expect(calls.map((c) => c.method)).toEqual(['exec', 'query', 'query']);
      expect(result.data).toEqual([]);
      expect(result.meta.total).toBe(37);
    });

    it('F-004 negativo 1: ALS vacío (solo spy estático) → Forbidden, sin SQL', async () => {
      const { tx } = primeTx([], 0);
      // Sin RequestContextService.run: ALS vacío aunque getContext diga 1.
      await expect(
        service.findAll({ search: 'cafe', page: 1, limit: 10 }),
      ).rejects.toThrow(ForbiddenException);
      expect(tx.$queryRawUnsafe).not.toHaveBeenCalled();
      expect(tx.$executeRawUnsafe).not.toHaveBeenCalled();
    });

    it('F-004 negativo 2: ALS tienda 2 ≠ caller 1 → Forbidden (cero filas)', async () => {
      const { tx } = primeTx([{ id: 99 }], 1);
      await expect(
        RequestContextService.run(
          { ...CTX_1, store_id: 2 },
          () => service.findAll({ search: 'cafe', page: 1, limit: 10 }),
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(tx.$queryRawUnsafe).not.toHaveBeenCalled();
    });

    it('F-085: throw del driver → unranked_error + meta genérica (cero eco)', async () => {
      (mockPrismaService as any).withoutScope = jest.fn(() => ({
        $transaction: jest.fn(async () => {
          throw new Error(
            'function unaccent(text) does not exist HINT: products_search_name_trgm_idx',
          );
        }),
      }));
      mockPrismaService.products.findMany.mockResolvedValue([
        fullRow({ id: 5 }),
      ]);
      mockPrismaService.products.count.mockResolvedValue(1);

      const result = await RequestContextService.run(CTX_1, () =>
        service.findAll({ search: 'cafe', page: 1, limit: 10 }),
      );

      expect(result.meta.search).toEqual({
        rank_mode: 'unranked_error',
        layer: 'trigram',
        degraded: true,
      });
      // El cliente ve filas legacy + meta genérica: ni rastro del driver.
      expect(JSON.stringify(result)).not.toContain('unaccent');
      expect(JSON.stringify(result)).not.toContain('products_search_');
      expect(result.data).toHaveLength(1);
    });

    it('request_id limpio viaja como comment; sucio se omite (no rompe SQL)', async () => {
      const { calls } = primeTx([], 0);
      mockPrismaService.products.findMany.mockResolvedValue([]);
      await RequestContextService.run(CTX_1, () =>
        service.findAll({ search: 'cafe', page: 1, limit: 10 }),
      );
      expect(calls[1]?.sql.startsWith('/* req:req-c3-001 */')).toBe(true);

      const evil = primeTx([], 0);
      await RequestContextService.run(
        { ...CTX_1, request_id: 'a*/ DROP TABLE x; --' },
        () => service.findAll({ search: 'cafe', page: 1, limit: 10 }),
      );
      expect(evil.calls[1]?.sql.startsWith('/*')).toBe(false);
      expect(evil.calls[1]?.sql).toContain('SELECT p.id AS id');
    });

    it('F-030 conductual: search `100%` no deja literal en el SQL', async () => {
      // `100%` normaliza a token `100` (el símbolo muere en el tokenizer);
      // el SQL solo ve $n y el patrón `%100%` viaja en params.
      const { tx, calls } = primeTx([], 0);
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);
      await RequestContextService.run(CTX_1, () =>
        service.findAll({ search: '100%', page: 1, limit: 10 }),
      );
      expect(calls[1]?.sql).not.toContain('100%');
      const params: unknown[] = tx.$queryRawUnsafe.mock.calls[0].slice(1);
      expect(params).toContain('%100%');
    });

    it('findIds trigram (DB-17): conjunto del raw + capped honesto', async () => {
      primeTx([{ id: 11 }, { id: 22 }], 1200);
      const result = await RequestContextService.run(CTX_1, () =>
        service.findIds({ search: 'cafe' } as any),
      );
      expect(result).toEqual({ ids: [11, 22], total: 1200, capped: true });
      // Cero Prisma ORM: el conjunto lo define el raw (acentos incluidos).
      expect(mockPrismaService.products.findMany).not.toHaveBeenCalled();
      expect(mockPrismaService.products.count).not.toHaveBeenCalled();
    });

    it('findIds trigram con without_brand/without_category: el SQL incluye los predicados (T8-H1)', async () => {
      const { calls } = primeTx([{ id: 11 }], 1);
      await RequestContextService.run(CTX_1, () =>
        service.findIds({
          search: 'cafe',
          without_brand: true,
          without_category: true,
        } as any),
      );
      const rank = calls.filter((c) => c.method === 'query');
      expect(rank.length).toBeGreaterThan(0);
      for (const c of rank) {
        expect(c.sql).toContain('p.brand_id IS NULL');
        expect(c.sql).toContain('NOT EXISTS (SELECT 1 FROM public.product_categories');
      }
    });

    it('findIds trigram sin los filtros: el SQL no los incluye', async () => {
      const { calls } = primeTx([{ id: 11 }], 1);
      await RequestContextService.run(CTX_1, () =>
        service.findIds({ search: 'cafe' } as any),
      );
      for (const c of calls.filter((x) => x.method === 'query')) {
        expect(c.sql).not.toContain('p.brand_id IS NULL');
        expect(c.sql).not.toContain('NOT EXISTS (SELECT 1 FROM public.product_categories');
      }
    });

    it('category_ids llega al SQL de findIds y findAll, y a la clave de caché (QUI-1364)', async () => {
      const { calls } = primeTx([{ id: 11 }], 1);
      mockPrismaService.products.findMany.mockResolvedValue([]);
      const query = { search: 'cafe', category_ids: [3, 7], without_category: true };
      await RequestContextService.run(CTX_1, () => service.findIds(query as any));
      await RequestContextService.run(CTX_1, () =>
        service.findAll({ ...query, page: 1, limit: 10 } as any),
      );
      const raw = calls.filter((c) => c.method === 'query');
      // El total viaja en la fila: una consulta por llamada (QUI-1396).
      expect(raw).toHaveLength(2);
      for (const c of raw) {
        expect(c.sql).toMatch(
          /\(EXISTS \(SELECT 1 FROM public\.product_categories pc WHERE pc\.product_id = p\.id AND pc\.category_id = ANY\(\$\d+::int\[\]\)\) OR NOT EXISTS/,
        );
      }

      const key = (q: any) =>
        (service as any).buildSmartSearchCacheKey(1, 'cafe', q);
      expect(key({ category_ids: [3] })).not.toBe(key({}));
      expect(key({ category_ids: [3] })).not.toBe(key({ category_ids: [3, 7] }));
      expect(key({ category_ids: [7, 3] })).toBe(key({ category_ids: [3, 7] }));
      expect(key({ category_ids: [] })).toBe(key({}));
    });

    it('clave de caché L2 difiere con/sin without_* y sin filtros no cambia', () => {
      const key = (q: any) =>
        (service as any).buildSmartSearchCacheKey(1, 'cafe', q);
      const base = key({ search: 'cafe' });
      expect(key({ search: 'cafe', without_brand: true })).not.toBe(base);
      expect(key({ search: 'cafe', without_category: true })).not.toBe(base);
      expect(key({ search: 'cafe', without_brand: true })).not.toBe(
        key({ search: 'cafe', without_category: true }),
      );
      expect(key({ search: 'cafe', without_brand: false })).toBe(base);
    });

    it('import_run con texto: manda el where filtrado, nunca el raw que no lo conoce (e2-11)', async () => {
      const { calls } = primeTx([{ id: 999 }], 1);
      (mockPrismaService as any).$queryRaw = jest.fn().mockResolvedValue([{ from: 5, to: 6 }]);
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);
      const query = { search: 'cafe', import_run: '00000000-0000-4000-8000-000000000012' };
      try {
        await RequestContextService.run(CTX_1, () => service.findIds(query as any));
        await RequestContextService.run(CTX_1, () =>
          service.findAll({ ...query, page: 1, limit: 10 } as any),
        );
      } finally {
        delete (mockPrismaService as any).$queryRaw;
      }
      expect(calls).toEqual([]);
      const wheres = mockPrismaService.products.findMany.mock.calls.map((c: any[]) => c[0].where);
      // findIds, y en findAll el recorrido en memoria: ninguna sin el filtro.
      expect(wheres.length).toBeGreaterThanOrEqual(2);
      for (const where of wheres) {
        expect(JSON.stringify(where)).toContain('{"id":{"gte":5,"lte":6}}');
      }
    });

    it('findIds: throw operativo del raw → fail-open a legacy', async () => {
      (mockPrismaService as any).withoutScope = jest.fn(() => ({
        $transaction: jest.fn(async () => {
          throw new Error('boom');
        }),
      }));
      mockPrismaService.products.findMany.mockResolvedValue([{ id: 5 }]);
      mockPrismaService.products.count.mockResolvedValue(1);
      const result = await RequestContextService.run(CTX_1, () =>
        service.findIds({ search: 'cafe' } as any),
      );
      expect(result).toEqual({ ids: [5], total: 1, capped: false });
    });

    it('findIds sin tienda en contexto → legacy (cero SQL crudo)', async () => {
      const { tx } = primeTx([{ id: 1 }], 1);
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue(
        undefined as any,
      );
      mockPrismaService.products.findMany.mockResolvedValue([]);
      mockPrismaService.products.count.mockResolvedValue(0);
      const result = await service.findIds({ search: 'cafe' } as any);
      expect(result).toEqual({ ids: [], total: 0, capped: false });
      expect(tx.$queryRawUnsafe).not.toHaveBeenCalled();
    });
  });
});
