import { Test, TestingModule } from '@nestjs/testing';
import { ProductVariantService } from './services/product-variant.service';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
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
import { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { AiScanJobService } from '@common/ai-scan-jobs';
import { ComboComponentsService } from '../recipes/combo-components.service';

describe('ProductsController', () => {
  let controller: ProductsController;
  let service: ProductsService;
  let responseService: ResponseService;

  const mockProductsService = {
    create: jest.fn(),
    findAll: jest.fn(),
    findOne: jest.fn(),
    getProductsByStore: jest.fn(),
    findBySlug: jest.fn(),
    update: jest.fn(),
    deactivate: jest.fn(),
    remove: jest.fn(),
    createVariant: jest.fn(),
    updateVariant: jest.fn(),
    removeVariant: jest.fn(),
    addImage: jest.fn(),
    removeImage: jest.fn(),
    getProductStats: jest.fn(),
  };

  // Las escrituras de variante salieron de ProductsService: el controller las
  // enruta a ProductVariantService. El doble tiene que ser nombrado para poder
  // aserverar sobre él — un stub anónimo inline deja los tests sin sujeto.
  const mockProductVariantService = {
    createVariant: jest.fn(),
    updateVariant: jest.fn(),
    removeVariant: jest.fn(),
  };

  const mockComboComponents = {
    getComponents: jest.fn(),
    syncComponents: jest.fn(),
    assertComponentsValid: jest.fn().mockResolvedValue(undefined),
  };

  const mockResponseService = {
    created: jest.fn(),
    success: jest.fn(),
    paginated: jest.fn(),
    updated: jest.fn(),
    deleted: jest.fn(),
    error: jest.fn(),
  };

  const mockRequest = {
    user: {
      id: 1,
      email: 'test@example.com',
      organization_id: 1,
      store_id: 1,
    },
  } as AuthenticatedRequest;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ProductsController],
      providers: [
        {
          provide: ProductsService,
          useValue: mockProductsService,
        },
        { provide: AiScanJobService, useValue: { enqueue: jest.fn() } },
        // Variant writes were split out of ProductsService: the controller now
        // routes them to ProductVariantService, so the double must exist even in
        // cases that only touch simple products.
        {
          provide: ProductVariantService,
          useValue: mockProductVariantService,
        },
        {
          provide: ResponseService,
          useValue: mockResponseService,
        },
        { provide: ComboComponentsService, useValue: mockComboComponents },
      ],
    })
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<ProductsController>(ProductsController);
    service = module.get<ProductsService>(ProductsService);
    responseService = module.get<ResponseService>(ResponseService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('CREATE PRODUCT', () => {
    const createProductDto: CreateProductDto = {
      name: 'Test Product',
      base_price: 99.99,
      sku: 'TEST-001',
      description: 'Test product description',
    };

    it('should create a product successfully', async () => {
      const expectedProduct = {
        id: 1,
        ...createProductDto,
        state: ProductState.ACTIVE,
        created_at: new Date(),
      };

      mockProductsService.create.mockResolvedValue(expectedProduct);
      mockResponseService.created.mockReturnValue({
        success: true,
        data: expectedProduct,
        message: 'Producto creado exitosamente',
      });

      const result = await controller.create(createProductDto, mockRequest);

      expect(service.create).toHaveBeenCalledWith(createProductDto);
      expect(responseService.created).toHaveBeenCalledWith(
        expectedProduct,
        'Producto creado exitosamente',
      );
      expect(result).toEqual({
        success: true,
        data: expectedProduct,
        message: 'Producto creado exitosamente',
      });
    });

    it('should handle validation errors', async () => {
      const invalidDto = {
        name: 'A', // Too short
        base_price: -10, // Negative price
      };

      mockProductsService.create.mockRejectedValue(
        new Error('Validation failed'),
      );
      mockResponseService.error.mockReturnValue({
        success: false,
        message: 'Validation failed',
      });

      const result = await controller.create(invalidDto, mockRequest);

      expect(responseService.error).toHaveBeenCalled();
      expect(result.success).toBe(false);
    });
  });

  describe('GET ALL PRODUCTS', () => {
    const query: ProductQueryDto = {
      page: 1,
      limit: 10,
      search: 'test',
    };

    it('should return paginated products', async () => {
      const mockResponse = {
        data: [
          {
            id: 1,
            name: 'Test Product 1',
            base_price: 99.99,
            state: ProductState.ACTIVE,
          },
        ],
        meta: {
          total: 1,
          page: 1,
          limit: 10,
        },
      };

      mockProductsService.findAll.mockResolvedValue(mockResponse);
      mockResponseService.paginated.mockReturnValue({
        success: true,
        data: mockResponse.data,
        meta: mockResponse.meta,
      });

      const result = await controller.findAll(query, mockRequest);

      expect(service.findAll).toHaveBeenCalledWith(query);
      expect(responseService.paginated).toHaveBeenCalledWith(
        mockResponse.data,
        1,
        1,
        10,
        'Productos obtenidos exitosamente',
      );
    });

    it('should handle search and filtering', async () => {
      const searchQuery: ProductQueryDto = {
        search: 'laptop',
        category_id: 1,
        state: ProductState.ACTIVE,
        pos_optimized: true,
      };

      mockProductsService.findAll.mockResolvedValue({
        data: [],
        meta: { total: 0, page: 1, limit: 10 },
      });

      await controller.findAll(searchQuery, mockRequest);

      expect(service.findAll).toHaveBeenCalledWith(searchQuery);
    });

    it('B.3 (ADR-08): pasa meta.search al envelope paginado cuando hay search', async () => {
      const searchMeta = {
        rank_mode: 'ranked',
        layer: 'l2',
        degraded: false,
      } as const;
      const mockResponse = {
        data: [{ id: 1, name: 'Café molido' }],
        meta: { total: 1, page: 1, limit: 10, search: searchMeta },
      };
      mockProductsService.findAll.mockResolvedValue(mockResponse);
      mockResponseService.paginated.mockReturnValue({
        success: true,
        data: mockResponse.data,
        meta: { ...mockResponse.meta, totalPages: 1 },
      });

      const result = await controller.findAll(
        { search: 'cafe', page: 1, limit: 10 },
        mockRequest,
      );

      // Sexto arg: el spread condicional del controller.
      expect(responseService.paginated).toHaveBeenCalledWith(
        mockResponse.data,
        1,
        1,
        10,
        'Productos obtenidos exitosamente',
        searchMeta,
      );
      expect((result as any).meta.search).toEqual(searchMeta);
    });

    it('B.3 (ADR-08): sin meta.search preserva la llamada de 5 args', async () => {
      const mockResponse = {
        data: [],
        meta: { total: 0, page: 1, limit: 10 },
      };
      mockProductsService.findAll.mockResolvedValue(mockResponse);

      await controller.findAll({ page: 1, limit: 10 }, mockRequest);

      expect(responseService.paginated).toHaveBeenCalledWith(
        [],
        0,
        1,
        10,
        'Productos obtenidos exitosamente',
      );
      expect(mockResponseService.paginated.mock.calls[0]).toHaveLength(5);
    });
  });

  describe('GET PRODUCT BY ID', () => {
    it('should return a product by ID', async () => {
      const expectedProduct = {
        id: 1,
        name: 'Test Product',
        base_price: 99.99,
        state: ProductState.ACTIVE,
      };

      mockProductsService.findOne.mockResolvedValue(expectedProduct);
      mockResponseService.success.mockReturnValue({
        success: true,
        data: expectedProduct,
      });

      const result = await controller.findOne(1);

      expect(service.findOne).toHaveBeenCalledWith(1);
      expect(responseService.success).toHaveBeenCalledWith(
        expectedProduct,
        'Producto obtenido exitosamente',
      );
    });

    it('should handle product not found', async () => {
      mockProductsService.findOne.mockRejectedValue(
        new Error('Product not found'),
      );
      mockResponseService.error.mockReturnValue({
        success: false,
        message: 'Product not found',
      });

      const result = await controller.findOne(999);

      expect(responseService.error).toHaveBeenCalled();
      expect(result.success).toBe(false);
    });
  });

  describe('UPDATE PRODUCT', () => {
    const updateDto: UpdateProductDto = {
      name: 'Updated Product',
      base_price: 149.99,
    };

    it('should update a product successfully', async () => {
      const updatedProduct = {
        id: 1,
        ...updateDto,
        state: ProductState.ACTIVE,
      };

      mockProductsService.update.mockResolvedValue(updatedProduct);
      mockResponseService.updated.mockReturnValue({
        success: true,
        data: updatedProduct,
      });

      const result = await controller.update(1, updateDto);

      expect(service.update).toHaveBeenCalledWith(1, updateDto);
      expect(responseService.updated).toHaveBeenCalledWith(
        updatedProduct,
        'Producto actualizado exitosamente',
      );
    });
  });

  describe('COMBO COMPONENTS (QUI-432)', () => {
    const comboItems = [
      { product_id: 201, quantity: 1 },
      { product_id: 202, quantity: 2 },
    ];
    const stored = [
      { product_id: 201, quantity: 1, name: 'Hamburguesa', sku: null },
      { product_id: 202, quantity: 2, name: 'Gaseosa', sku: null },
    ];

    it('create saves the product without combo_items, then stores its components', async () => {
      mockProductsService.create.mockResolvedValue({ id: 5, name: 'Combo', is_combo: true });
      mockComboComponents.syncComponents.mockResolvedValue(stored);

      await controller.create(
        { name: 'Combo', base_price: 20000, is_combo: true, combo_items: comboItems } as CreateProductDto,
        mockRequest,
      );

      expect(service.create).toHaveBeenCalledWith({ name: 'Combo', base_price: 20000, is_combo: true });
      expect(mockComboComponents.syncComponents).toHaveBeenCalledWith(5, comboItems);
      expect(responseService.created).toHaveBeenCalledWith(
        { id: 5, name: 'Combo', is_combo: true, combo_items: stored },
        'Producto creado exitosamente',
      );
    });

    it('an invalid component list rejects the save before the product is created', async () => {
      const dup = new VendixHttpException(ErrorCodes.RECIPE_ITEM_DUP);
      mockComboComponents.assertComponentsValid.mockRejectedValueOnce(dup);

      await expect(
        controller.create(
          {
            name: 'Combo',
            base_price: 20000,
            is_combo: true,
            combo_items: [
              { product_id: 201, quantity: 1 },
              { product_id: 201, quantity: 1 },
            ],
          } as CreateProductDto,
          mockRequest,
        ),
      ).rejects.toBe(dup);
      expect(service.create).not.toHaveBeenCalled();
      expect(mockComboComponents.syncComponents).not.toHaveBeenCalled();
    });

    it('an invalid component list rejects an edit before the product is updated', async () => {
      const dup = new VendixHttpException(ErrorCodes.RECIPE_ITEM_DUP);
      mockComboComponents.assertComponentsValid.mockRejectedValueOnce(dup);

      await expect(
        controller.update(5, { price: 1, combo_items: comboItems } as unknown as UpdateProductDto),
      ).rejects.toBe(dup);
      expect(mockComboComponents.assertComponentsValid).toHaveBeenCalledWith(comboItems, 5);
      expect(service.update).not.toHaveBeenCalled();
    });

    it('a combo edit that also adds variants is rejected before the product is updated', async () => {
      await expect(
        controller.update(5, {
          is_combo: true,
          combo_items: comboItems,
          variants: [{ sku: 'V1' }],
        } as unknown as UpdateProductDto),
      ).rejects.toMatchObject({ errorCode: 'RECIPE_VARIANT_REQUIRED' });
      expect(service.update).not.toHaveBeenCalled();
      expect(mockComboComponents.syncComponents).not.toHaveBeenCalled();
    });

    it('update stores the components of a combo', async () => {
      mockProductsService.update.mockResolvedValue({ id: 5, is_combo: true });
      mockComboComponents.syncComponents.mockResolvedValue(stored);

      await controller.update(5, { combo_items: comboItems } as UpdateProductDto);

      expect(service.update).toHaveBeenCalledWith(5, {});
      expect(mockComboComponents.syncComponents).toHaveBeenCalledWith(5, comboItems);
    });

    it('components are ignored when the saved product is not a combo', async () => {
      mockProductsService.update.mockResolvedValue({ id: 5, is_combo: false });

      await controller.update(5, { is_combo: false, combo_items: comboItems } as UpdateProductDto);

      expect(mockComboComponents.syncComponents).not.toHaveBeenCalled();
    });

    it('an update without combo_items never touches the components', async () => {
      mockProductsService.update.mockResolvedValue({ id: 5, is_combo: true });

      await controller.update(5, { name: 'Combo grande' } as UpdateProductDto);

      expect(mockComboComponents.syncComponents).not.toHaveBeenCalled();
    });

    it('the detail of a combo includes its components; other products do not', async () => {
      mockProductsService.findOne.mockResolvedValueOnce({ id: 5, is_combo: true });
      mockComboComponents.getComponents.mockResolvedValue(stored);
      await controller.findOne(5);
      expect(responseService.success).toHaveBeenCalledWith(
        { id: 5, is_combo: true, combo_items: stored },
        'Producto obtenido exitosamente',
      );

      mockProductsService.findOne.mockResolvedValueOnce({ id: 6, is_combo: false });
      await controller.findOne(6);
      expect(mockComboComponents.getComponents).toHaveBeenCalledTimes(1);
    });
  });

  describe('DEACTIVATE PRODUCT', () => {
    it('should deactivate a product successfully', async () => {
      mockProductsService.deactivate.mockResolvedValue(undefined);
      mockResponseService.success.mockReturnValue({
        success: true,
        data: null,
      });

      const result = await controller.deactivate(1);

      expect(service.deactivate).toHaveBeenCalledWith(1);
      expect(responseService.success).toHaveBeenCalledWith(
        null,
        'Producto desactivado exitosamente',
      );
    });
  });

  describe('DELETE PRODUCT', () => {
    it('should delete a product successfully (admin only)', async () => {
      mockProductsService.remove.mockResolvedValue(undefined);
      mockResponseService.deleted.mockReturnValue({
        success: true,
        message: 'Producto eliminado exitosamente',
      });

      await controller.remove(1);

      // D.4 — sin `?confirm_stock_write_off=true` la confirmación es `false`:
      // se declara, nunca se asume.
      expect(service.remove).toHaveBeenCalledWith(1, {
        confirm_stock_write_off: false,
      });
      expect(responseService.deleted).toHaveBeenCalledWith(
        'Producto eliminado exitosamente',
      );
    });

    it('D.4: propaga la confirmación del castigo cuando llega por query string', async () => {
      mockProductsService.remove.mockResolvedValue(undefined);
      mockResponseService.deleted.mockReturnValue({ success: true });

      await controller.remove(1, 'true');

      expect(service.remove).toHaveBeenCalledWith(1, {
        confirm_stock_write_off: true,
      });
    });

    it('D.4/FB-09: un rechazo se PROPAGA — nunca sale como 200 con success:false', async () => {
      // El `try/catch` que había aquí llamaba a `responseService.error()`, que
      // RETORNA el sobre en vez de lanzarlo: un archivado rechazado se leía
      // como éxito y el operador creía que había borrado el producto.
      const rejection = new VendixHttpException(
        ErrorCodes.PROD_VARIANT_HAS_STOCK_001,
        'Archivar este producto dará de baja 14 unidades…',
      );
      mockProductsService.remove.mockRejectedValue(rejection);

      await expect(controller.remove(1)).rejects.toThrow(rejection);
      expect(responseService.error).not.toHaveBeenCalled();
    });
  });

  describe('PRODUCT VARIANTS', () => {
    const createVariantDto: CreateProductVariantDto = {
      sku: 'TEST-VAR-001',
      name: 'Test Variant',
      price_override: 109.99,
      stock_quantity: 50,
      attributes: { color: 'red', size: 'L' },
    };

    it('should create a product variant', async () => {
      const expectedVariant = {
        id: 1,
        product_id: 1,
        ...createVariantDto,
      };

      mockProductVariantService.createVariant.mockResolvedValue(
        expectedVariant,
      );
      mockResponseService.created.mockReturnValue({
        success: true,
        data: expectedVariant,
      });

      const result = await controller.createVariant(1, createVariantDto);

      expect(mockProductVariantService.createVariant).toHaveBeenCalledWith(
        1,
        createVariantDto,
      );
      expect(responseService.created).toHaveBeenCalledWith(
        expectedVariant,
        'Variante de producto creada exitosamente',
      );
    });

    it('should update a product variant', async () => {
      const updateVariantDto: UpdateProductVariantDto = {
        price_override: 119.99,
        stock_quantity: 45,
      };

      const updatedVariant = {
        id: 1,
        ...updateVariantDto,
      };

      mockProductVariantService.updateVariant.mockResolvedValue(updatedVariant);
      mockResponseService.updated.mockReturnValue({
        success: true,
        data: updatedVariant,
      });

      const result = await controller.updateVariant(1, updateVariantDto);

      expect(mockProductVariantService.updateVariant).toHaveBeenCalledWith(
        1,
        updateVariantDto,
      );
    });

    it('should delete a product variant', async () => {
      mockProductVariantService.removeVariant.mockResolvedValue(undefined);
      mockResponseService.deleted.mockReturnValue({
        success: true,
        message: 'Variante de producto eliminada exitosamente',
      });

      const result = await controller.removeVariant(1);

      expect(mockProductVariantService.removeVariant).toHaveBeenCalledWith(1);
    });

    it('QUI-1492: al quitarla, pasa el aviso de los premios que quedan', async () => {
      const loyalty_notice = 'Queda 1 premio de fidelidad sin reclamar de «Grande».';
      mockProductVariantService.removeVariant.mockResolvedValue({ id: 1, loyalty_notice });
      await controller.removeVariant(1);
      expect(mockResponseService.success).toHaveBeenCalledWith(
        { loyalty_notice },
        'Variante de producto eliminada exitosamente',
      );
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

      mockProductsService.addImage.mockResolvedValue(expectedImage);
      mockResponseService.created.mockReturnValue({
        success: true,
        data: expectedImage,
      });

      const result = await controller.addImage(1, imageDto);

      expect(service.addImage).toHaveBeenCalledWith(1, imageDto);
      expect(responseService.created).toHaveBeenCalledWith(
        expectedImage,
        'Imagen de producto agregada exitosamente',
      );
    });

    it('should remove an image from product', async () => {
      mockProductsService.removeImage.mockResolvedValue(undefined);
      mockResponseService.deleted.mockReturnValue({
        success: true,
        message: 'Imagen de producto eliminada exitosamente',
      });

      const result = await controller.removeImage(1);

      expect(service.removeImage).toHaveBeenCalledWith(1);
    });
  });

  describe('PRODUCT STATS', () => {
    it('should get product statistics for store', async () => {
      const expectedStats = {
        total_products: 100,
        active_products: 85,
        inactive_products: 10,
        archived_products: 5,
        low_stock_products: 8,
      };

      mockProductsService.getProductStats.mockResolvedValue(expectedStats);
      mockResponseService.success.mockReturnValue({
        success: true,
        data: expectedStats,
      });

      const result = await controller.getProductStats(1);

      expect(service.getProductStats).toHaveBeenCalledWith(1);
      expect(responseService.success).toHaveBeenCalledWith(
        expectedStats,
        'Estadísticas de productos obtenidas exitosamente',
      );
    });
  });

  describe('ERROR HANDLING', () => {
    it('should handle service errors consistently', async () => {
      const error = new Error('Database error');
      mockProductsService.findAll.mockRejectedValue(error);
      mockResponseService.error.mockReturnValue({
        success: false,
        message: 'Database error',
      });

      const result = await controller.findAll({}, mockRequest);

      expect(responseService.error).toHaveBeenCalledWith(
        'Database error',
        'Database error',
        400,
      );
    });

    it('should handle permission errors', async () => {
      const permissionError = {
        message: 'Insufficient permissions',
        status: 403,
      };

      mockProductsService.create.mockRejectedValue(permissionError);
      mockResponseService.error.mockReturnValue({
        success: false,
        message: 'Insufficient permissions',
      });

      const result = await controller.create(
        {} as CreateProductDto,
        mockRequest,
      );

      expect(responseService.error).toHaveBeenCalledWith(
        'Insufficient permissions',
        'Insufficient permissions',
        403,
      );
    });

    it('B.3 (F-003): el rechazo tipado de findAll se PROPAGA — nunca 200 success:false', async () => {
      // Sin el rethrow, todo throw nuevo del path smart (tokenizer, rank,
      // hydrate) caía a `responseService.error()`: grilla vacía silenciosa
      // sin error_code. El AllExceptionsFilter conserva status + código.
      const rejection = new VendixHttpException(
        ErrorCodes.PROD_FIND_001,
        'Producto no encontrado',
      );
      mockProductsService.findAll.mockRejectedValue(rejection);

      await expect(
        controller.findAll({ search: 'cafe' }, mockRequest),
      ).rejects.toThrow(rejection);
      expect(responseService.error).not.toHaveBeenCalled();
    });

    it('ERR-06: page=-1 documenta 200 success:false (NO cambiar)', async () => {
      // Contrato CONGELADO en Fase A, no bug a corregir aquí: page/limit<=0
      // pasa el DTO (sin @Min), Prisma rechaza skip/take con un error
      // GENÉRICO (no tipado), y este catch lo convierte en sobre
      // success:false con HTTP 200 — la grilla muestra vacío silencioso con
      // los textos de ERR-01. Ver el companion en
      // products.service.spec.ts (el servicio propaga, no traga).
      const prismaError = new Error(
        'Invalid `prisma.products.findMany()` invocation: Argument `skip` must be greater than or equal to 0.',
      );
      mockProductsService.findAll.mockRejectedValue(prismaError);
      mockResponseService.error.mockReturnValue({
        success: false,
        message: prismaError.message,
        error: prismaError.message,
        statusCode: 400,
        timestamp: new Date().toISOString(),
      });

      const result = await controller.findAll(
        { page: -1, limit: 10 },
        mockRequest,
      );

      expect(responseService.error).toHaveBeenCalledWith(
        prismaError.message,
        prismaError.message,
        400,
      );
      expect(result.success).toBe(false);
    });
  });

  describe('ADVANCED PRODUCT FLOWS', () => {
    it('should handle complex product creation with stock locations', async () => {
      const complexProductDto: CreateProductDto = {
        name: 'Complex Product',
        base_price: 199.99,
        sku: 'COMPLEX-001',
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
        track_inventory: true,
        min_stock_level: 10,
        max_stock_level: 200,
        reorder_point: 15,
        reorder_quantity: 50,
      };

      const expectedProduct = {
        id: 1,
        ...complexProductDto,
        state: ProductState.ACTIVE,
      };

      mockProductsService.create.mockResolvedValue(expectedProduct);

      await controller.create(complexProductDto, mockRequest);

      expect(service.create).toHaveBeenCalledWith(complexProductDto);
    });

    it('should handle product filtering by multiple criteria', async () => {
      const complexQuery: ProductQueryDto = {
        page: 1,
        limit: 20,
        search: 'smartphone',
        state: ProductState.ACTIVE,
        category_id: 1,
        brand_id: 2,
        include_inactive: false,
        pos_optimized: true,
        barcode: '1234567890',
        include_stock: true,
        include_variants: true,
      };

      mockProductsService.findAll.mockResolvedValue({
        data: [],
        meta: { total: 0, page: 1, limit: 20 },
      });

      await controller.findAll(complexQuery, mockRequest);

      expect(service.findAll).toHaveBeenCalledWith(complexQuery);
    });
  });
});
