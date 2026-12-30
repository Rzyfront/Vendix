import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { ProductsBulkEditService } from './products-bulk-edit.service';
import { ProductsService } from './products.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import {
  BulkArchiveProductsDto,
  BulkEditProductsDto,
  BulkEditableChangesDto,
} from './dto';
import { AutoEntryService } from '../accounting/auto-entries/auto-entry.service';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ProductState, ProductType } from './dto/product-enums';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * Métodos de escritura vigilados en el mock de Prisma. `preview()` es
 * estrictamente read-only: `ProductsService.update()` borra objetos de S3 en
 * fire-and-forget FUERA de la transacción y puede regenerar el link/QR de compra
 * online, así que un dry-run transaccional NO sería reversible.
 */
const WRITE_METHODS = [
  'create',
  'createMany',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
] as const;

const MOCKED_MODELS = [
  'products',
  'stock_reservations',
  'product_variants',
  'recipes',
  'stores',
  // Archivado masivo: pedidos abiertos, insumo de receta activa y promoción
  // vigente. Se añaden al mismo array para que las aserciones de "ninguna
  // escritura" también los cubran.
  'order_items',
  'recipe_items',
  'promotion_products',
  // D.8 — el archivado masivo escribe una fila resumen en `audit_logs`. Va en
  // este array a propósito: así las aserciones de «el preview no escribe nada»
  // también cubren la auditoría.
  'audit_logs',
  // QUI-752 — estaciones KDS, catálogo de UoM y movimientos de inventario
  // (estos últimos vigilados: los umbrales de reposición NO los escriben).
  'kds',
  'units_of_measure',
  'product_sale_uoms',
  'inventory_movements',
] as const;

type MockModel = Record<string, jest.Mock>;
type MockPrisma = Record<string, MockModel> & { $transaction: jest.Mock };

function buildMockPrisma(): MockPrisma {
  const prisma: Record<string, unknown> = {
    $transaction: jest.fn(),
  };
  for (const model of MOCKED_MODELS) {
    const methods: MockModel = {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
    };
    for (const write of WRITE_METHODS) {
      methods[write] = jest.fn();
    }
    prisma[model] = methods;
  }
  return prisma as MockPrisma;
}

/**
 * Fila de `products` con los valores por defecto del schema, para que el diff
 * compare contra algo realista. Los precios se dejan como `number` (el mock no
 * fabrica `Decimal`); el servicio normaliza ambos casos.
 */
function makeProduct(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    store_id: 10,
    name: 'Producto de prueba',
    sku: 'SKU-1',
    state: ProductState.ACTIVE,
    product_type: ProductType.PHYSICAL,
    pricing_type: 'unit',
    is_sellable: true,
    is_ingredient: false,
    is_combo: false,
    is_batch_produced: false,
    track_inventory: true,
    requires_serial_numbers: false,
    base_price: 15000,
    cost_price: 9000,
    profit_margin: null,
    is_on_sale: false,
    sale_price: null,
    allow_pos_price_override: false,
    has_multiple_price_tiers: false,
    available_for_ecommerce: true,
    is_featured: false,
    weight: null,
    dimensions: null,
    stock_uom_id: null,
    purchase_uom_id: null,
    service_duration_minutes: null,
    service_modality: null,
    service_pricing_type: null,
    requires_booking: false,
    booking_mode: 'provider_required',
    is_recurring: false,
    service_instructions: null,
    preparation_time_minutes: null,
    is_consultation: false,
    send_preconsultation: false,
    consultation_template_id: null,
    preconsultation_template_id: null,
    online_purchase_url: null,
    max_stock_level: null,
    reorder_point: null,
    reorder_quantity: null,
    requires_batch_tracking: false,
    account_code: null,
    kds_id: null,
    buffer_minutes: 0,
    is_eligible_for_home_service: false,
    offer_loose_unit: true,
    purchase_to_stock_factor: 1,
    ...overrides,
  };
}

function makeDto(
  ids: number[],
  changes: Record<string, unknown>,
): BulkEditProductsDto {
  return { ids, changes } as BulkEditProductsDto;
}

function makeArchiveDto(
  ids: number[],
  overrides: Partial<BulkArchiveProductsDto> = {},
): BulkArchiveProductsDto {
  return { ids, ...overrides } as BulkArchiveProductsDto;
}

/** Plan de castigo mínimo para las pruebas de D.6. */
function makeWriteOffPlan(
  productId: number,
  units: number,
  value: number,
  zeroCostUnits = 0,
) {
  return {
    product_id: productId,
    requires_confirmation: units > 0,
    total_units: units,
    total_value: value,
    zero_cost_units: zeroCostUnits,
    lines: [],
    out_of_scope_units: 0,
    out_of_scope: [],
  };
}

describe('ProductsBulkEditService', () => {
  let service: ProductsBulkEditService;
  let prisma: MockPrisma;
  let eventEmitter: { emit: jest.Mock };
  let autoEntryService: { validateProductAccountCodes: jest.Mock };
  let productsService: {
    rehearseConfigUpdate: jest.Mock;
    update: jest.Mock;
    remove: jest.Mock;
    getArchiveWriteOffPlansByIds: jest.Mock;
  };

  beforeEach(async () => {
    prisma = buildMockPrisma();
    eventEmitter = { emit: jest.fn() };
    autoEntryService = {
      validateProductAccountCodes: jest.fn().mockResolvedValue(undefined),
    };
    productsService = {
      rehearseConfigUpdate: jest.fn(async (_product, payload) => ({
        payload,
        converts_stock: false,
      })),
      update: jest.fn(),
      remove: jest.fn(),
      // D.6 — el preview y el archivado masivo consultan a `ProductsService`
      // qué existencias va a destruir cada fila. Por defecto: nada que
      // castigar, para que los casos previos a D.6 sigan describiendo lo mismo.
      getArchiveWriteOffPlansByIds: jest.fn().mockResolvedValue(new Map()),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsBulkEditService,
        { provide: StorePrismaService, useValue: prisma },
        { provide: ProductsService, useValue: productsService },
        { provide: EventEmitter2, useValue: eventEmitter },
        { provide: AutoEntryService, useValue: autoEntryService },
      ],
    }).compile();

    service = module.get<ProductsBulkEditService>(ProductsBulkEditService);

    // D.8 — la fila resumen del archivado masivo exige `store_id` no nulo, y
    // lo saca del contexto de petición.
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: 6,
      store_id: 10,
      user_id: 1,
    } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('preview()', () => {
    // QUI-575 (decisión 24A): con reservas activas solo se bloquea el cambio
    // que toca el inventario del producto.
    it('con reservas activas, cambiar el estado (no el inventario) queda ok', async () => {
      prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);
      prisma.stock_reservations.findMany.mockResolvedValue([{ product_id: 1 }]);

      const result = await service.preview(
        makeDto([1], { state: ProductState.INACTIVE }),
      );

      expect(result.errors).toBe(0);
      expect(result.items[0].status).toBe('ok');
    });

    it('marca error PROD_HAS_RESERVATIONS_001 cuando el cambio toca el inventario de un producto con reservas activas', async () => {
      prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);
      prisma.stock_reservations.findMany.mockResolvedValue([{ product_id: 1 }]);

      const result = await service.preview(
        makeDto([1], { requires_serial_numbers: true }),
      );

      expect(result.total).toBe(1);
      expect(result.errors).toBe(1);
      expect(result.ok).toBe(0);
      expect(result.items[0].status).toBe('error');
      expect(result.items[0].code).toBe('PROD_HAS_RESERVATIONS_001');
      expect(result.items[0].message).toContain(
        'entrega o anula el separado, traslado o remisión',
      );
      // La consulta replica el bloqueo del servicio individual: reservas del
      // propio producto (product_variant_id null) en estado activo.
      expect(prisma.stock_reservations.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            product_variant_id: null,
            status: 'active',
          }),
        }),
      );
    });

    it('marca warning cuando se pide is_ingredient=true en una tienda retail', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, store_id: 10 }),
      ]);
      prisma.stores.findMany.mockResolvedValue([
        { id: 10, industries: ['retail'] },
      ]);

      const result = await service.preview(makeDto([1], { is_ingredient: true }));

      expect(result.warnings).toBe(1);
      expect(result.errors).toBe(0);
      expect(result.items[0].status).toBe('warning');
      expect(result.items[0].message).toContain('no admiten insumos');
      // is_ingredient se neutraliza (sin cambio), pero el sanitizer (que corre
      // antes del gate de industria, igual que ProductsService) ya forzó
      // available_for_ecommerce=false: ese es el único cambio.
      expect(result.items[0].changes).toEqual([
        { field: 'available_for_ecommerce', current: true, next: false },
      ]);
    });

    describe('naturaleza de uso', () => {
      const supply = () =>
        makeProduct({
          id: 1,
          usage_nature: 'supply',
          is_ingredient: true,
          is_sellable: false,
          base_price: 0,
          sale_price: 0,
          available_for_ecommerce: false,
        });

      it('un Insumo no se publica ni se destaca aunque el lote lo pida, y lo advierte', async () => {
        prisma.products.findMany.mockResolvedValue([supply()]);

        const result = await service.preview(
          makeDto([1], { available_for_ecommerce: true, is_featured: true }),
        );

        expect(result.items[0].changes).toEqual([]);
        expect(result.items[0].status).toBe('warning');
        expect(result.items[0].message).toContain(
          'Es un producto de Insumo: nunca se vende, así que los campos de venta del lote no se aplican.',
        );
      });

      it('Uso interno no se vuelve vendible ni ingrediente con el lote', async () => {
        prisma.products.findMany.mockResolvedValue([
          makeProduct({
            id: 1,
            usage_nature: 'internal_use',
            is_sellable: false,
            available_for_ecommerce: false,
          }),
        ]);

        const result = await service.preview(
          makeDto([1], { is_sellable: true, is_on_sale: true }),
        );

        expect(result.items[0].changes).toEqual([]);
        expect(result.items[0].message).toContain('Es un producto de Uso interno');
      });

      it('un producto de Venta sigue recibiendo los campos de venta del lote', async () => {
        prisma.products.findMany.mockResolvedValue([
          makeProduct({ id: 1, usage_nature: 'sale', is_featured: false }),
        ]);

        const result = await service.preview(makeDto([1], { is_featured: true }));

        expect(result.items[0].status).toBe('ok');
        expect(result.items[0].changes).toEqual([
          { field: 'is_featured', current: false, next: true },
        ]);
      });
    });

    it('no consulta las industrias de la tienda cuando el payload no pide is_ingredient', async () => {
      prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);

      await service.preview(makeDto([1], { is_featured: true }));

      expect(prisma.stores.findMany).not.toHaveBeenCalled();
    });

    it('marca error PROD_SVC_HAS_VARIANTS_001 al pasar a servicio un producto con variantes', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, product_type: ProductType.PHYSICAL }),
      ]);
      prisma.product_variants.findMany.mockResolvedValue([{ product_id: 1 }]);

      const result = await service.preview(
        makeDto([1], { product_type: ProductType.SERVICE }),
      );

      expect(result.errors).toBe(1);
      expect(result.items[0].status).toBe('error');
      expect(result.items[0].code).toBe('PROD_SVC_HAS_VARIANTS_001');
      expect(result.items[0].message).toContain('variantes existentes');
    });

    it('bloquea track_inventory en un producto con variantes y deja pasar al simple', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, track_inventory: true }),
        makeProduct({ id: 2, track_inventory: true, sku: 'SKU-2' }),
      ]);
      prisma.product_variants.findMany.mockResolvedValue([{ product_id: 1 }]);

      const result = await service.preview(
        makeDto([1, 2], { track_inventory: false }),
      );

      expect(result.errors).toBe(1);
      expect(result.items[0].status).toBe('error');
      expect(result.items[0].code).toBe('PROD_VALIDATE_001');
      expect(result.items[0].message).toContain('Controla inventario');
      expect(result.items[1].status).toBe('ok');
    });

    it('no ejecuta NINGUNA escritura en Prisma', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, store_id: 10 }),
        makeProduct({ id: 2, store_id: 10, sku: 'SKU-2' }),
      ]);
      prisma.stores.findMany.mockResolvedValue([
        { id: 10, industries: ['restaurant'] },
      ]);
      prisma.stock_reservations.findMany.mockResolvedValue([{ product_id: 2 }]);

      await service.preview(
        makeDto([1, 2], {
          is_ingredient: true,
          is_sellable: false,
          base_price: 500,
        }),
      );

      for (const model of MOCKED_MODELS) {
        for (const write of WRITE_METHODS) {
          expect(prisma[model][write]).not.toHaveBeenCalled();
        }
      }
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(productsService.update).not.toHaveBeenCalled();
    });

    it('reporta PROD_FIND_001 para inexistentes y PROD_ARCHIVED_001 para eliminados', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 2, state: ProductState.ARCHIVED, name: 'Archivado' }),
      ]);

      const result = await service.preview(
        makeDto([1, 2], { is_featured: true }),
      );

      expect(result.errors).toBe(2);
      expect(result.items[0]).toMatchObject({
        id: 1,
        status: 'error',
        code: 'PROD_FIND_001',
      });
      expect(result.items[1]).toMatchObject({
        id: 2,
        name: 'Archivado',
        status: 'error',
        code: 'PROD_ARCHIVED_001',
        message:
          'Este producto fue eliminado: no se puede abrir, editar ni cambiar de estado.',
      });
    });

    it('el diff solo trae los campos que realmente cambian', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, is_featured: false, base_price: 15000 }),
      ]);

      const result = await service.preview(
        makeDto([1], {
          // ya vale false ⇒ no entra al diff
          is_on_sale: false,
          // cambia ⇒ entra
          is_featured: true,
          // mismo valor numérico ⇒ no entra
          base_price: 15000,
        }),
      );

      expect(result.items[0].status).toBe('ok');
      expect(result.items[0].changes).toEqual([
        { field: 'is_featured', current: false, next: true },
      ]);
    });

    it('normaliza Decimal de Prisma para no producir diffs falsos en precios', async () => {
      // Doble de `Prisma.Decimal`: el servicio lo detecta por `toNumber()`.
      const decimal = { toNumber: () => 15000 };
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, base_price: decimal }),
      ]);

      const result = await service.preview(makeDto([1], { base_price: 15000 }));

      expect(result.items[0].status).toBe('ok');
      expect(result.items[0].changes).toEqual([]);
    });

    it('avisa cuando el insumo puro anula precios y flags de venta', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({
          id: 1,
          store_id: 10,
          base_price: 15000,
          available_for_ecommerce: true,
        }),
      ]);
      prisma.stores.findMany.mockResolvedValue([
        { id: 10, industries: ['restaurant'] },
      ]);

      const result = await service.preview(
        makeDto([1], { is_ingredient: true, is_sellable: false }),
      );

      expect(result.items[0].status).toBe('warning');
      expect(result.items[0].message).toContain('Insumo que no se vende');
      // Las neutralizaciones del sanitizer son cambios reales: deben verse.
      const diffByField = new Map(
        result.items[0].changes.map((change) => [change.field, change]),
      );
      expect(diffByField.get('base_price')).toEqual({
        field: 'base_price',
        current: 15000,
        next: 0,
      });
      expect(diffByField.get('available_for_ecommerce')).toEqual({
        field: 'available_for_ecommerce',
        current: true,
        next: false,
      });
    });

    it('insumo vendible (is_ingredient=true, sin is_sellable=false) fuerza ecommerce y destacado a false', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({
          id: 1,
          store_id: 10,
          available_for_ecommerce: true,
          is_featured: true,
        }),
      ]);
      prisma.stores.findMany.mockResolvedValue([
        { id: 10, industries: ['restaurant'] },
      ]);

      const result = await service.preview(
        makeDto([1], {
          is_ingredient: true,
          available_for_ecommerce: true,
          is_featured: true,
        }),
      );

      const diffByField = new Map(
        result.items[0].changes.map((change) => [change.field, change]),
      );
      expect(diffByField.get('available_for_ecommerce')).toEqual({
        field: 'available_for_ecommerce',
        current: true,
        next: false,
      });
      expect(diffByField.get('is_featured')).toEqual({
        field: 'is_featured',
        current: true,
        next: false,
      });
      // No es insumo puro: no se neutraliza precio.
      expect(diffByField.has('base_price')).toBe(false);
    });

    it('avisa cuando se marca como preparado un producto sin receta activa', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1 }),
        makeProduct({ id: 2, sku: 'SKU-2' }),
      ]);
      prisma.recipes.findMany.mockResolvedValue([{ product_id: 2 }]);

      const result = await service.preview(
        makeDto([1, 2], { product_type: ProductType.PREPARED }),
      );

      expect(result.items[0].status).toBe('warning');
      expect(result.items[0].message).toContain('receta activa');
      expect(result.items[1].status).toBe('ok');
    });

    // QUI-1097: «Archivado» = eliminado; archivar solo por Eliminar.
    it('rechaza el lote con state=archived (PROD_ARCHIVE_VIA_DELETE_001) sin leer productos', async () => {
      await expect(
        service.preview(makeDto([1], { state: ProductState.ARCHIVED })),
      ).rejects.toMatchObject({ errorCode: 'PROD_ARCHIVE_VIA_DELETE_001' });
      expect(prisma.products.findMany).not.toHaveBeenCalled();
    });

    it('rechaza el lote cuando el payload de servicio trae atributos físicos', async () => {
      await expect(
        service.preview(
          makeDto([1], { product_type: ProductType.SERVICE, weight: 5 }),
        ),
      ).rejects.toMatchObject({ errorCode: 'PROD_SVC_001' });

      // Falla antes de tocar la base: es un defecto del payload compartido.
      expect(prisma.products.findMany).not.toHaveBeenCalled();
    });

    it('fuerza track_inventory=false al pasar a servicio', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, track_inventory: true }),
      ]);

      const result = await service.preview(
        makeDto([1], { product_type: ProductType.SERVICE }),
      );

      expect(result.items[0].status).toBe('ok');
      expect(result.items[0].changes).toEqual(
        expect.arrayContaining([
          { field: 'track_inventory', current: true, next: false },
        ]),
      );
    });

    it('marca error cuando is_consultation=true sobre un producto que no es servicio', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, product_type: ProductType.PHYSICAL }),
      ]);

      const result = await service.preview(
        makeDto([1], { is_consultation: true }),
      );

      expect(result.items[0].status).toBe('error');
      expect(result.items[0].code).toBe('PROD_VALIDATE_001');
      expect(result.items[0].message).toBe(
        'Solo los servicios pueden ser consultas',
      );
    });

    it('resuelve las reglas de consulta con el valor efectivo (payload ?? producto)', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({
          id: 1,
          product_type: ProductType.SERVICE,
          requires_booking: true,
          consultation_template_id: 7,
        }),
      ]);

      const result = await service.preview(
        makeDto([1], { is_consultation: true }),
      );

      expect(result.items[0].status).toBe('ok');
    });

    describe('P1-4 — combinación de impuestos por fila', () => {
      const ivaAssigned = {
        product_id: 1,
        tax_category_id: 3,
        is_inclusive: false,
        tax_categories: {
          id: 3,
          name: 'IVA 19%',
          tax_type: 'iva',
          tax_rates: [{ store_id: 10 }],
        },
      };

      beforeEach(() => {
        (prisma as any).tax_categories = { findMany: jest.fn() };
        (prisma as any).product_tax_assignments = { findMany: jest.fn() };
      });

      it('ADD de INC sobre un producto con IVA ⇒ fila error PROD_TAX_COMBO_001, la otra fila ok', async () => {
        prisma.products.findMany.mockResolvedValue([
          makeProduct({ id: 1, store_id: 10 }),
          makeProduct({ id: 2, store_id: 10 }),
        ]);
        (prisma as any).tax_categories.findMany.mockResolvedValue([
          {
            id: 4,
            name: 'INC 8%',
            is_inclusive: false,
            tax_type: 'inc',
            tax_rates: [{ is_inclusive: false, store_id: 10 }],
          },
        ]);
        (prisma as any).product_tax_assignments.findMany.mockResolvedValue([
          ivaAssigned,
        ]);

        const result = await service.preview(
          makeDto([1, 2], {
            tax_category_action: { mode: 'add', ids: [4] },
          }),
        );

        const [first, second] = result.items;
        expect(first.status).toBe('error');
        expect(first.code).toBe('PROD_TAX_COMBO_001');
        expect(first.message).toContain('IVA e INC son excluyentes');
        expect(second.status).not.toBe('error');
      });

      it('H22: ADD de una ICA nueva ⇒ fila error TAX_ICA_NOT_SALES_TAX_001 (mismo código que apply)', async () => {
        prisma.products.findMany.mockResolvedValue([
          makeProduct({ id: 1, store_id: 10 }),
        ]);
        (prisma as any).tax_categories.findMany.mockResolvedValue([
          {
            id: 7,
            name: 'ICA Bogotá',
            is_inclusive: false,
            tax_type: 'ica',
            tax_rates: [{ is_inclusive: false, store_id: 10 }],
          },
        ]);
        (prisma as any).product_tax_assignments.findMany.mockResolvedValue([]);

        const result = await service.preview(
          makeDto([1], {
            tax_category_action: { mode: 'add', ids: [7] },
          }),
        );

        expect(result.items[0].status).toBe('error');
        expect(result.items[0].code).toBe('TAX_ICA_NOT_SALES_TAX_001');
      });

      it('REPLACE de IVA por INC es válido (el IVA sale del conjunto)', async () => {
        prisma.products.findMany.mockResolvedValue([
          makeProduct({ id: 1, store_id: 10 }),
        ]);
        (prisma as any).tax_categories.findMany.mockResolvedValue([
          {
            id: 4,
            name: 'INC 8%',
            is_inclusive: false,
            tax_type: 'inc',
            tax_rates: [{ is_inclusive: false, store_id: 10 }],
          },
        ]);
        (prisma as any).product_tax_assignments.findMany.mockResolvedValue([
          ivaAssigned,
        ]);

        const result = await service.preview(
          makeDto([1], {
            tax_category_action: { mode: 'replace', ids: [4] },
          }),
        );

        expect(result.items[0].status).not.toBe('error');
      });
    });
  });

  describe('apply()', () => {
    // QUI-1097: ni un solo producto se archiva por la edición masiva.
    it('rechaza el lote con state=archived sin llamar a update()', async () => {
      await expect(
        service.apply(makeDto([1, 2], { state: ProductState.ARCHIVED })),
      ).rejects.toMatchObject({ errorCode: 'PROD_ARCHIVE_VIA_DELETE_001' });
      expect(productsService.update).not.toHaveBeenCalled();
    });

    it('un fallo intermedio no aborta el lote', async () => {
      prisma.products.findMany.mockResolvedValue([
        { id: 1, name: 'Uno' },
        { id: 2, name: 'Dos' },
        { id: 3, name: 'Tres' },
      ]);
      productsService.update
        .mockResolvedValueOnce({ id: 1, name: 'Uno', sku: 'SKU-1' })
        .mockRejectedValueOnce(
          new VendixHttpException(
            ErrorCodes.PROD_HAS_RESERVATIONS_001,
            'Cannot modify product with active stock reservations. Release reservations first.',
          ),
        )
        .mockResolvedValueOnce({ id: 3, name: 'Tres', sku: 'SKU-3' });

      const result = await service.apply(
        makeDto([1, 2, 3], { is_featured: true }),
      );

      expect(result.total).toBe(3);
      expect(result.successful).toBe(2);
      expect(result.failed).toBe(1);
      expect(result.results).toHaveLength(3);
      expect(result.results.map((row) => row.id)).toEqual([1, 2, 3]);
      expect(result.results[0]).toMatchObject({
        id: 1,
        name: 'Uno',
        status: 'ok',
      });
      expect(result.results[1]).toMatchObject({
        id: 2,
        name: 'Dos',
        status: 'error',
        code: 'PROD_HAS_RESERVATIONS_001',
      });
      expect(result.results[1].message).toContain('active stock reservations');
      expect(result.results[2]).toMatchObject({ id: 3, status: 'ok' });
      expect(productsService.update).toHaveBeenCalledTimes(3);
    });

    it('bloquea track_inventory en un producto con variantes: update() no lo recibe', async () => {
      prisma.products.findMany.mockResolvedValue([
        { id: 1, name: 'ConVariantes', track_inventory: true },
        { id: 2, name: 'Simple', track_inventory: true },
      ]);
      prisma.product_variants.findMany.mockResolvedValue([{ product_id: 1 }]);
      productsService.update.mockResolvedValue({ id: 2, name: 'Simple' });

      const result = await service.apply(
        makeDto([1, 2], { track_inventory: false }),
      );

      expect(result.successful).toBe(1);
      expect(result.failed).toBe(1);
      expect(result.results[0]).toMatchObject({
        id: 1,
        status: 'error',
        code: 'PROD_VALIDATE_001',
      });
      expect(result.results[0].message).toContain('Controla inventario');
      expect(result.results[1]).toMatchObject({ id: 2, status: 'ok' });
      expect(productsService.update).toHaveBeenCalledTimes(1);
      expect(productsService.update).toHaveBeenCalledWith(
        2,
        { track_inventory: false },
        { lean: true, skip_embedding_event: true },
      );
    });

    it('delega en update() con lean:true y el payload de cambios tal cual', async () => {
      prisma.products.findMany.mockResolvedValue([{ id: 1, name: 'Uno' }]);
      productsService.update.mockResolvedValue({
        id: 1,
        name: 'Uno',
        sku: 'SKU-1',
      });

      const dto = makeDto([1], { state: ProductState.INACTIVE });
      await service.apply(dto);

      expect(productsService.update).toHaveBeenCalledWith(1, dto.changes, {
        lean: true,
        skip_embedding_event: true,
      });
    });

    it('emite UN products.bulk_updated con solo los ids ok', async () => {
      prisma.products.findMany.mockResolvedValue([
        { id: 1, name: 'Uno' },
        { id: 2, name: 'Dos' },
        { id: 3, name: 'Tres' },
      ]);
      productsService.update
        .mockResolvedValueOnce({ id: 1, name: 'Uno' })
        .mockRejectedValueOnce(new Error('falla'))
        .mockResolvedValueOnce({ id: 3, name: 'Tres' });

      await service.apply(makeDto([1, 2, 3], { is_featured: true }));

      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit).toHaveBeenCalledWith('products.bulk_updated', {
        store_id: 10,
        organization_id: 6,
        product_ids: [1, 3],
      });
    });

    it('no emite si todas las filas fallan (0 cambiados)', async () => {
      prisma.products.findMany.mockResolvedValue([{ id: 1, name: 'Uno' }]);
      productsService.update.mockRejectedValue(new Error('falla'));

      await service.apply(makeDto([1], { is_featured: true }));

      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('no escribe Prisma directamente: toda la escritura es de update()', async () => {
      prisma.products.findMany.mockResolvedValue([{ id: 1, name: 'Uno' }]);
      productsService.update.mockResolvedValue({ id: 1, name: 'Uno' });

      await service.apply(makeDto([1], { is_featured: true }));

      for (const model of MOCKED_MODELS) {
        for (const write of WRITE_METHODS) {
          expect(prisma[model][write]).not.toHaveBeenCalled();
        }
      }
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('registra un fallo sin error_code con el mensaje crudo', async () => {
      prisma.products.findMany.mockResolvedValue([{ id: 1, name: 'Uno' }]);
      productsService.update.mockRejectedValue(new Error('boom'));

      const result = await service.apply(makeDto([1], { is_featured: true }));

      expect(result.failed).toBe(1);
      expect(result.results[0]).toMatchObject({
        id: 1,
        name: 'Uno',
        status: 'error',
        message: 'boom',
      });
      expect(result.results[0].code).toBeUndefined();
    });

    it('deduplica ids repetidos para no aplicar dos veces el mismo producto', async () => {
      prisma.products.findMany.mockResolvedValue([{ id: 1, name: 'Uno' }]);
      productsService.update.mockResolvedValue({ id: 1, name: 'Uno' });

      const result = await service.apply(
        makeDto([1, 1, 1], { is_featured: true }),
      );

      expect(productsService.update).toHaveBeenCalledTimes(1);
      expect(result.total).toBe(1);
    });
  });

  // QUI-911 — agregar/quitar/reemplazar impuestos en lote NO toca la oferta:
  // el preview no la anuncia como cambio y el apply no la envía a `update()`.
  describe('QUI-911 — impuestos en lote conservan la oferta activa', () => {
    const onSale = () =>
      makeProduct({
        id: 1,
        store_id: 10,
        base_price: 20000,
        is_on_sale: true,
        sale_price: 15000,
      });

    beforeEach(() => {
      (prisma as any).tax_categories = {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 3,
            name: 'IVA 19%',
            is_inclusive: false,
            tax_type: 'iva',
            tax_rates: [{ is_inclusive: false, store_id: 10 }],
          },
        ]),
      };
      (prisma as any).product_tax_assignments = {
        findMany: jest.fn().mockResolvedValue([]),
      };
    });

    const actions: Array<[string, Record<string, unknown>]> = [
      ['ADD sin tax_inclusive', { mode: 'add', ids: [3] }],
      [
        'ADD con tax_inclusive',
        { mode: 'add', ids: [3], tax_inclusive_map: { '3': true } },
      ],
      [
        'REPLACE con tax_inclusive',
        { mode: 'replace', ids: [3], tax_inclusive_map: { '3': true } },
      ],
    ];

    it.each(actions)(
      '%s: el preview no anuncia cambios de oferta ni de precio',
      async (_label, action) => {
        prisma.products.findMany.mockResolvedValue([onSale()]);

        const result = await service.preview(
          makeDto([1], { tax_category_action: action }),
        );

        expect(result.items[0].status).not.toBe('error');
        const fields = (result.items[0].changes ?? []).map((c) => c.field);
        expect(fields).not.toEqual(
          expect.arrayContaining(['is_on_sale']),
        );
        expect(fields).not.toEqual(expect.arrayContaining(['sale_price']));
        expect(fields).not.toEqual(expect.arrayContaining(['base_price']));
      },
    );

    it.each(actions)(
      '%s: el apply solo envía los impuestos a update()',
      async (_label, action) => {
        prisma.products.findMany.mockResolvedValue([onSale()]);
        productsService.update.mockResolvedValue({ id: 1, name: 'X' });

        const result = await service.apply(
          makeDto([1], { tax_category_action: action }),
        );

        expect(result.successful).toBe(1);
        expect(productsService.update).toHaveBeenCalledTimes(1);
        const payload = productsService.update.mock.calls[0][1];
        // Semántica PATCH: solo viaja lo que el operador activó.
        for (const key of Object.keys(payload)) {
          expect(['tax_category_ids', 'tax_inclusive_map']).toContain(key);
        }
        expect(payload.tax_category_ids).toEqual([3]);
        expect(payload).not.toHaveProperty('is_on_sale');
        expect(payload).not.toHaveProperty('sale_price');
        expect(payload).not.toHaveProperty('base_price');
      },
    );

    it('REMOVE del IVA tampoco envía campos de oferta', async () => {
      prisma.products.findMany.mockResolvedValue([onSale()]);
      (prisma as any).product_tax_assignments.findMany.mockResolvedValue([
        { product_id: 1, tax_category_id: 3, is_inclusive: false },
      ]);
      productsService.update.mockResolvedValue({ id: 1, name: 'X' });

      await service.apply(
        makeDto([1], { tax_category_action: { mode: 'remove', ids: [3] } }),
      );

      const payload = productsService.update.mock.calls[0][1];
      expect(payload).toEqual({ tax_category_ids: [] });
    });
  });

  describe('previewArchive()', () => {
    it('marca error PROD_HAS_RESERVATIONS_001 cuando el producto tiene reservas de stock activas', async () => {
      prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);
      prisma.stock_reservations.findMany.mockResolvedValue([{ product_id: 1 }]);

      const result = await service.previewArchive(makeArchiveDto([1]));

      expect(result.total).toBe(1);
      expect(result.errors).toBe(1);
      expect(result.ok).toBe(0);
      expect(result.items[0].status).toBe('error');
      // Mismo código que el bloqueo del servicio individual en `update()`.
      expect(result.items[0].code).toBe('PROD_HAS_RESERVATIONS_001');
      expect(result.items[0].message).toContain('reservas de stock activas');
      // Desviación deliberada frente a `update()`: NO se filtra
      // `product_variant_id: null`. Archivar retira también las variantes, así
      // que una reserva de variante también debe bloquear.
      const where = prisma.stock_reservations.findMany.mock.calls[0][0].where;
      expect(where).toEqual({
        product_id: { in: [1] },
        status: 'active',
      });
      expect(where).not.toHaveProperty('product_variant_id');
    });

    it('marca error cuando el producto está en un pedido abierto', async () => {
      prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);
      prisma.order_items.findMany.mockResolvedValue([{ product_id: 1 }]);

      const result = await service.previewArchive(makeArchiveDto([1]));

      expect(result.errors).toBe(1);
      expect(result.items[0].status).toBe('error');
      expect(result.items[0].code).toBe('PROD_VALIDATE_001');
      expect(result.items[0].message).toContain('pedidos abiertos');
      // "Abierto" = todo lo que no sea terminal. Réplica de
      // `orders.service.ts:378` y de `order-flow.service.ts:2314`.
      expect(prisma.order_items.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            product_id: { in: [1] },
            orders: {
              state: { notIn: ['finished', 'cancelled', 'refunded'] },
            },
          }),
        }),
      );
    });

    it('marca warning cuando el producto es insumo de una receta activa', async () => {
      prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);
      prisma.recipe_items.findMany.mockResolvedValue([
        { component_product_id: 1 },
      ]);

      const result = await service.previewArchive(makeArchiveDto([1]));

      expect(result.warnings).toBe(1);
      expect(result.errors).toBe(0);
      expect(result.items[0].status).toBe('warning');
      expect(result.items[0].message).toContain('insumo de una receta activa');
      // Los warnings no llevan código: no son errores.
      expect(result.items[0].code).toBeUndefined();
      // La pregunta es la INVERSA a la del preview de edición: se mira
      // `component_product_id`, no `recipes.product_id`.
      expect(prisma.recipe_items.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            component_product_id: { in: [1] },
            recipe: { is_active: true },
          }),
        }),
      );
    });

    it('marca warning cuando el producto está en una promoción vigente', async () => {
      prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);
      prisma.promotion_products.findMany.mockResolvedValue([{ product_id: 1 }]);

      const result = await service.previewArchive(makeArchiveDto([1]));

      expect(result.warnings).toBe(1);
      expect(result.items[0].status).toBe('warning');
      expect(result.items[0].message).toContain('promoción vigente');
      // Misma ventana de vigencia que el motor de promociones al cotizar un
      // carrito (`promotion-engine.service.ts:373-375`): `end_date` nulo =
      // sin caducidad, y el límite es inclusivo.
      const where = prisma.promotion_products.findMany.mock.calls[0][0].where;
      expect(where.promotions.state).toEqual({ in: ['active', 'scheduled'] });
      expect(where.promotions.start_date.lte).toBeInstanceOf(Date);
      expect(where.promotions.OR).toEqual([
        { end_date: null },
        { end_date: { gte: where.promotions.start_date.lte } },
      ]);
    });

    it('marca ok un producto sin reservas, pedidos, recetas ni promociones', async () => {
      prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);

      const result = await service.previewArchive(makeArchiveDto([1]));

      expect(result.total).toBe(1);
      expect(result.ok).toBe(1);
      expect(result.warnings).toBe(0);
      expect(result.errors).toBe(0);
      expect(result.items[0]).toEqual({
        id: 1,
        name: 'Producto de prueba',
        sku: 'SKU-1',
        status: 'ok',
        // D.6 / FB-10 — el desglose del castigo viaja SIEMPRE, también en las
        // filas sin existencias, para que la interfaz no ramifique por forma.
        on_hand_units: 0,
        value_to_write_off: 0,
        zero_cost_units: 0,
        out_of_scope_units: 0,
      });
      expect(result.requires_confirmation).toBe(false);
      expect(result.total_units_to_write_off).toBe(0);
    });

    it('acumula los dos avisos cuando el producto es insumo y está en promoción', async () => {
      prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);
      prisma.recipe_items.findMany.mockResolvedValue([
        { component_product_id: 1 },
      ]);
      prisma.promotion_products.findMany.mockResolvedValue([{ product_id: 1 }]);

      const result = await service.previewArchive(makeArchiveDto([1]));

      expect(result.items[0].status).toBe('warning');
      expect(result.items[0].message).toContain('insumo de una receta activa');
      expect(result.items[0].message).toContain('promoción vigente');
    });

    it('el bloqueo gana al aviso cuando coinciden en el mismo producto', async () => {
      prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);
      prisma.stock_reservations.findMany.mockResolvedValue([{ product_id: 1 }]);
      prisma.promotion_products.findMany.mockResolvedValue([{ product_id: 1 }]);

      const result = await service.previewArchive(makeArchiveDto([1]));

      expect(result.items[0].status).toBe('error');
      expect(result.items[0].code).toBe('PROD_HAS_RESERVATIONS_001');
    });

    it('reporta error PROD_FIND_001 para ids inexistentes o ya archivados', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 2, state: ProductState.ARCHIVED, name: 'Archivado' }),
      ]);

      const result = await service.previewArchive(makeArchiveDto([1, 2]));

      expect(result.errors).toBe(2);
      expect(result.items[0]).toMatchObject({
        id: 1,
        status: 'error',
        code: 'PROD_FIND_001',
      });
      expect(result.items[1]).toMatchObject({
        id: 2,
        name: 'Archivado',
        status: 'error',
        code: 'PROD_FIND_001',
        message: 'El producto ya está archivado',
      });
    });

    it('no consulta las restricciones cuando ningún id es archivable', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, state: ProductState.ARCHIVED }),
      ]);

      await service.previewArchive(makeArchiveDto([1]));

      expect(prisma.stock_reservations.findMany).not.toHaveBeenCalled();
      expect(prisma.order_items.findMany).not.toHaveBeenCalled();
      expect(prisma.recipe_items.findMany).not.toHaveBeenCalled();
      expect(prisma.promotion_products.findMany).not.toHaveBeenCalled();
    });

    it('no ejecuta NINGUNA escritura en Prisma', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1 }),
        makeProduct({ id: 2, sku: 'SKU-2' }),
      ]);
      prisma.stock_reservations.findMany.mockResolvedValue([{ product_id: 2 }]);
      prisma.recipe_items.findMany.mockResolvedValue([
        { component_product_id: 1 },
      ]);
      prisma.promotion_products.findMany.mockResolvedValue([{ product_id: 1 }]);

      await service.previewArchive(makeArchiveDto([1, 2]));

      for (const model of MOCKED_MODELS) {
        for (const write of WRITE_METHODS) {
          expect(prisma[model][write]).not.toHaveBeenCalled();
        }
      }
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(productsService.remove).not.toHaveBeenCalled();
      expect(productsService.update).not.toHaveBeenCalled();
    });
  });

  describe('archive()', () => {
    it('un fallo intermedio no aborta el lote', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, name: 'Uno' }),
        makeProduct({ id: 2, name: 'Dos' }),
        makeProduct({ id: 3, name: 'Tres' }),
      ]);
      productsService.remove
        .mockResolvedValueOnce({ id: 1, name: 'Uno' })
        .mockRejectedValueOnce(
          new VendixHttpException(ErrorCodes.PROD_FIND_001),
        )
        .mockResolvedValueOnce({ id: 3, name: 'Tres' });

      const result = await service.archive(makeArchiveDto([1, 2, 3]));

      expect(result.total).toBe(3);
      expect(result.successful).toBe(2);
      expect(result.failed).toBe(1);
      expect(result.results).toHaveLength(3);
      expect(result.results.map((row) => row.id)).toEqual([1, 2, 3]);
      expect(result.results[0]).toMatchObject({
        id: 1,
        name: 'Uno',
        status: 'ok',
      });
      expect(result.results[1]).toMatchObject({
        id: 2,
        name: 'Dos',
        status: 'error',
        code: 'PROD_FIND_001',
      });
      expect(result.results[2]).toMatchObject({ id: 3, status: 'ok' });
      expect(productsService.remove).toHaveBeenCalledTimes(3);
    });

    it('delega en remove() y no escribe Prisma directamente', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, name: 'Uno' }),
      ]);
      productsService.remove.mockResolvedValue({ id: 1, name: 'Uno' });

      await service.archive(makeArchiveDto([1]));

      // El soft-delete es la primitiva de `remove()`; el bulk no reescribe
      // `state:'archived'` por su cuenta. D.6 añade el segundo argumento: la
      // confirmación del castigo y el identificador del lote.
      expect(productsService.remove).toHaveBeenCalledWith(1, {
        confirm_stock_write_off: false,
        batch_id: expect.stringMatching(/^bulk-archive-/),
      });
      expect(productsService.remove).toHaveBeenCalledTimes(1);
      for (const model of MOCKED_MODELS) {
        for (const write of WRITE_METHODS) {
          // `audit_logs.create` es la ÚNICA escritura propia del lote (D.8):
          // la fila resumen que ata los N archivados a una confirmación.
          if (model === 'audit_logs' && write === 'create') continue;
          expect(prisma[model][write]).not.toHaveBeenCalled();
        }
      }
      expect(prisma.audit_logs.create).toHaveBeenCalledTimes(1);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(productsService.update).not.toHaveBeenCalled();
    });

    it('re-verifica los bloqueos y no archiva un producto con reservas activas', async () => {
      // El preview pudo calcularse minutos antes: `remove()` no valida nada, así
      // que la re-verificación es la única barrera en el momento de escribir.
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, name: 'Uno' }),
        makeProduct({ id: 2, name: 'Dos' }),
      ]);
      prisma.stock_reservations.findMany.mockResolvedValue([{ product_id: 2 }]);
      productsService.remove.mockResolvedValue({ id: 1, name: 'Uno' });

      const result = await service.archive(makeArchiveDto([1, 2]));

      expect(result.successful).toBe(1);
      expect(result.failed).toBe(1);
      expect(result.results[1]).toMatchObject({
        id: 2,
        name: 'Dos',
        status: 'error',
        code: 'PROD_HAS_RESERVATIONS_001',
      });
      expect(productsService.remove).toHaveBeenCalledTimes(1);
      expect(productsService.remove).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ confirm_stock_write_off: false }),
      );
    });

    it('no bloquea por avisos: insumo de receta y promoción vigente sí se archivan', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, name: 'Uno' }),
      ]);
      prisma.recipe_items.findMany.mockResolvedValue([
        { component_product_id: 1 },
      ]);
      prisma.promotion_products.findMany.mockResolvedValue([{ product_id: 1 }]);
      productsService.remove.mockResolvedValue({ id: 1, name: 'Uno' });

      const result = await service.archive(makeArchiveDto([1]));

      expect(result.successful).toBe(1);
      expect(result.failed).toBe(0);
      expect(productsService.remove).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ confirm_stock_write_off: false }),
      );
    });

    it('registra un fallo sin error_code con el mensaje crudo', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, name: 'Uno' }),
      ]);
      productsService.remove.mockRejectedValue(new Error('boom'));

      const result = await service.archive(makeArchiveDto([1]));

      expect(result.failed).toBe(1);
      expect(result.results[0]).toMatchObject({
        id: 1,
        name: 'Uno',
        status: 'error',
        message: 'boom',
      });
      expect(result.results[0].code).toBeUndefined();
    });

    // -------------------------------------------------------------------------
    // CP-PURCHASE-TRANSPARENCY D.6 — la compuerta de D.4 no se burla mandando
    // un lote.
    // -------------------------------------------------------------------------

    it('D.6: sin confirmación el lote NO castiga — propaga false a remove()', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, name: 'Uno' }),
      ]);
      productsService.getArchiveWriteOffPlansByIds.mockResolvedValue(
        new Map([[1, makeWriteOffPlan(1, 14, 22_680_000)]]),
      );
      productsService.remove.mockRejectedValue(
        new VendixHttpException(
          ErrorCodes.PROD_VARIANT_HAS_STOCK_001,
          'Archivar este producto dará de baja 14 unidades…',
        ),
      );

      const result = await service.archive(makeArchiveDto([1]));

      expect(productsService.remove).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ confirm_stock_write_off: false }),
      );
      expect(result.failed).toBe(1);
      expect(result.results[0].code).toBe('PROD_VARIANT_HAS_STOCK_001');
      expect(result.written_off_units).toBe(0);
    });

    it('D.6: un lote de UN solo identificador no es un atajo', async () => {
      // Exactamente el mismo comportamiento que la ruta individual: la
      // confirmación no se infiere del tamaño del lote.
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, name: 'Uno' }),
      ]);
      productsService.getArchiveWriteOffPlansByIds.mockResolvedValue(
        new Map([[1, makeWriteOffPlan(1, 5, 500)]]),
      );
      productsService.remove.mockRejectedValue(
        new VendixHttpException(ErrorCodes.PROD_VARIANT_HAS_STOCK_001),
      );

      await service.archive(makeArchiveDto([1]));

      expect(productsService.remove).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ confirm_stock_write_off: false }),
      );
    });

    it('D.6: con confirmación castiga y la respuesta detalla unidades y valor por producto', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, name: 'Uno' }),
        makeProduct({ id: 2, name: 'Dos' }),
      ]);
      productsService.getArchiveWriteOffPlansByIds.mockResolvedValue(
        new Map([
          [1, makeWriteOffPlan(1, 14, 22_680_000)],
          [2, makeWriteOffPlan(2, 20_000, 60_000, 20_000)],
        ]),
      );
      productsService.remove
        .mockResolvedValueOnce({ id: 1, name: 'Uno' })
        .mockResolvedValueOnce({ id: 2, name: 'Dos' });

      const result = await service.archive(
        makeArchiveDto([1, 2], { confirm_stock_write_off: true }),
      );

      expect(productsService.remove).toHaveBeenNthCalledWith(
        1,
        1,
        expect.objectContaining({ confirm_stock_write_off: true }),
      );
      expect(result.successful).toBe(2);
      expect(result.results[0]).toMatchObject({
        id: 1,
        written_off_units: 14,
        written_off_value: 22_680_000,
      });
      expect(result.results[1]).toMatchObject({
        id: 2,
        written_off_units: 20_000,
        written_off_value: 60_000,
        // Unidades sin costo conocido: se destruyen, pero no dejan asiento.
        zero_cost_units: 20_000,
      });
      expect(result.written_off_units).toBe(20_014);
      expect(result.written_off_value).toBe(22_740_000);
    });

    it('D.6/D.8: la fila resumen del lote lleva el desglose y el mismo batch_id que las filas individuales', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, name: 'Uno' }),
      ]);
      productsService.getArchiveWriteOffPlansByIds.mockResolvedValue(
        new Map([[1, makeWriteOffPlan(1, 14, 22_680_000)]]),
      );
      productsService.remove.mockResolvedValue({ id: 1, name: 'Uno' });

      await service.archive(
        makeArchiveDto([1], { confirm_stock_write_off: true }),
      );

      expect(prisma.audit_logs.create).toHaveBeenCalledTimes(1);
      const written = prisma.audit_logs.create.mock.calls[0][0].data;
      expect(written.action).toBe('PRODUCT_ARCHIVE_BULK');
      expect(written.resource).toBe('products');
      // `store_id` no nulo: el contrato de la fila.
      expect(written.store_id).toBe(10);
      expect(written.metadata.confirmation).toEqual({ confirmed: true });
      expect(written.metadata.written_off_units).toBe(14);
      expect(written.metadata.written_off_value).toBe(22_680_000);
      expect(written.metadata.results).toHaveLength(1);
      // El mismo lote que viajó a cada `remove()`.
      const propagatedBatchId =
        productsService.remove.mock.calls[0][1].batch_id;
      expect(written.metadata.batch_id).toBe(propagatedBatchId);
    });

    it('D.6: el preview enumera unidades y valor a castigar, y pide confirmación', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, name: 'Uno' }),
      ]);
      productsService.getArchiveWriteOffPlansByIds.mockResolvedValue(
        new Map([[1, makeWriteOffPlan(1, 14, 22_680_000)]]),
      );

      const result = await service.previewArchive(makeArchiveDto([1]));

      expect(result.requires_confirmation).toBe(true);
      expect(result.total_units_to_write_off).toBe(14);
      expect(result.total_value_to_write_off).toBe(22_680_000);
      expect(result.items[0]).toMatchObject({
        id: 1,
        status: 'warning',
        on_hand_units: 14,
        value_to_write_off: 22_680_000,
      });
      expect(result.items[0].message).toContain('14 unidades');
    });

    it('D.6: existencias fuera del alcance de la tienda BLOQUEAN el preview', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, name: 'Uno' }),
      ]);
      productsService.getArchiveWriteOffPlansByIds.mockResolvedValue(
        new Map([
          [
            1,
            {
              ...makeWriteOffPlan(1, 0, 0),
              out_of_scope_units: 1_386,
              out_of_scope: [
                {
                  location_id: 3,
                  location_name: 'Bodega central',
                  store_id: null,
                  quantity_on_hand: 1_386,
                },
              ],
            },
          ],
        ]),
      );

      const result = await service.previewArchive(makeArchiveDto([1]));

      expect(result.items[0].status).toBe('error');
      expect(result.items[0].code).toBe('PROD_VARIANT_HAS_STOCK_001');
      expect(result.items[0].out_of_scope_units).toBe(1_386);
    });

    it('deduplica ids repetidos para no archivar dos veces el mismo producto', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, name: 'Uno' }),
      ]);
      productsService.remove.mockResolvedValue({ id: 1, name: 'Uno' });

      const result = await service.archive(makeArchiveDto([1, 1, 1]));

      expect(productsService.remove).toHaveBeenCalledTimes(1);
      expect(result.total).toBe(1);
    });
  });

  describe('QUI-752 — campos escalares nuevos', () => {
    const NEW_FIELDS = {
      max_stock_level: 50,
      reorder_point: 10,
      reorder_quantity: 20,
      requires_batch_tracking: true,
      account_code: '413550',
      buffer_minutes: 15,
      is_eligible_for_home_service: true,
      offer_loose_unit: false,
      purchase_to_stock_factor: 12,
    };

    it('preview devuelve diffs reales de los campos nuevos sin error', async () => {
      prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);

      const result = await service.preview(makeDto([1], NEW_FIELDS));

      expect(result.errors).toBe(0);
      expect(result.items[0].status).toBe('ok');
      const fields = result.items[0].changes.map((c) => c.field);
      expect(fields).toEqual(
        expect.arrayContaining(Object.keys(NEW_FIELDS)),
      );
      expect(result.items[0].changes).toEqual(
        expect.arrayContaining([
          { field: 'reorder_point', current: null, next: 10 },
          { field: 'offer_loose_unit', current: true, next: false },
        ]),
      );
      expect(autoEntryService.validateProductAccountCodes).toHaveBeenCalledTimes(1);
    });

    it('apply con reorder_point no escribe inventory_movements ni stock', async () => {
      prisma.products.findMany.mockResolvedValue([{ id: 1, name: 'Uno' }]);
      productsService.update.mockResolvedValue({ id: 1, name: 'Uno' });

      const result = await service.apply(
        makeDto([1], { reorder_point: 5, max_stock_level: null }),
      );

      expect(result.successful).toBe(1);
      expect(productsService.update).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ reorder_point: 5, max_stock_level: null }),
        expect.anything(),
      );
      for (const write of WRITE_METHODS) {
        expect(prisma.inventory_movements[write]).not.toHaveBeenCalled();
      }
    });

    describe('purchase_to_stock_factor', () => {
      it('error cuando la pareja de UoM es derivable del catálogo', async () => {
        prisma.products.findMany.mockResolvedValue([
          makeProduct({ id: 1, stock_uom_id: 1, purchase_uom_id: 2 }),
        ]);
        prisma.units_of_measure.findMany.mockResolvedValue([
          { id: 1, dimension: 'mass' },
          { id: 2, dimension: 'mass' },
        ]);

        const result = await service.preview(
          makeDto([1], { purchase_to_stock_factor: 5 }),
        );

        expect(result.items[0].status).toBe('error');
        expect(result.items[0].code).toBe('PROD_VALIDATE_001');
        expect(result.items[0].message).toContain('lo calcula el catálogo');
      });

      it('usa las UoM del lote sobre las persistidas', async () => {
        prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);
        prisma.units_of_measure.findMany.mockResolvedValue([
          { id: 1, dimension: 'volume' },
          { id: 2, dimension: 'volume' },
        ]);

        const result = await service.preview(
          makeDto([1], {
            purchase_to_stock_factor: 5,
            stock_uom_id: 1,
            purchase_uom_id: 2,
          }),
        );

        expect(result.items[0].status).toBe('error');
      });

      it('ok cuando el producto no tiene UoM', async () => {
        prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);

        const result = await service.preview(
          makeDto([1], { purchase_to_stock_factor: 5 }),
        );

        expect(result.items[0].status).toBe('ok');
        expect(prisma.units_of_measure.findMany).not.toHaveBeenCalled();
      });

      it('ok en contenido por envase (count -> mass)', async () => {
        prisma.products.findMany.mockResolvedValue([
          makeProduct({ id: 1, stock_uom_id: 1, purchase_uom_id: 2 }),
        ]);
        prisma.units_of_measure.findMany.mockResolvedValue([
          { id: 1, dimension: 'mass' },
          { id: 2, dimension: 'count' },
        ]);

        const result = await service.preview(
          makeDto([1], { purchase_to_stock_factor: 1000 }),
        );

        expect(result.items[0].status).toBe('ok');
      });

      it('apply no llama a update() para la fila derivable', async () => {
        prisma.products.findMany.mockResolvedValue([
          { id: 1, name: 'Uno', stock_uom_id: 1, purchase_uom_id: 2 },
          { id: 2, name: 'Dos', stock_uom_id: null, purchase_uom_id: null },
        ]);
        prisma.units_of_measure.findMany.mockResolvedValue([
          { id: 1, dimension: 'mass' },
          { id: 2, dimension: 'mass' },
        ]);
        productsService.update.mockResolvedValue({ id: 2, name: 'Dos' });

        const result = await service.apply(
          makeDto([1, 2], { purchase_to_stock_factor: 5 }),
        );

        expect(result.results[0]).toMatchObject({
          id: 1,
          status: 'error',
          code: 'PROD_VALIDATE_001',
        });
        expect(result.results[1].status).toBe('ok');
        expect(productsService.update).toHaveBeenCalledTimes(1);
      });
    });

    describe('kds_id', () => {
      it('estación inexistente o de otra tienda => 400 de lote', async () => {
        prisma.kds.findFirst.mockResolvedValue(null);
        prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);

        await expect(
          service.preview(makeDto([1], { kds_id: 99 })),
        ).rejects.toMatchObject({ status: 400 });
        await expect(
          service.apply(makeDto([1], { kds_id: 99 })),
        ).rejects.toBeInstanceOf(VendixHttpException);
        expect(prisma.kds.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              id: 99,
              store_id: 10,
              is_active: true,
            }),
          }),
        );
        expect(productsService.update).not.toHaveBeenCalled();
      });

      it('estación inactiva (no la encuentra el filtro is_active) => 400', async () => {
        prisma.kds.findFirst.mockResolvedValue(null);
        prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);

        await expect(
          service.apply(makeDto([1], { kds_id: 5 })),
        ).rejects.toMatchObject({ status: 400 });
        expect(productsService.update).not.toHaveBeenCalled();
      });

      it('apply valida account_code una vez por lote', async () => {
        prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);
        autoEntryService.validateProductAccountCodes.mockRejectedValueOnce(
          new VendixHttpException(ErrorCodes.PROD_VALIDATE_001, 'cuenta inválida'),
        );

        await expect(
          service.apply(makeDto([1], { account_code: '413550' })),
        ).rejects.toBeInstanceOf(VendixHttpException);
        expect(autoEntryService.validateProductAccountCodes).toHaveBeenCalledTimes(1);
        expect(productsService.update).not.toHaveBeenCalled();
      });

      it('valida UNA vez por lote y avisa en servicios y productos sin entrega por KDS (QUI-1278)', async () => {
        prisma.kds.findFirst.mockResolvedValue({ id: 7 });
        prisma.products.findMany.mockResolvedValue([
          makeProduct({ id: 1, product_type: ProductType.SERVICE }),
          makeProduct({
            id: 2,
            sku: 'SKU-2',
            product_type: ProductType.PREPARED,
          }),
          makeProduct({ id: 3, sku: 'SKU-3', product_type: ProductType.PHYSICAL, kds_delivery: false } as any),
          makeProduct({ id: 4, sku: 'SKU-4', product_type: ProductType.PHYSICAL }),
        ]);
        prisma.recipes.findMany.mockResolvedValue([{ product_id: 2 }]);

        const result = await service.preview(makeDto([1, 2, 3, 4], { kds_id: 7 }));

        expect(prisma.kds.findFirst).toHaveBeenCalledTimes(1);
        expect(result.items[0].status).toBe('warning');
        expect(result.items[0].message).toContain('solo aplica a platos preparados');
        expect(result.items[1].status).toBe('ok');
        expect(result.items[2].status).toBe('warning');
        // Un físico sin marcar puede usar la estación para su entrega por KDS.
        expect(result.items[3].status).toBe('ok');
      });

      it('QUI-1278: activa entrega por KDS y estación en lote para productos físicos', async () => {
        prisma.kds.findFirst.mockResolvedValue({ id: 7 });
        prisma.products.findMany.mockResolvedValue([
          makeProduct({ id: 1, product_type: ProductType.PHYSICAL }),
          makeProduct({ id: 2, sku: 'SKU-2', product_type: ProductType.PHYSICAL }),
        ]);

        const result = await service.preview(
          makeDto([1, 2], { kds_id: 7, kds_delivery: true } as any),
        );

        expect(result.items.map((i: any) => i.status)).toEqual(['ok', 'ok']);
      });

      it('QUI-1278: marcar «No» con una estación en el mismo lote avisa', async () => {
        prisma.kds.findFirst.mockResolvedValue({ id: 7 });
        prisma.products.findMany.mockResolvedValue([
          makeProduct({ id: 1, product_type: ProductType.PHYSICAL }),
        ]);

        const result = await service.preview(
          makeDto([1], { kds_id: 7, kds_delivery: false } as any),
        );

        expect(result.items[0].status).toBe('warning');
      });

      it('QUI-1518: «No» al KDS con «Sí» en la comanda usa la estación: no avisa', async () => {
        prisma.kds.findFirst.mockResolvedValue({ id: 7 });
        prisma.products.findMany.mockResolvedValue([
          makeProduct({ id: 1, product_type: ProductType.PHYSICAL }),
        ]);

        const result = await service.preview(
          makeDto([1], { kds_id: 7, kds_delivery: false, paper_delivery: true } as any),
        );

        expect(result.items[0].status).toBe('ok');
      });

      it.each([
        ['all', 'ok'],
        ['selected', 'warning'],
      ])('QUI-1518: «No» al KDS y la comanda «Según la tienda» en %s: %s', async (paper_delivery_mode, status) => {
        prisma.kds.findFirst.mockResolvedValue({ id: 7 });
        prisma.stores.findUnique.mockResolvedValue({
          industries: ['restaurant'],
          store_settings: { settings: { restaurant: { kitchen_mode: 'hybrid', paper_delivery_mode } } },
        });
        prisma.products.findMany.mockResolvedValue([
          makeProduct({ id: 1, product_type: ProductType.PHYSICAL }),
        ]);

        const result = await service.preview(
          makeDto([1], { kds_id: 7, kds_delivery: false } as any),
        );

        expect(result.items[0].status).toBe(status);
      });

      it('kds_id null no consulta la base (limpiar)', async () => {
        prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);

        const result = await service.preview(makeDto([1], { kds_id: null }));

        expect(prisma.kds.findFirst).not.toHaveBeenCalled();
        expect(result.items[0].status).toBe('ok');
      });
    });

    describe('saneado de servicios', () => {
      it('descarta max_stock_level, reorder_* igual que min_stock_level', async () => {
        prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);

        const result = await service.preview(
          makeDto([1], {
            product_type: ProductType.SERVICE,
            min_stock_level: 1,
            max_stock_level: 10,
            reorder_point: 2,
            reorder_quantity: 3,
          }),
        );

        const fields = result.items[0].changes.map((c) => c.field);
        for (const f of [
          'min_stock_level',
          'max_stock_level',
          'reorder_point',
          'reorder_quantity',
          'requires_batch_tracking',
        ]) {
          expect(fields).not.toContain(f);
        }
      });

      it('requires_batch_tracking=true en un servicio => PROD_SVC_001', async () => {
        prisma.products.findMany.mockResolvedValue([makeProduct({ id: 1 })]);

        await expect(
          service.preview(
            makeDto([1], {
              product_type: ProductType.SERVICE,
              requires_batch_tracking: true,
            }),
          ),
        ).rejects.toMatchObject({ status: 400 });
      });

      it('requires_batch_tracking=false se descarta del diff en un servicio', async () => {
        prisma.products.findMany.mockResolvedValue([
          makeProduct({ id: 1, requires_batch_tracking: true }),
        ]);

        const result = await service.preview(
          makeDto([1], {
            product_type: ProductType.SERVICE,
            requires_batch_tracking: false,
          }),
        );

        expect(result.items[0].changes.map((c) => c.field)).not.toContain(
          'requires_batch_tracking',
        );
      });
    });
  });

  describe('BulkEditableChangesDto — campos QUI-752', () => {
    const valid = {
      max_stock_level: 100,
      reorder_point: 10,
      reorder_quantity: 20,
      requires_batch_tracking: true,
      account_code: '413550',
      kds_id: 3,
      buffer_minutes: 15,
      is_eligible_for_home_service: true,
      offer_loose_unit: false,
      purchase_to_stock_factor: 6,
    };

    it('acepta los 10 campos válidos', async () => {
      const dto = plainToInstance(BulkEditableChangesDto, valid);
      expect(await validate(dto, { whitelist: true, forbidNonWhitelisted: true })).toEqual([]);
    });

    it('acepta null para umbrales, account_code y kds_id', async () => {
      const dto = plainToInstance(BulkEditableChangesDto, {
        max_stock_level: null,
        reorder_point: null,
        reorder_quantity: null,
        account_code: null,
        kds_id: null,
      });
      expect(await validate(dto, { whitelist: true, forbidNonWhitelisted: true })).toEqual([]);
    });

    it('rechaza account_code "4135.50"', async () => {
      const dto = plainToInstance(BulkEditableChangesDto, { account_code: '4135.50' });
      const errors = await validate(dto);
      expect(errors.map((e) => e.property)).toContain('account_code');
    });

    it('QUI-1122: acepta la duración entera con su unidad y rechaza decimales o unidades desconocidas', async () => {
      const ok = plainToInstance(BulkEditableChangesDto, {
        service_duration_minutes: 120,
        service_duration_unit: 'hour',
      });
      expect(await validate(ok, { whitelist: true, forbidNonWhitelisted: true })).toEqual([]);
      const bad = plainToInstance(BulkEditableChangesDto, {
        service_duration_minutes: 90.5,
        service_duration_unit: 'week',
      });
      const props = (await validate(bad)).map((e) => e.property);
      expect(props).toEqual(expect.arrayContaining(['service_duration_minutes', 'service_duration_unit']));
    });

    // QUI-1410 — la vista previa ensaya la fila con las reglas de `update()`.
    it('anuncia lo que `update()` guardaría y el motivo exacto si lo rechazaría', async () => {
      prisma.products.findMany.mockResolvedValue([
        makeProduct({ id: 1, product_type: ProductType.SERVICE }),
        makeProduct({ id: 2 }),
      ]);
      productsService.rehearseConfigUpdate.mockImplementation(
        async (product, payload) => {
          if (product.id === 2) {
            throw new VendixHttpException(
              ErrorCodes.PROD_VALIDATE_001,
              'Solo los productos de tipo servicio pueden requerir una estación',
            );
          }
          return {
            payload: { ...payload, booking_mode: 'free_booking' },
            converts_stock: false,
          };
        },
      );
      const result = await service.preview(
        makeDto([1, 2], { requires_station: true }),
      );
      expect(result.items[0].status).toBe('ok');
      expect(result.items[0].changes.map((c) => c.field)).toEqual([
        'booking_mode',
        'requires_station',
      ]);
      expect(result.items[1]).toMatchObject({
        status: 'error',
        message:
          'Solo los productos de tipo servicio pueden requerir una estación',
      });
    });

    it('avisa que un producto que pasa a Insumo deja de venderse', async () => {
      prisma.products.findMany.mockResolvedValue([makeProduct()]);
      const result = await service.preview(
        makeDto([1], { usage_nature: 'supply' }),
      );
      expect(result.items[0].status).toBe('warning');
      expect(result.items[0].message).toContain('deja de venderse');
      expect(productsService.rehearseConfigUpdate).toHaveBeenCalledTimes(1);
    });

    it('rechaza purchase_to_stock_factor 0', async () => {
      const dto = plainToInstance(BulkEditableChangesDto, { purchase_to_stock_factor: 0 });
      const errors = await validate(dto);
      expect(errors.map((e) => e.property)).toContain('purchase_to_stock_factor');
    });
  });
});
