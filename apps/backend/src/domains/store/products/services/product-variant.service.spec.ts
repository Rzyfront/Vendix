import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { ProductVariantService } from './product-variant.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { S3Service } from '../../../../common/services/s3.service';
import { LocationsService } from '../../inventory/locations/locations.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { AutoEntryService } from '../../accounting/auto-entries/auto-entry.service';

describe('ProductVariantService', () => {
  let service: ProductVariantService;
  let prismaService: StorePrismaService;

  const mockPrismaService = {
    products: {
      findFirst: jest.fn(),
    },
    product_price_tier_assignments: {
      findFirst: jest.fn(),
    },
    recipe_items: {
      count: jest.fn(),
    },
    product_variants: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    stock_reservations: {
      findFirst: jest.fn(),
    },
    stock_levels: {
      aggregate: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  const mockS3Service = {
    deleteFile: jest.fn().mockResolvedValue(undefined),
  };

  const mockLocationsService = {
    getDefaultLocation: jest.fn(),
  };

  const mockStockLevelManager = {
    updateStock: jest.fn(),
  };

  /**
   * La variante también valida su subcuenta PUC contra `chart_of_accounts`.
   * El doble APRUEBA a propósito: un `{}` reventaría con «is not a function» y
   * un rechazo haría fallar todos los casos por algo que este spec no prueba.
   */
  const mockAutoEntryService = {
    validateProductAccountCodes: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductVariantService,
        {
          provide: StorePrismaService,
          useValue: mockPrismaService,
        },
        { provide: S3Service, useValue: mockS3Service },
        { provide: LocationsService, useValue: mockLocationsService },
        { provide: StockLevelManager, useValue: mockStockLevelManager },
        {
          provide: RequestContextService,
          useValue: { getContext: () => ({ user_id: 1 }) },
        },
        { provide: AutoEntryService, useValue: mockAutoEntryService },
      ],
    }).compile();

    service = module.get<ProductVariantService>(ProductVariantService);
    prismaService = module.get<StorePrismaService>(StorePrismaService);

    // Default: no active stock reservations
    mockPrismaService.stock_reservations.findFirst.mockResolvedValue(null);
    // Default: no stock change requested
    mockPrismaService.stock_levels.aggregate.mockResolvedValue({
      _sum: { quantity_available: 0 },
    });

    // $transaction executes the callback with a transaction client `p`.
    // We forward the same mocked prisma methods onto the transaction client
    // so calls inside the callback (update, findUnique, etc.) are observable.
    mockPrismaService.$transaction.mockImplementation(async (callback: any) => {
      return callback(mockPrismaService);
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // ─────────────────────────────────────────────────────────────────
  // Regression: PR #294 — variant image_id contract
  //
  // updateVariant() debe IGNORAR `image_id` y `variant_image_url` del
  // DTO. La gestión de la imagen de variante la hace exclusivamente
  // el orquestador ProductsService.update(). Si alguien futuro rompe
  // este contrato, los siguientes tests deben fallar.
  // ─────────────────────────────────────────────────────────────────
  describe('updateVariant — image_id contract (regression PR #294)', () => {
    const existingVariant = {
      id: 1,
      product_id: 10,
      sku: 'VAR-OLD-SKU',
      name: 'Variant',
      price_override: 50,
      cost_price: 20,
      profit_margin: 150,
      is_on_sale: false,
      sale_price: null,
      image_id: 456, // imagen previa
      track_inventory_override: null,
      products: {
        id: 10,
        store_id: 1,
        product_type: 'physical',
        base_price: 100,
      },
    };

    it('debe descartar image_id del DTO y NO sobrescribir la imagen existente', async () => {
      mockPrismaService.product_variants.findUnique.mockResolvedValue(
        existingVariant,
      );
      mockPrismaService.product_variants.update.mockResolvedValue({
        ...existingVariant,
        sku: 'VAR-NEW-SKU',
      });

      await service.updateVariant(1, {
        sku: 'VAR-NEW-SKU',
        image_id: 999, // <-- intento malicioso de reasignar la imagen
      } as any);

      // Capturar lo que update() recibió en su `data`
      const updateCall = mockPrismaService.product_variants.update.mock.calls[0];
      const updateData = updateCall[0].data;

      // 1. La imagen previa (456) NO fue pisada a 999
      expect(updateData).not.toHaveProperty('image_id');
      // 2. El SKU sí se actualizó (sanity check de que la destructura es selectiva)
      expect(updateData.sku).toBe('VAR-NEW-SKU');
    });

    it('debe descartar variant_image_url del DTO (no causa efecto colateral)', async () => {
      mockPrismaService.product_variants.findUnique.mockResolvedValue(
        existingVariant,
      );
      mockPrismaService.product_variants.update.mockResolvedValue(
        existingVariant,
      );

      await service.updateVariant(1, {
        sku: 'VAR-NEW-SKU',
        variant_image_url: 'data:image/png;base64,AAAA', // intento de subir imagen
      } as any);

      const updateData =
        mockPrismaService.product_variants.update.mock.calls[0][0].data;

      // variant_image_url es procesado por el orquestador, NO aquí
      expect(updateData).not.toHaveProperty('variant_image_url');
    });

    it('debe descartar image_id=null explícito (no nulifica accidentalmente)', async () => {
      mockPrismaService.product_variants.findUnique.mockResolvedValue(
        existingVariant,
      );
      mockPrismaService.product_variants.update.mockResolvedValue(
        existingVariant,
      );

      await service.updateVariant(1, {
        sku: 'VAR-NEW-SKU',
        image_id: null, // peligro: si pasa, podría nulificar la imagen existente
      } as any);

      const updateData =
        mockPrismaService.product_variants.update.mock.calls[0][0].data;

      // La clave es que NO se llame al `update` con image_id: null,
      // porque ese era el comportamiento que rompía la FK del bug original.
      expect(updateData).not.toHaveProperty('image_id');
    });
  });

  describe('updateVariant — unidad de duración del alquiler (S2, T15)', () => {
    const variant = (product_type: string) => ({
      id: 1,
      product_id: 10,
      sku: 'ALQ-4H',
      name: 'Variante',
      price_override: 50,
      cost_price: 20,
      profit_margin: 150,
      is_on_sale: false,
      sale_price: null,
      track_inventory_override: null,
      products: { id: 10, store_id: 1, product_type, base_price: 100 },
    });

    it('persiste service_duration_unit en la variante de un servicio', async () => {
      mockPrismaService.product_variants.findFirst.mockResolvedValue(variant('service'));
      mockPrismaService.product_variants.findUnique.mockResolvedValue(variant('service'));
      mockPrismaService.product_variants.update.mockResolvedValue(variant('service'));

      await service.updateVariant(1, { service_duration_unit: 'day' } as any);

      expect(mockPrismaService.product_variants.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ service_duration_unit: 'day' }) }),
      );
    });

    it('rechaza la unidad en la variante de un producto que no es servicio', async () => {
      mockPrismaService.product_variants.findFirst.mockResolvedValue(variant('physical'));
      mockPrismaService.product_variants.findUnique.mockResolvedValue(variant('physical'));

      await expect(service.updateVariant(1, { service_duration_unit: 'hour' } as any)).rejects.toThrow(
        'Service-specific fields can only be set on service product variants',
      );
      expect(mockPrismaService.product_variants.update).not.toHaveBeenCalled();
    });
  });

  describe('valores esperados', () => {
    it.each([
      [1, true],
      [0, false],
    ])('con %i filas iguales a lo leído, escribe: %s', async (count, writes) => {
      const row = {
        id: 1,
        product_id: 10,
        price_override: 50,
        is_on_sale: false,
        sale_price: null,
        products: { id: 10, store_id: 1, product_type: 'physical', base_price: 100 },
      };
      mockPrismaService.product_variants.findUnique.mockResolvedValue(row);
      mockPrismaService.product_variants.findFirst.mockResolvedValue(row);
      mockPrismaService.product_variants.update.mockClear();
      mockPrismaService.product_variants.update.mockResolvedValue(row);
      const updateMany = jest.fn().mockResolvedValue({ count });
      (mockPrismaService.product_variants as any).updateMany = updateMany;

      const saved = service.updateVariant(
        1,
        { price_override: 60 } as any,
        undefined,
        { price_override: 50 },
      );
      if (writes) await saved;
      else await expect(saved).rejects.toMatchObject({ status: 409 });
      expect(updateMany.mock.calls[0][0].where).toEqual({ price_override: 50, id: 1 });
      expect(mockPrismaService.product_variants.update).toHaveBeenCalledTimes(
        writes ? 1 : 0,
      );
    });

    it('si cambió el precio del producto que la variante hereda, no escribe', async () => {
      const row = {
        id: 1,
        product_id: 10,
        price_override: null,
        products: { id: 10, store_id: 7, product_type: 'physical', base_price: 200 },
      };
      mockPrismaService.product_variants.findUnique.mockResolvedValue(row);
      const guardProduct = jest.fn().mockResolvedValue({ count: 0 });
      (mockPrismaService.products as any).updateMany = guardProduct;
      const guardVariant = jest.fn().mockResolvedValue({ count: 1 });
      (mockPrismaService.product_variants as any).updateMany = guardVariant;
      const read = { base_price: 100, is_on_sale: false, sale_price: null };

      await expect(
        service.updateVariant(
          1,
          { price_override: 108 } as any,
          undefined,
          { price_override: null },
          read,
        ),
      ).rejects.toMatchObject({ status: 409 });
      expect(guardProduct.mock.calls[0][0].where).toEqual({
        ...read,
        id: 10,
        store_id: 7,
      });
      expect(guardVariant).not.toHaveBeenCalled();
      expect(mockPrismaService.product_variants.update).not.toHaveBeenCalled();
    });
  });

  // QUI-1118 — los endpoints sueltos de variante validaban el SKU pero no el
  // código de barras: el POS terminaba agregando otro producto al escanear.
  describe('código de barras único (QUI-1118)', () => {
    const variant = {
      id: 1,
      product_id: 10,
      sku: 'B-001-V',
      barcode: '7700000000099',
      name: 'Variante',
      price_override: 50,
      cost_price: 20,
      profit_margin: 150,
      is_on_sale: false,
      sale_price: null,
      track_inventory_override: null,
      products: { id: 10, store_id: 1, product_type: 'physical', base_price: 100 },
    };

    beforeEach(() => {
      mockPrismaService.products.findFirst.mockResolvedValue(null);
      mockPrismaService.product_price_tier_assignments.findFirst.mockResolvedValue(null);
      mockPrismaService.recipe_items.count.mockResolvedValue(0);
    });

    it('rechaza editar una variante con el código de otro producto y no guarda', async () => {
      mockPrismaService.product_variants.findUnique.mockResolvedValue(variant);
      mockPrismaService.product_variants.findFirst.mockResolvedValue(null);
      mockPrismaService.products.findFirst.mockResolvedValue({ id: 20, name: 'Producto A' });

      await expect(
        service.updateVariant(1, { barcode: '7700000000001' } as any),
      ).rejects.toThrow('El código de barras ya está en uso por el producto "Producto A"');
      expect(mockPrismaService.product_variants.update).not.toHaveBeenCalled();
    });

    it('excluye la propia variante al validar el nuevo código', async () => {
      mockPrismaService.product_variants.findUnique.mockResolvedValue(variant);
      mockPrismaService.product_variants.findFirst.mockResolvedValue(null);
      mockPrismaService.product_variants.update.mockResolvedValue(variant);

      await service.updateVariant(1, { barcode: ' 7700000000002 ' } as any);

      expect(mockPrismaService.product_variants.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            barcode: { equals: '7700000000002' },
            NOT: { id: 1 },
          }),
        }),
      );
      expect(mockPrismaService.product_variants.update).toHaveBeenCalled();
    });

    it('no revalida si el código no cambia (duplicado heredado sigue editable)', async () => {
      mockPrismaService.product_variants.findUnique.mockResolvedValue(variant);
      mockPrismaService.product_variants.update.mockResolvedValue(variant);
      mockPrismaService.products.findFirst.mockResolvedValue({ id: 20, name: 'Producto A' });

      await service.updateVariant(1, { barcode: '7700000000099', name: 'Nuevo' } as any);

      expect(mockPrismaService.products.findFirst).not.toHaveBeenCalled();
      expect(mockPrismaService.product_variants.update).toHaveBeenCalled();
    });

    it('rechaza crear una variante con un código ya usado por otra variante', async () => {
      mockPrismaService.products.findFirst.mockResolvedValueOnce({
        id: 10,
        product_type: 'physical',
        state: 'active',
      });
      mockPrismaService.product_variants.findFirst
        .mockResolvedValueOnce(null) // SKU libre
        .mockResolvedValueOnce({ id: 7, products: { id: 30, name: 'Producto C' } });

      await expect(
        service.createVariant(10, { sku: 'B-002', barcode: '7700000000001' } as any),
      ).rejects.toThrow(
        'El código de barras ya está en uso por una variante del producto "Producto C"',
      );
      expect(mockPrismaService.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('updateVariant — fijar el stock con saldo negativo (QUI-1365)', () => {
    it.each([
      { rows: [{ location_id: 5, total: -10 }], change: 18, at: 5 },
      { rows: [{ location_id: 5, total: -3 }, { location_id: 6, total: 5 }], change: 6, at: 6 },
      { rows: [{ location_id: 5, total: 2 }], change: 6, at: 5 },
    ])('contar 8 con $rows ajusta $change', async ({ rows, change, at }) => {
      const variant = {
        id: 1, product_id: 10, sku: 'V-1', is_on_sale: false, track_inventory_override: null,
        products: { id: 10, store_id: 1, product_type: 'physical', base_price: 100 },
      };
      mockPrismaService.product_variants.findUnique.mockResolvedValue(variant);
      mockPrismaService.product_variants.update.mockResolvedValue(variant);
      (mockPrismaService as any).$queryRaw = jest.fn().mockResolvedValue(rows);
      // Sin flujos que gobiernen el ajuste.
      (mockPrismaService as any).workflow_definitions = { findMany: jest.fn().mockResolvedValue([]) };

      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ user_id: 1 } as any);

      await service.updateVariant(1, { stock_quantity: 8 } as any);

      expect(mockStockLevelManager.updateStock).toHaveBeenCalledWith(
        expect.objectContaining({ location_id: at, quantity_change: change }),
        expect.anything(),
      );
    });
  });

  describe('findUniqueVariantBySlug', () => {
    it('should find a variant by store ID and slug successfully', async () => {
      const expectedVariant = {
        id: 1,
        sku: 'VAR-001',
        price_override: 109.99,
        stock_quantity: 50,
        attributes: { color: 'red', size: 'L' },
        products: {
          id: 1,
          name: 'Test Product',
          slug: 'test-product',
          state: 'active',
          stores: {
            id: 1,
            name: 'Test Store',
          },
          brands: {
            id: 1,
            name: 'Test Brand',
          },
          product_images: [
            {
              id: 1,
              image_url: 'https://example.com/image.jpg',
              is_main: true,
            },
          ],
          product_categories: [
            {
              id: 1,
              categories: {
                id: 1,
                name: 'Test Category',
              },
            },
          ],
        },
        product_images: [
          {
            id: 1,
            image_url: 'https://example.com/variant-image.jpg',
            is_main: false,
          },
        ],
      };

      mockPrismaService.product_variants.findFirst.mockResolvedValue(
        expectedVariant,
      );

      const result = await service.findUniqueVariantBySlug(1, 'test-product');

      expect(result).toEqual(expectedVariant);
      expect(mockPrismaService.product_variants.findFirst).toHaveBeenCalledWith(
        {
          where: {
            products: {
              store_id: 1,
              slug: 'test-product',
              state: 'active',
            },
          },
          include: {
            products: {
              include: {
                stores: true,
                brands: true,
                product_images: true,
                product_categories: {
                  include: {
                    categories: true,
                  },
                },
              },
            },
            product_images: true,
          },
        },
      );
    });

    it('should throw NotFoundException if variant not found', async () => {
      mockPrismaService.product_variants.findFirst.mockResolvedValue(null);

      await expect(
        service.findUniqueVariantBySlug(1, 'nonexistent-slug'),
      ).rejects.toThrow(NotFoundException);

      await expect(
        service.findUniqueVariantBySlug(1, 'nonexistent-slug'),
      ).rejects.toThrow('Variante de producto no encontrada');
    });

    it('should only find variants from active products', async () => {
      const expectedVariant = {
        id: 1,
        sku: 'VAR-001',
        products: {
          id: 1,
          name: 'Test Product',
          slug: 'test-product',
          state: 'active',
        },
      };

      mockPrismaService.product_variants.findFirst.mockResolvedValue(
        expectedVariant,
      );

      await service.findUniqueVariantBySlug(1, 'test-product');

      expect(mockPrismaService.product_variants.findFirst).toHaveBeenCalledWith(
        {
          where: {
            products: {
              store_id: 1,
              slug: 'test-product',
              state: 'active', // Should only include active products
            },
          },
          include: expect.any(Object),
        },
      );
    });

    it('should handle variants with complex attributes', async () => {
      const variantWithComplexAttributes = {
        id: 1,
        sku: 'COMPLEX-VAR',
        price_override: 199.99,
        stock_quantity: 25,
        attributes: {
          color: 'blue',
          size: 'XL',
          material: 'cotton',
          weight: 250,
          dimensions: { length: 30, width: 20, height: 5 },
        },
        products: {
          id: 1,
          name: 'Complex Product',
          slug: 'complex-product',
          state: 'active',
          stores: { id: 1, name: 'Test Store' },
          brands: { id: 1, name: 'Test Brand' },
          product_images: [],
          product_categories: [],
        },
        product_images: [],
      };

      mockPrismaService.product_variants.findFirst.mockResolvedValue(
        variantWithComplexAttributes,
      );

      const result = await service.findUniqueVariantBySlug(
        1,
        'complex-product',
      );

      expect(result.attributes).toEqual(
        variantWithComplexAttributes.attributes,
      );
      expect(result.attributes.dimensions).toEqual({
        length: 30,
        width: 20,
        height: 5,
      });
    });

    it('should include all related product data', async () => {
      const variantWithFullRelations = {
        id: 1,
        sku: 'FULL-VAR',
        products: {
          id: 1,
          name: 'Full Product',
          slug: 'full-product',
          state: 'active',
          stores: {
            id: 1,
            name: 'Main Store',
            domain: 'main.example.com',
          },
          brands: {
            id: 1,
            name: 'Premium Brand',
            description: 'High quality brand',
          },
          product_images: [
            {
              id: 1,
              image_url: 'https://example.com/main-image.jpg',
              is_main: true,
              alt_text: 'Main product image',
            },
            {
              id: 2,
              image_url: 'https://example.com/gallery-image.jpg',
              is_main: false,
              alt_text: 'Gallery image',
            },
          ],
          product_categories: [
            {
              id: 1,
              categories: {
                id: 1,
                name: 'Electronics',
                description: 'Electronic devices',
              },
            },
            {
              id: 2,
              categories: {
                id: 2,
                name: 'Smartphones',
                description: 'Mobile phones',
              },
            },
          ],
        },
        product_images: [
          {
            id: 3,
            image_url: 'https://example.com/variant-specific.jpg',
            is_main: false,
            alt_text: 'Variant specific image',
          },
        ],
      };

      mockPrismaService.product_variants.findFirst.mockResolvedValue(
        variantWithFullRelations,
      );

      const result = await service.findUniqueVariantBySlug(1, 'full-product');

      expect(result.products.stores).toBeDefined();
      expect(result.products.brands).toBeDefined();
      expect(result.products.product_images).toHaveLength(2);
      expect(result.products.product_categories).toHaveLength(2);
      expect(result.product_images).toHaveLength(1);
    });

    describe('Error Handling', () => {
      it('should handle database errors gracefully', async () => {
        const databaseError = new Error('Database connection failed');
        mockPrismaService.product_variants.findFirst.mockRejectedValue(
          databaseError,
        );

        await expect(
          service.findUniqueVariantBySlug(1, 'test-product'),
        ).rejects.toThrow(databaseError);
      });

      it('should handle invalid store IDs', async () => {
        mockPrismaService.product_variants.findFirst.mockResolvedValue(null);

        await expect(
          service.findUniqueVariantBySlug(-1, 'test-product'),
        ).rejects.toThrow(NotFoundException);
      });

      it('should handle empty slug strings', async () => {
        mockPrismaService.product_variants.findFirst.mockResolvedValue(null);

        await expect(service.findUniqueVariantBySlug(1, '')).rejects.toThrow(
          NotFoundException,
        );
      });
    });

    describe('Integration Scenarios', () => {
      it('should work with multi-tenant architecture', async () => {
        // Scenario: Multiple stores with products having same slug
        const variantFromStore1 = {
          id: 1,
          sku: 'STORE1-VAR',
          products: {
            id: 1,
            name: 'Product A',
            slug: 'product-a',
            state: 'active',
            stores: { id: 1, name: 'Store 1' },
            brands: { id: 1, name: 'Brand A' },
            product_images: [],
            product_categories: [],
          },
          product_images: [],
        };

        const variantFromStore2 = {
          id: 2,
          sku: 'STORE2-VAR',
          products: {
            id: 2,
            name: 'Product A', // Same name, different product
            slug: 'product-a', // Same slug
            state: 'active',
            stores: { id: 2, name: 'Store 2' },
            brands: { id: 2, name: 'Brand B' },
            product_images: [],
            product_categories: [],
          },
          product_images: [],
        };

        // Should return variant from store 1 when querying store 1
        mockPrismaService.product_variants.findFirst.mockResolvedValueOnce(
          variantFromStore1,
        );
        const result1 = await service.findUniqueVariantBySlug(1, 'product-a');
        expect(result1.products.stores.id).toBe(1);

        // Should return variant from store 2 when querying store 2
        mockPrismaService.product_variants.findFirst.mockResolvedValueOnce(
          variantFromStore2,
        );
        const result2 = await service.findUniqueVariantBySlug(2, 'product-a');
        expect(result2.products.stores.id).toBe(2);

        // Both queries should include the store_id filter
        expect(
          mockPrismaService.product_variants.findFirst,
        ).toHaveBeenNthCalledWith(1, {
          where: {
            products: {
              store_id: 1,
              slug: 'product-a',
              state: 'active',
            },
          },
          include: expect.any(Object),
        });

        expect(
          mockPrismaService.product_variants.findFirst,
        ).toHaveBeenNthCalledWith(2, {
          where: {
            products: {
              store_id: 2,
              slug: 'product-a',
              state: 'active',
            },
          },
          include: expect.any(Object),
        });
      });
    });
  });

  describe('removeVariant — la foto sale solo si el borrado se confirma', () => {
    const key = 'organizations/acme-1/stores/tienda-1/products/roja.webp';
    const setUp = (uses = 0) => {
      const tx = {
        product_variants: { update: jest.fn(), delete: jest.fn().mockResolvedValue({ id: 7 }) },
        product_images: { delete: jest.fn().mockResolvedValue({}), count: jest.fn().mockResolvedValue(uses) },
        $queryRaw: jest.fn().mockResolvedValue([]),
        $executeRaw: jest.fn().mockResolvedValue(0),
      };
      const unscoped = {
        $transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
        product_images: { count: jest.fn().mockResolvedValue(uses) },
      };
      const target = service as any;
      target.prisma = {
        product_variants: {
          findUnique: jest.fn().mockResolvedValue({ id: 7, image_id: 3, product_images: { image_url: key } }),
        },
        stock_reservations: { count: jest.fn().mockResolvedValue(0) },
        stock_levels: { aggregate: jest.fn().mockResolvedValue({ _sum: { quantity_on_hand: 0 } }) },
        withoutScope: () => unscoped,
      };
      jest.spyOn(target, 'cleanupVariantForeignKeys').mockResolvedValue(undefined);
      return tx;
    };
    const deleted = () => mockS3Service.deleteFile.mock.calls.map(([file]) => file);

    it('borrado rechazado: la variante y su foto siguen', async () => {
      const tx = setUp();
      tx.product_variants.delete.mockRejectedValue(new Error('tiene ventas'));
      await expect(service.removeVariant(7)).rejects.toThrow('tiene ventas');
      expect(deleted()).toEqual([]);
    });

    it('borrado confirmado: salen la foto y su miniatura, salvo que otra la use', async () => {
      setUp();
      await expect(service.removeVariant(7)).resolves.toEqual({ id: 7 });
      expect(deleted()).toEqual([key, key.replace('roja', 'thumb_roja')]);

      mockS3Service.deleteFile.mockClear();
      setUp(1);
      await service.removeVariant(7);
      expect(deleted()).toEqual([]);
    });
  });
});
