import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ProductsBulkEditService } from './products-bulk-edit.service';
import { ProductsService } from './products.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { AutoEntryService } from '../accounting/auto-entries/auto-entry.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { BulkEditProductsDto } from './dto';
import { ProductState } from './dto/product-enums';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * QUI-753 (categorías y marca con modo explícito) y QUI-754 (ajustes relativos
 * de precio). El preview y el apply comparten resolvedores: lo que el preview
 * anuncia como estado resultante es lo que el apply manda a `update()`.
 */
const MODELS = [
  'products',
  'stock_reservations',
  'product_variants',
  'recipes',
  'stores',
  'kds',
  'units_of_measure',
  'product_sale_uoms',
  'categories',
  'product_categories',
  'brands',
  'inventory_movements',
] as const;

const WRITES = ['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany'];

type MockPrisma = Record<string, Record<string, jest.Mock>>;

function buildMockPrisma(): MockPrisma {
  const prisma: MockPrisma = {};
  for (const model of MODELS) {
    prisma[model] = {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
    };
    for (const w of WRITES) prisma[model][w] = jest.fn();
  }
  return prisma;
}

function product(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    store_id: 10,
    name: 'Arroz',
    sku: 'ARZ',
    state: ProductState.ACTIVE,
    product_type: 'physical',
    is_sellable: true,
    is_ingredient: false,
    has_multiple_price_tiers: false,
    track_inventory: true,
    usage_nature: null,
    brand_id: null,
    base_price: 1000,
    cost_price: 600,
    sale_price: null,
    profit_margin: 30,
    ...overrides,
  };
}

const dto = (ids: number[], changes: Record<string, unknown>) =>
  ({ ids, changes }) as BulkEditProductsDto;

describe('ProductsBulkEditService — categorías, marca y ajustes (QUI-753/754)', () => {
  let service: ProductsBulkEditService;
  let prisma: MockPrisma;
  let productsService: { rehearseConfigUpdate: jest.Mock; update: jest.Mock };

  beforeEach(async () => {
    prisma = buildMockPrisma();
    productsService = {
      rehearseConfigUpdate: jest.fn(async (_product, payload) => ({
        payload,
        converts_stock: false,
      })),
      update: jest
        .fn()
        .mockImplementation(async (id: number) => ({ id, name: `P${id}` })),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsBulkEditService,
        { provide: StorePrismaService, useValue: prisma },
        { provide: ProductsService, useValue: productsService },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        {
          provide: AutoEntryService,
          useValue: { validateProductAccountCodes: jest.fn() },
        },
      ],
    }).compile();
    service = module.get(ProductsBulkEditService);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: 6,
      store_id: 10,
      user_id: 1,
    } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  function expectNoWrites() {
    for (const model of MODELS) {
      for (const w of WRITES) expect(prisma[model][w]).not.toHaveBeenCalled();
    }
  }

  // ---------------------------------------------------------------------------
  // Categorías
  // ---------------------------------------------------------------------------
  describe('category_action', () => {
    /** Producto 1 con Bebidas(1) y Snacks(2); producto 2 con Lácteos(3). */
    function seed() {
      prisma.products.findMany.mockResolvedValue([
        product({ id: 1 }),
        product({ id: 2, name: 'Leche' }),
      ]);
      prisma.product_categories.findMany.mockResolvedValue([
        { product_id: 1, category_id: 1, categories: { name: 'Bebidas' } },
        { product_id: 1, category_id: 2, categories: { name: 'Snacks' } },
        { product_id: 2, category_id: 3, categories: { name: 'Lácteos' } },
      ]);
    }
    const catalog = (...rows: Array<[number, string, string?]>) =>
      prisma.categories.findMany.mockResolvedValue(
        rows.map(([id, name, state]) => ({ id, name, state: state ?? 'active' })),
      );

    it('REPLACE: el preview muestra el estado resultante y el apply deja exactamente las elegidas', async () => {
      seed();
      catalog([5, 'Ofertas']);
      const changes = { category_action: { mode: 'replace', ids: [5] } };

      const preview = await service.preview(dto([1, 2], changes));
      expect(preview.items[0].changes).toContainEqual({
        field: 'categories',
        current: [
          { id: 1, name: 'Bebidas' },
          { id: 2, name: 'Snacks' },
        ],
        next: [{ id: 5, name: 'Ofertas' }],
      });
      expect(preview.items[1].changes).toContainEqual({
        field: 'categories',
        current: [{ id: 3, name: 'Lácteos' }],
        next: [{ id: 5, name: 'Ofertas' }],
      });
      expectNoWrites();

      await service.apply(dto([1, 2], changes));
      // Payload EXACTO que recibe update(): solo el conjunto final, nada más.
      expect(productsService.update).toHaveBeenCalledTimes(2);
      expect(productsService.update.mock.calls[0][0]).toBe(1);
      expect(productsService.update.mock.calls[0][1]).toEqual({ category_ids: [5] });
      expect(productsService.update.mock.calls[1][0]).toBe(2);
      expect(productsService.update.mock.calls[1][1]).toEqual({ category_ids: [5] });
    });

    it('ADD: une sin duplicar; si el producto ya la tiene no se llama a update()', async () => {
      seed();
      catalog([1, 'Bebidas']);
      const changes = { category_action: { mode: 'add', ids: [1] } };

      const preview = await service.preview(dto([1, 2], changes));
      expect(
        preview.items[0].changes.find((c) => c.field === 'categories'),
      ).toBeUndefined();
      expect(preview.items[1].changes).toContainEqual({
        field: 'categories',
        current: [{ id: 3, name: 'Lácteos' }],
        next: [
          { id: 1, name: 'Bebidas' },
          { id: 3, name: 'Lácteos' },
        ],
      });

      const result = await service.apply(dto([1, 2], changes));
      expect(result.successful).toBe(2);
      expect(productsService.update).toHaveBeenCalledTimes(1);
      const [id, payload, options] = productsService.update.mock.calls[0];
      expect(id).toBe(2);
      // Review #1482 r8 P3-2: ADD no reescribe el conjunto; solo inserta la que
      // falta, así una categoría que otro usuario añada en medio no se pierde.
      expect(payload).toEqual({});
      expect(options.category_delta).toEqual({ add: [1], remove: [] });
    });

    it('REMOVE: quita solo las indicadas y no toca las demás; avisa si queda sin categorías', async () => {
      seed();
      catalog([1, 'Bebidas'], [3, 'Lácteos']);
      const changes = { category_action: { mode: 'remove', ids: [1, 3] } };

      const preview = await service.preview(dto([1, 2], changes));
      expect(preview.items[0].changes).toContainEqual({
        field: 'categories',
        current: [
          { id: 1, name: 'Bebidas' },
          { id: 2, name: 'Snacks' },
        ],
        next: [{ id: 2, name: 'Snacks' }],
      });
      expect(preview.items[0].status).toBe('ok');
      expect(preview.items[1].status).toBe('warning');
      expect(preview.items[1].message).toContain('quedará sin categorías');

      await service.apply(dto([1, 2], changes));
      // Review #1482 r8 P3-2: REMOVE borra solo las indicadas que tiene cada
      // producto; no reescribe el resto del conjunto.
      expect(productsService.update.mock.calls[0][1]).toEqual({});
      expect(productsService.update.mock.calls[0][2].category_delta).toEqual({
        add: [],
        remove: [1],
      });
      expect(productsService.update.mock.calls[1][1]).toEqual({});
      expect(productsService.update.mock.calls[1][2].category_delta).toEqual({
        add: [],
        remove: [3],
      });
    });

    it('REPLACE sigue reescribiendo el conjunto y no envía delta', async () => {
      seed();
      catalog([5, 'Ofertas']);
      await service.apply(
        dto([1], { category_action: { mode: 'replace', ids: [5] } }),
      );
      expect(productsService.update.mock.calls[0][1]).toEqual({
        category_ids: [5],
      });
      expect(productsService.update.mock.calls[0][2]).not.toHaveProperty(
        'category_delta',
      );
    });

    it('categoría de otra tienda o inexistente ⇒ 400 para todo el lote', async () => {
      seed();
      catalog(); // el scope de tienda no la devuelve
      await expect(
        service.preview(dto([1], { category_action: { mode: 'add', ids: [99] } })),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.PROD_VALIDATE_001.code });
      await expect(
        service.apply(dto([1], { category_action: { mode: 'add', ids: [99] } })),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.PROD_VALIDATE_001.code });
      expect(productsService.update).not.toHaveBeenCalled();
    });

    it('ids repetidos o categoría archivada en ADD ⇒ 400', async () => {
      seed();
      catalog([7, 'Vieja', 'archived']);
      await expect(
        service.preview(dto([1], { category_action: { mode: 'add', ids: [7, 7] } })),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.PROD_VALIDATE_001.code });
      await expect(
        service.preview(dto([1], { category_action: { mode: 'add', ids: [7] } })),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.PROD_VALIDATE_001.code });
    });

    // Regresión review #1482 (e) + P3-1.
    it('REPLACE con categoría archivada ⇒ 400; REMOVE con archivada se permite', async () => {
      seed();
      catalog([1, 'Bebidas', 'archived']);
      await expect(
        service.preview(dto([1], { category_action: { mode: 'replace', ids: [1] } })),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.PROD_VALIDATE_001.code });

      const preview = await service.preview(
        dto([1], { category_action: { mode: 'remove', ids: [1] } }),
      );
      expect(preview.items[0].changes).toContainEqual({
        field: 'categories',
        current: [
          { id: 1, name: 'Bebidas' },
          { id: 2, name: 'Snacks' },
        ],
        next: [{ id: 2, name: 'Snacks' }],
      });
      expect(prisma.categories.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: [1] }, store_id: 10 } }),
      );
    });

    // Regresión review #1482 (c) + P3-4.
    it('el DTO rechaza category_action/brand_action como array, ids < 1 y más de 100 ids', async () => {
      const make = (changes: Record<string, unknown>) =>
        plainToInstance(BulkEditProductsDto, { ids: [1], changes });
      expect((await validate(make({ category_action: [] }))).length).toBeGreaterThan(0);
      expect((await validate(make({ brand_action: [] }))).length).toBeGreaterThan(0);
      expect(
        (await validate(make({ category_action: { mode: 'add', ids: [0] } }))).length,
      ).toBeGreaterThan(0);
      const many = Array.from({ length: 101 }, (_, i) => i + 1);
      expect(
        (await validate(make({ category_action: { mode: 'add', ids: many } }))).length,
      ).toBeGreaterThan(0);
    });

    it('el DTO exige un modo explícito y al menos un id', async () => {
      const noMode = plainToInstance(
        BulkEditProductsDto,
        { ids: [1], changes: { category_action: { ids: [1] } } },
      );
      expect((await validate(noMode)).length).toBeGreaterThan(0);
      const noIds = plainToInstance(
        BulkEditProductsDto,
        { ids: [1], changes: { category_action: { mode: 'add', ids: [] } } },
      );
      expect((await validate(noIds)).length).toBeGreaterThan(0);
      const ok = plainToInstance(
        BulkEditProductsDto,
        { ids: [1], changes: { category_action: { mode: 'replace', ids: [1] } } },
      );
      expect(await validate(ok)).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Marca
  // ---------------------------------------------------------------------------
  describe('brand_action', () => {
    it('SET: asigna la marca y el preview muestra actual → nueva', async () => {
      prisma.products.findMany.mockResolvedValue([product({ id: 1, brand_id: 4 })]);
      prisma.brands.findFirst.mockResolvedValue({ id: 8, name: 'Diana' });
      prisma.brands.findMany.mockResolvedValue([{ id: 4, name: 'Roa' }]);
      const changes = { brand_action: { mode: 'set', id: 8 } };

      const preview = await service.preview(dto([1], changes));
      expect(preview.items[0].changes).toContainEqual({
        field: 'brand',
        current: { id: 4, name: 'Roa' },
        next: { id: 8, name: 'Diana' },
      });

      await service.apply(dto([1], changes));
      expect(productsService.update.mock.calls[0][1]).toMatchObject({ brand_id: 8 });
    });

    it('CLEAR: limpia la marca (null), y no llama a update() si ya no tenía', async () => {
      prisma.products.findMany.mockResolvedValue([
        product({ id: 1, brand_id: 4 }),
        product({ id: 2, brand_id: null }),
      ]);
      prisma.brands.findMany.mockResolvedValue([{ id: 4, name: 'Roa' }]);
      const changes = { brand_action: { mode: 'clear' } };

      const preview = await service.preview(dto([1, 2], changes));
      expect(preview.items[0].changes).toContainEqual({
        field: 'brand',
        current: { id: 4, name: 'Roa' },
        next: null,
      });
      expect(preview.items[1].changes).toEqual([]);

      await service.apply(dto([1, 2], changes));
      expect(productsService.update).toHaveBeenCalledTimes(1);
      expect(productsService.update.mock.calls[0][0]).toBe(1);
      expect(productsService.update.mock.calls[0][1]).toEqual({ brand_id: null });
    });

    it('marca de otra tienda, archivada o inexistente ⇒ 400; CLEAR con id ⇒ 400', async () => {
      prisma.products.findMany.mockResolvedValue([product()]);
      prisma.brands.findFirst.mockResolvedValue(null);
      await expect(
        service.preview(dto([1], { brand_action: { mode: 'set', id: 99 } })),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.PROD_VALIDATE_001.code });
      expect(prisma.brands.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 99, store_id: 10, state: { not: 'archived' } },
        }),
      );
      await expect(
        service.apply(dto([1], { brand_action: { mode: 'clear', id: 3 } })),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.PROD_VALIDATE_001.code });
      expect(productsService.update).not.toHaveBeenCalled();
    });

    it('el DTO exige id en SET', async () => {
      const bad = plainToInstance(BulkEditProductsDto, {
        ids: [1],
        changes: { brand_action: { mode: 'set' } },
      });
      expect((await validate(bad)).length).toBeGreaterThan(0);
      const clear = plainToInstance(BulkEditProductsDto, {
        ids: [1],
        changes: { brand_action: { mode: 'clear' } },
      });
      expect(await validate(clear)).toHaveLength(0);
    });

    // Review #1482 r2 P3-2: `id: null` en CLEAR no dispara el mensaje de SET.
    it('el DTO acepta CLEAR con id null y el apply limpia la marca', async () => {
      const clearNull = plainToInstance(BulkEditProductsDto, {
        ids: [1],
        changes: { brand_action: { mode: 'clear', id: null } },
      });
      expect(await validate(clearNull)).toHaveLength(0);

      prisma.products.findMany.mockResolvedValue([product({ id: 1, brand_id: 4 })]);
      await service.apply(
        dto([1], { brand_action: { mode: 'clear', id: null } }),
      );
      expect(productsService.update.mock.calls[0][1]).toEqual({ brand_id: null });
    });

    // Review #1482 r3 P3-5: CLEAR con id 0 da 400 con el texto de CLEAR.
    it('el DTO rechaza CLEAR con id 0 sin pedir elegir una marca', async () => {
      const clearZero = plainToInstance(BulkEditProductsDto, {
        ids: [1],
        changes: { brand_action: { mode: 'clear', id: 0 } },
      });
      const text = JSON.stringify(await validate(clearZero));
      expect(text).toContain('Para quitar la marca no se envía id');
      expect(text).not.toContain('Debes elegir la marca a asignar');
    });

    it('el DTO sigue rechazando SET con id null', async () => {
      const setNull = plainToInstance(BulkEditProductsDto, {
        ids: [1],
        changes: { brand_action: { mode: 'set', id: null } },
      });
      const errors = await validate(setNull);
      expect(JSON.stringify(errors)).toContain('Debes elegir la marca a asignar');
    });
  });

  // ---------------------------------------------------------------------------
  // Ajustes relativos
  // ---------------------------------------------------------------------------
  describe('price_adjustments', () => {
    it('+10 % sobre $1.000: el preview muestra 1000 → 1100 y el apply manda 1100', async () => {
      prisma.products.findMany.mockResolvedValue([product({ base_price: 1000 })]);
      const changes = {
        price_adjustments: { base_price: { op: 'increase_pct', value: 10 } },
      };

      const preview = await service.preview(dto([1], changes));
      expect(preview.items[0]).toMatchObject({ status: 'ok' });
      expect(preview.items[0].changes).toContainEqual({
        field: 'base_price',
        current: 1000,
        next: 1100,
      });

      await service.apply(dto([1], changes));
      expect(productsService.update.mock.calls[0][1]).toEqual({ base_price: 1100 });
    });

    it('cada fila se calcula contra SU valor actual (Decimal de Prisma incluido)', async () => {
      const decimal = (v: string) => ({ toNumber: () => Number(v), toString: () => v });
      prisma.products.findMany.mockResolvedValue([
        product({ id: 1, cost_price: decimal('600.10') }),
        product({ id: 2, cost_price: 2000 }),
      ]);
      const changes = {
        price_adjustments: { cost_price: { op: 'decrease_amount', value: 100.2 } },
      };
      const preview = await service.preview(dto([1, 2], changes));
      expect(preview.items[0].changes).toContainEqual({
        field: 'cost_price',
        current: 600.1,
        next: 499.9,
      });
      expect(preview.items[1].changes).toContainEqual({
        field: 'cost_price',
        current: 2000,
        next: 1899.8,
      });
    });

    it('redondeo opcional a la centena', async () => {
      prisma.products.findMany.mockResolvedValue([product({ base_price: 11433 })]);
      const changes = {
        price_adjustments: {
          base_price: { op: 'increase_pct', value: 8, round_to: 100 },
        },
      };
      await service.apply(dto([1], changes));
      expect(productsService.update.mock.calls[0][1]).toEqual({ base_price: 12300 });
    });

    it('piso en cero: un monto mayor que el precio queda en 0 y la fila sale warning', async () => {
      prisma.products.findMany.mockResolvedValue([product({ base_price: 500 })]);
      const changes = {
        price_adjustments: { base_price: { op: 'decrease_amount', value: 800 } },
      };
      const preview = await service.preview(dto([1], changes));
      expect(preview.items[0].status).toBe('warning');
      expect(preview.items[0].message).toContain('queda en 0');
      expect(preview.items[0].changes).toContainEqual({
        field: 'base_price',
        current: 500,
        next: 0,
      });
      await service.apply(dto([1], changes));
      expect(productsService.update.mock.calls[0][1]).toEqual({ base_price: 0 });
    });

    // Review #1482 r8 P3-3: un ajuste que, tras los 2 decimales, no cambia el
    // valor se avisa en la fila y no escribe el campo.
    it('+0,4 % sobre 1,00 da 1,00: la fila avisa y no se escribe el precio', async () => {
      prisma.products.findMany.mockResolvedValue([product({ base_price: 1 })]);
      const changes = {
        price_adjustments: { base_price: { op: 'increase_pct', value: 0.4 } },
      };
      const preview = await service.preview(dto([1], changes));
      expect(preview.items[0].status).toBe('warning');
      expect(preview.items[0].message).toContain(
        'El ajuste no cambia el precio base (redondeo a centavos).',
      );
      expect(
        preview.items[0].changes.find((c) => c.field === 'base_price'),
      ).toBeUndefined();

      const result = await service.apply(dto([1], changes));
      expect(result.results[0].status).toBe('ok');
      expect(productsService.update).not.toHaveBeenCalled();
    });

    it('un ajuste que el redondeo opcional devuelve al mismo valor avisa «(redondeo)»', async () => {
      prisma.products.findMany.mockResolvedValue([product({ base_price: 1000 })]);
      const changes = {
        price_adjustments: {
          base_price: { op: 'increase_amount', value: 10, round_to: 100 },
        },
      };
      const preview = await service.preview(dto([1], changes));
      expect(preview.items[0].message).toContain(
        'El ajuste no cambia el precio base (redondeo).',
      );
    });

    // Review #1482 r2 P2-2: el redondeo que deja el precio en 0 se avisa.
    it('precio 40, +10 % con redondeo 100: queda en 0 y la fila sale warning', async () => {
      prisma.products.findMany.mockResolvedValue([product({ base_price: 40 })]);
      const changes = {
        price_adjustments: {
          base_price: { op: 'increase_pct', value: 10, round_to: 100 },
        },
      };
      const preview = await service.preview(dto([1], changes));
      expect(preview.items[0].status).toBe('warning');
      expect(preview.items[0].message).toContain(
        'El redondeo deja el precio base en 0.',
      );
      expect(preview.items[0].changes).toContainEqual({
        field: 'base_price',
        current: 40,
        next: 0,
      });
      await service.apply(dto([1], changes));
      expect(productsService.update.mock.calls[0][1]).toEqual({ base_price: 0 });
    });

    // Review #1482 r3 P2-1: un ajuste que deja el precio en 0 exacto avisa
    // con el mismo criterio que el redondeo a 0.
    it.each([
      ['Bajar 100 %', { op: 'decrease_pct', value: 100 }],
      ['Bajar monto igual al precio', { op: 'decrease_amount', value: 1000 }],
    ])('%s: queda en 0 y la fila sale warning', async (_label, instruction) => {
      prisma.products.findMany.mockResolvedValue([product({ base_price: 1000 })]);
      const changes = { price_adjustments: { base_price: instruction } };
      const preview = await service.preview(dto([1], changes));
      expect(preview.items[0].status).toBe('warning');
      expect(preview.items[0].message).toContain(
        'El ajuste deja el precio base en 0.',
      );
      expect(preview.items[0].changes).toContainEqual({
        field: 'base_price',
        current: 1000,
        next: 0,
      });
      await service.apply(dto([1], changes));
      expect(productsService.update.mock.calls[0][1]).toEqual({ base_price: 0 });
    });

    // Review #1482 r3 P2-2: el apply manda a update() el valor en que basó el
    // ajuste, para que update() lo compare dentro de su transacción.
    it('apply: pasa como guardia el valor leído de cada campo ajustado', async () => {
      prisma.products.findMany.mockResolvedValue([
        product({ id: 1, cost_price: 600 }),
        product({ id: 2, cost_price: 500 }),
      ]);
      const changes = {
        price_adjustments: { cost_price: { op: 'increase_pct', value: 10 } },
      };
      await service.apply(dto([1, 2], changes));
      expect(productsService.update.mock.calls[0][1]).toEqual({ cost_price: 660 });
      expect(productsService.update.mock.calls[0][2]).toMatchObject({
        expected_values: { cost_price: 600 },
      });
      expect(productsService.update.mock.calls[1][2]).toMatchObject({
        expected_values: { cost_price: 500 },
      });
    });

    it('apply: si el precio cambió en medio, solo esa fila falla con el aviso claro', async () => {
      prisma.products.findMany.mockResolvedValue([
        product({ id: 1, cost_price: 600 }),
        product({ id: 2, cost_price: 500 }),
      ]);
      productsService.update.mockImplementation(async (id: number) => {
        if (id === 1) {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            'El precio de este producto cambió mientras se aplicaba el ajuste. Vuelve a previsualizar.',
          );
        }
        return { id, name: `P${id}` };
      });
      const changes = {
        price_adjustments: { cost_price: { op: 'increase_pct', value: 10 } },
      };
      const result = await service.apply(dto([1, 2], changes));
      expect(result.results[0]).toMatchObject({
        status: 'error',
        code: ErrorCodes.SYS_CONFLICT_001.code,
        message:
          'El precio de este producto cambió mientras se aplicaba el ajuste. Vuelve a previsualizar.',
      });
      expect(result.results[1]).toMatchObject({ status: 'ok' });
    });

    it('apply: «Fijar» sin ajuste relativo no manda guardia', async () => {
      prisma.products.findMany.mockResolvedValue([product()]);
      await service.apply(dto([1], { base_price: 1500 }));
      expect(productsService.update.mock.calls[0][2]).not.toHaveProperty(
        'expected_values',
      );
    });

    // Review #1482 r4 P3-3: ajustar el precio base o el de oferta guarda
    // también la oferta, que update() valida con lo que leyó antes.
    it('apply: con oferta activa, ajustar el precio base guarda también la oferta', async () => {
      prisma.products.findMany.mockResolvedValue([
        product({ is_on_sale: true, base_price: 1000, sale_price: 800 }),
      ]);
      const changes = {
        price_adjustments: { base_price: { op: 'increase_pct', value: 10 } },
      };
      await service.apply(dto([1], changes));
      expect(productsService.update.mock.calls[0][1]).toEqual({ base_price: 1100 });
      expect(productsService.update.mock.calls[0][2].expected_values).toEqual({
        base_price: 1000,
        is_on_sale: true,
        sale_price: 800,
      });
    });

    it('apply: sin oferta, ajustar el precio base solo guarda el precio y el estado de la oferta', async () => {
      prisma.products.findMany.mockResolvedValue([
        product({ is_on_sale: false, base_price: 1000, sale_price: 800 }),
      ]);
      const changes = {
        price_adjustments: { base_price: { op: 'increase_pct', value: 10 } },
      };
      await service.apply(dto([1], changes));
      expect(productsService.update.mock.calls[0][2].expected_values).toEqual({
        base_price: 1000,
        is_on_sale: false,
      });
    });

    it('apply: ajustar solo el costo no guarda la oferta', async () => {
      prisma.products.findMany.mockResolvedValue([
        product({ is_on_sale: true, base_price: 1000, sale_price: 800 }),
      ]);
      const changes = {
        price_adjustments: { cost_price: { op: 'increase_pct', value: 10 } },
      };
      await service.apply(dto([1], changes));
      expect(productsService.update.mock.calls[0][2].expected_values).toEqual({
        cost_price: 600,
        // El costo se calcula por la unidad en que se vende (QUI-1410).
        stock_uom_id: null,
        price_unit_quantity: null,
        pricing_type: null,
      });
    });

    // Review #1482 r4 P3-2: un porcentaje sobre un valor en 0 no cambia nada;
    // la fila lo avisa, y el apply (mismo plan) no escribe el campo.
    it.each([
      ['Subir %', { op: 'increase_pct', value: 10 }],
      ['Bajar %', { op: 'decrease_pct', value: 10 }],
    ])('%s sobre un valor en 0 avisa que no cambia', async (_label, instruction) => {
      prisma.products.findMany.mockResolvedValue([
        product({ is_on_sale: true, sale_price: 0 }),
      ]);
      const changes = { price_adjustments: { sale_price: instruction } };
      const preview = await service.preview(dto([1], changes));
      expect(preview.items[0].status).toBe('warning');
      expect(preview.items[0].message).toContain(
        'El precio de oferta está en 0: el ajuste porcentual no lo cambia.',
      );
      const result = await service.apply(dto([1], changes));
      expect(productsService.update).not.toHaveBeenCalled();
      expect(result.results[0]).toMatchObject({ status: 'ok' });
    });

    it('subir un monto sobre un valor en 0 no lleva el aviso porcentual', async () => {
      prisma.products.findMany.mockResolvedValue([product({ cost_price: 0 })]);
      const changes = {
        price_adjustments: { cost_price: { op: 'increase_amount', value: 50 } },
      };
      const preview = await service.preview(dto([1], changes));
      expect(preview.items[0].message ?? '').not.toContain('ajuste porcentual');
      await service.apply(dto([1], changes));
      expect(productsService.update.mock.calls[0][1]).toEqual({ cost_price: 50 });
    });

    // Review #1482 r2 P3-1: con desborde Y otro problema, preview y apply dan
    // el mismo código y texto (el del desborde).
    it('desborde + reservas activas: preview y apply reportan el desborde', async () => {
      prisma.products.findMany.mockResolvedValue([product({ profit_margin: 990 })]);
      prisma.stock_reservations.findMany.mockResolvedValue([{ product_id: 1 }]);
      // «Fijar» el base hace que la fila tenga algo que escribir, así que el
      // preview también evalúa reservas (PROD_HAS_RESERVATIONS_001).
      const changes = {
        base_price: 1500,
        price_adjustments: { profit_margin: { op: 'increase_amount', value: 50 } },
      };
      const preview = await service.preview(dto([1], changes));
      const result = await service.apply(dto([1], changes));
      expect(preview.items[0]).toMatchObject({
        status: 'error',
        code: ErrorCodes.PROD_VALIDATE_001.code,
      });
      expect(preview.items[0].message).toContain('supera el máximo permitido');
      expect(result.results[0]).toMatchObject({
        status: 'error',
        code: preview.items[0].code,
        message: preview.items[0].message,
      });
      expect(productsService.update).not.toHaveBeenCalled();
    });

    // Review #1482 r6 P3-1: apply() lanza `track_inventory` con variantes (y el
    // factor de compra derivado) ANTES del plan de ajustes; el preview, igual.
    it('desborde + track_inventory con variantes: preview y apply dan el texto de variantes', async () => {
      prisma.products.findMany.mockResolvedValue([product({ profit_margin: 990 })]);
      prisma.product_variants.findMany.mockResolvedValue([{ product_id: 1 }]);
      const changes = {
        track_inventory: false,
        price_adjustments: { profit_margin: { op: 'increase_amount', value: 50 } },
      };
      const preview = await service.preview(dto([1], changes));
      const result = await service.apply(dto([1], changes));
      expect(preview.items[0]).toMatchObject({
        status: 'error',
        code: ErrorCodes.PROD_VALIDATE_001.code,
      });
      expect(preview.items[0].message).not.toContain('supera el máximo permitido');
      expect(preview.items[0].message).toMatch(/variantes/i);
      expect(result.results[0]).toMatchObject({
        status: 'error',
        code: preview.items[0].code,
        message: preview.items[0].message,
      });
      expect(productsService.update).not.toHaveBeenCalled();
    });

    // Review #1482 r7 P3-1: con oferta inválida + `track_inventory` sobre un
    // producto con variantes, apply() lanza el bloqueo de variantes antes de
    // llamar a `update()` (que es quien valida la oferta). El preview, igual.
    it('oferta inválida + track_inventory con variantes: preview y apply dan el texto de variantes', async () => {
      prisma.products.findMany.mockResolvedValue([
        product({ is_on_sale: true, base_price: 1000, sale_price: 800 }),
      ]);
      prisma.product_variants.findMany.mockResolvedValue([{ product_id: 1 }]);
      const changes = {
        track_inventory: false,
        price_adjustments: { base_price: { op: 'decrease_pct', value: 30 } },
      };
      const preview = await service.preview(dto([1], changes));
      const result = await service.apply(dto([1], changes));
      expect(preview.items[0]).toMatchObject({
        status: 'error',
        code: ErrorCodes.PROD_VALIDATE_001.code,
      });
      expect(preview.items[0].message).toMatch(/variantes/i);
      expect(preview.items[0].message).not.toContain('precio de oferta');
      expect(result.results[0]).toMatchObject({
        status: 'error',
        code: preview.items[0].code,
        message: preview.items[0].message,
      });
      expect(productsService.update).not.toHaveBeenCalled();
    });

    // Review #1482 r6 P3-5: insumo puro (naturaleza `supply`). El preview
    // re-sanitiza el valor ajustado igual que `update()`: el precio de venta
    // queda neutralizado en 0 y el costo sí se ajusta.
    it('insumo (supply): el preview anuncia lo que update() persiste tras neutralizar', async () => {
      prisma.products.findMany.mockResolvedValue([
        product({
          usage_nature: 'supply',
          is_sellable: false,
          is_ingredient: true,
          base_price: 1000,
          cost_price: 600,
        }),
      ]);
      const changes = {
        price_adjustments: {
          base_price: { op: 'increase_pct', value: 10 },
          cost_price: { op: 'increase_pct', value: 10 },
        },
      };

      const preview = await service.preview(dto([1], changes));
      expect(preview.items[0].status).not.toBe('error');
      expect(preview.items[0].changes).toContainEqual({
        field: 'cost_price',
        current: 600,
        next: 660,
      });
      expect(preview.items[0].changes).toContainEqual({
        field: 'base_price',
        current: 1000,
        next: 0,
      });

      await service.apply(dto([1], changes));
      const payload = productsService.update.mock.calls[0][1];
      expect(payload).toMatchObject({ cost_price: 660, base_price: 1100 });
      // `update()` aplica la misma naturaleza: el base que persiste es 0, que
      // es lo que anunció el preview.
    });

    it('campo vacío (sin precio de oferta): no se ajusta, avisa y no llama a update()', async () => {
      prisma.products.findMany.mockResolvedValue([product({ sale_price: null })]);
      const changes = {
        price_adjustments: { sale_price: { op: 'increase_pct', value: 5 } },
      };
      const preview = await service.preview(dto([1], changes));
      expect(preview.items[0].status).toBe('warning');
      expect(preview.items[0].changes).toEqual([]);
      const result = await service.apply(dto([1], changes));
      expect(result.successful).toBe(1);
      expect(productsService.update).not.toHaveBeenCalled();
    });

    it('margen: +50 puntos sobre 30 deja 80; un resultado fuera del tope de la columna es error de fila', async () => {
      prisma.products.findMany.mockResolvedValue([
        product({ id: 1, profit_margin: 30 }),
        product({ id: 2, profit_margin: 990 }),
      ]);
      const changes = {
        price_adjustments: { profit_margin: { op: 'increase_amount', value: 50 } },
      };
      const preview = await service.preview(dto([1, 2], changes));
      expect(preview.items[0].changes).toContainEqual({
        field: 'profit_margin',
        current: 30,
        next: 80,
      });
      expect(preview.items[1]).toMatchObject({
        status: 'error',
        code: ErrorCodes.PROD_VALIDATE_001.code,
      });

      const result = await service.apply(dto([1, 2], changes));
      expect(result.successful).toBe(1);
      expect(result.failed).toBe(1);
      expect(productsService.update).toHaveBeenCalledTimes(1);
    });

    it('fijar y ajustar el mismo campo a la vez ⇒ 400; sin campos ⇒ 400', async () => {
      prisma.products.findMany.mockResolvedValue([product()]);
      await expect(
        service.preview(
          dto([1], {
            base_price: 2000,
            price_adjustments: { base_price: { op: 'increase_pct', value: 5 } },
          }),
        ),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.PROD_VALIDATE_001.code });
      await expect(
        service.apply(dto([1], { price_adjustments: {} })),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.PROD_VALIDATE_001.code });
    });

    it('«fijar» sigue igual que hoy: el valor absoluto viaja tal cual', async () => {
      prisma.products.findMany.mockResolvedValue([product({ base_price: 1000 })]);
      const preview = await service.preview(dto([1], { base_price: 1234.5 }));
      expect(preview.items[0].changes).toContainEqual({
        field: 'base_price',
        current: 1000,
        next: 1234.5,
      });
      await service.apply(dto([1], { base_price: 1234.5 }));
      expect(productsService.update.mock.calls[0][1]).toEqual({ base_price: 1234.5 });
    });

    it('ningún modo escribe inventory_movements ni toca Prisma directo en el preview', async () => {
      prisma.products.findMany.mockResolvedValue([product()]);
      prisma.categories.findMany.mockResolvedValue([
        { id: 1, name: 'Bebidas', state: 'active' },
      ]);
      await service.preview(
        dto([1], {
          category_action: { mode: 'replace', ids: [1] },
          brand_action: { mode: 'clear' },
          price_adjustments: { cost_price: { op: 'increase_pct', value: 3 } },
        }),
      );
      expectNoWrites();
    });

    // Regresión review #1482 (a): el preview valida la oferta igual que update().
    it('oferta activa: bajar el precio base por debajo de la oferta es error en el preview, igual que en el apply', async () => {
      prisma.products.findMany.mockResolvedValue([
        product({ is_on_sale: true, base_price: 1000, sale_price: 800 }),
      ]);
      const changes = {
        price_adjustments: { base_price: { op: 'decrease_pct', value: 30 } },
      };
      const preview = await service.preview(dto([1], changes));
      expect(preview.items[0]).toMatchObject({
        status: 'error',
        code: ErrorCodes.PROD_SALE_PRICE_001.code,
      });
      expect(preview.items[0].message).toContain('precio de oferta (800)');
      expect(preview.items[0].message).toContain('precio base (700)');
    });

    it('oferta activa: subir la oferta por encima del base o cortarla en 0 es error en el preview', async () => {
      prisma.products.findMany.mockResolvedValue([
        product({ id: 1, is_on_sale: true, base_price: 1000, sale_price: 800 }),
        product({ id: 2, is_on_sale: true, base_price: 1000, sale_price: 800 }),
      ]);
      const up = await service.preview(
        dto([1], {
          price_adjustments: { sale_price: { op: 'increase_amount', value: 500 } },
        }),
      );
      expect(up.items[0]).toMatchObject({
        status: 'error',
        code: ErrorCodes.PROD_SALE_PRICE_001.code,
      });
      const floor = await service.preview(
        dto([2], {
          price_adjustments: { sale_price: { op: 'decrease_amount', value: 900 } },
        }),
      );
      expect(floor.items[0]).toMatchObject({
        status: 'error',
        code: ErrorCodes.PROD_SALE_PRICE_001.code,
      });
    });

    it('sin oferta activa, bajar el base no se bloquea por la oferta', async () => {
      prisma.products.findMany.mockResolvedValue([
        product({ is_on_sale: false, base_price: 1000, sale_price: 800 }),
      ]);
      const preview = await service.preview(
        dto([1], {
          price_adjustments: { base_price: { op: 'decrease_pct', value: 30 } },
        }),
      );
      expect(preview.items[0].status).toBe('ok');
    });

    // Regresión review #1482 (c).
    it('el DTO rechaza un ajuste enviado como array', async () => {
      const bad = plainToInstance(BulkEditProductsDto, {
        ids: [1],
        changes: { price_adjustments: { base_price: [] } },
      });
      expect((await validate(bad)).length).toBeGreaterThan(0);
      for (const field of ['cost_price', 'sale_price', 'profit_margin']) {
        const other = plainToInstance(BulkEditProductsDto, {
          ids: [1],
          changes: { price_adjustments: { [field]: [] } },
        });
        expect((await validate(other)).length).toBeGreaterThan(0);
      }
    });

    // Regresión review #1482 (d) / P2-2: archivado + desborde ⇒ mismo código.
    it('producto archivado con desborde: preview y apply dan PROD_ARCHIVED_001', async () => {
      prisma.products.findMany.mockResolvedValue([
        product({ state: ProductState.ARCHIVED, profit_margin: 990 }),
      ]);
      productsService.update.mockRejectedValue(
        new VendixHttpException(
          ErrorCodes.PROD_ARCHIVED_001,
        ),
      );
      const changes = {
        price_adjustments: { profit_margin: { op: 'increase_amount', value: 50 } },
      };
      const preview = await service.preview(dto([1], changes));
      expect(preview.items[0].code).toBe(ErrorCodes.PROD_ARCHIVED_001.code);
      const result = await service.apply(dto([1], changes));
      expect(result.results[0]).toMatchObject({
        status: 'error',
        code: ErrorCodes.PROD_ARCHIVED_001.code,
      });
    });

    // P2-2: fila sin cambio efectivo con reservas activas ⇒ ok en ambos.
    it('reservas activas y nada que escribir: preview y apply dejan la fila ok', async () => {
      prisma.products.findMany.mockResolvedValue([product({ brand_id: null })]);
      prisma.stock_reservations.findMany.mockResolvedValue([{ product_id: 1 }]);
      const changes = { brand_action: { mode: 'clear' } };
      const preview = await service.preview(dto([1], changes));
      expect(preview.items[0].status).toBe('ok');
      const result = await service.apply(dto([1], changes));
      expect(result.results[0].status).toBe('ok');
      expect(productsService.update).not.toHaveBeenCalled();
    });

    // QUI-575 (decisión 24A): las reservas solo congelan el inventario.
    it('reservas activas y un cambio que no toca el inventario: el preview deja la fila ok', async () => {
      prisma.products.findMany.mockResolvedValue([product({ brand_id: 4 })]);
      prisma.brands.findMany.mockResolvedValue([{ id: 4, name: 'Roa' }]);
      prisma.stock_reservations.findMany.mockResolvedValue([{ product_id: 1 }]);
      const preview = await service.preview(
        dto([1], { brand_action: { mode: 'clear' } }),
      );
      expect(preview.items[0].status).toBe('ok');
    });

    // P3-2: un ajuste que no cambia el valor no escribe el campo.
    it('−20 % sobre precio 0 no llama a update()', async () => {
      prisma.products.findMany.mockResolvedValue([product({ base_price: 0 })]);
      const result = await service.apply(
        dto([1], {
          price_adjustments: { base_price: { op: 'decrease_pct', value: 20 } },
        }),
      );
      expect(result.results[0].status).toBe('ok');
      expect(productsService.update).not.toHaveBeenCalled();
    });

    it('el DTO rechaza operación desconocida, valor 0 y redondeo negativo', async () => {
      const make = (adj: Record<string, unknown>) =>
        plainToInstance(BulkEditProductsDto, {
          ids: [1],
          changes: { price_adjustments: { base_price: adj } },
        });
      expect((await validate(make({ op: 'multiply', value: 2 }))).length).toBeGreaterThan(0);
      expect((await validate(make({ op: 'increase_pct', value: 0 }))).length).toBeGreaterThan(0);
      expect(
        (await validate(make({ op: 'increase_pct', value: 5, round_to: -1 }))).length,
      ).toBeGreaterThan(0);
      expect(
        await validate(make({ op: 'decrease_amount', value: 100, round_to: 50 })),
      ).toHaveLength(0);
    });
  });
});
