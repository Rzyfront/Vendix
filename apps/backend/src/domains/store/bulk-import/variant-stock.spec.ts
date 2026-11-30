import { RequestContextService } from '@common/context/request-context.service';
import { BulkColumnMapperService } from './services/bulk-column-mapper.service';
import { BulkImportSessionService } from './services/bulk-import-session.service';
import { BulkImportService } from './services/bulk-import.service';
import { ProductsBulkImportHandler } from './handlers/products-bulk-import.handler';
import { ProductsBulkService } from '../products/products-bulk.service';

/**
 * F7 "precio y stock por variante": the stock each variant declares in the
 * file is loaded on that variant (initial load, with ack, only when it had
 * no stock), never multiplied nor moved to the parent. The legacy CSV import
 * keeps ignoring variant stock.
 *
 * The world is in memory: `createAdjustment` writes the `stock_levels` row
 * the real service would write, so assertions read stock rows, not calls.
 */

type StockRow = {
  product_id: number;
  product_variant_id: number | null;
  location_id: number;
  quantity_on_hand: number;
};

const LOCATION_ID = 9;
const PRODUCTS_APPLY = 'store/bulk-import/products/apply';
const CTX = {
  store_id: 10,
  organization_id: 1,
  user_id: 42,
  permissions: ['store:products:create'],
};

function runWithContext<T>(fn: () => Promise<T>): Promise<T> {
  return RequestContextService.asyncLocalStorage.run(CTX as any, fn);
}

function createMockRedis() {
  const store = new Map<string, string>();
  return {
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string, ...args: any[]) => {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, v);
      return 'OK';
    }),
    del: jest.fn(async (k: string) => {
      store.delete(k);
      return 1;
    }),
    eval: jest.fn(
      async (script: string, _keys: number, key: string, token: string) => {
        if (store.get(key) !== token) return 0;
        if (script.includes("'del'")) store.delete(key);
        return 1;
      },
    ),
  };
}

function matchesVariant(
  value: number | null,
  filter: number | null | { in: number[] } | undefined,
): boolean {
  if (filter === undefined) return true;
  if (filter === null) return value === null;
  if (typeof filter === 'object') return value !== null && filter.in.includes(value);
  return value === filter;
}

function createWorld() {
  const stock: StockRow[] = [];
  const products: Array<{
    id: number;
    sku: string;
    name: string;
    state: string;
    track_inventory: boolean;
    product_type: string;
    base_price: number;
  }> = [];
  const variants: Array<{ id: number; product_id: number; sku: string }> = [];
  let nextProductId = 500;
  let nextVariantId = 900;

  const findStock = (where: any) =>
    stock.filter(
      (r) =>
        (where?.product_id === undefined || r.product_id === where.product_id) &&
        (where?.location_id === undefined ||
          r.location_id === where.location_id) &&
        matchesVariant(r.product_variant_id, where?.product_variant_id),
    );

  const prisma = {
    products: {
      findMany: jest.fn(async () => products.map((p) => ({ ...p }))),
      findFirst: jest.fn(async ({ where }: any) => {
        const found = products.find(
          (p) =>
            (where?.id === undefined || p.id === where.id) &&
            (where?.sku === undefined || p.sku === where.sku) &&
            (where?.state === undefined ||
              (typeof where.state === 'string'
                ? p.state === where.state
                : p.state !== where.state.not)),
        );
        return found ? { ...found } : null;
      }),
    },
    product_variants: {
      findMany: jest.fn(async ({ where }: any = {}) =>
        variants
          .filter(
            (v) =>
              where?.product_id === undefined ||
              v.product_id === where.product_id,
          )
          .map((v) => ({ ...v })),
      ),
    },
    product_price_tier_assignments: {
      count: jest.fn(async () => 0),
      findMany: jest.fn(async () => []),
    },
    stock_levels: {
      findMany: jest.fn(async ({ where }: any = {}) =>
        findStock(where).map((r) => ({ ...r })),
      ),
      findFirst: jest.fn(async ({ where }: any = {}) => {
        const found = findStock(where)[0];
        return found ? { ...found } : null;
      }),
    },
    units_of_measure: { findMany: jest.fn(async () => []) },
    brands: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
    },
    categories: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
    },
  };

  const productsService = {
    create: jest.fn(async (dto: any) => {
      const id = nextProductId++;
      products.push({
        id,
        sku: dto.sku,
        name: dto.name,
        state: 'active',
        track_inventory: dto.track_inventory ?? true,
        product_type: dto.product_type ?? 'physical',
        base_price: Number(dto.base_price ?? 0),
      });
      for (const v of dto.variants ?? []) {
        variants.push({ id: nextVariantId++, product_id: id, sku: v.sku });
      }
      return { id, name: dto.name, sku: dto.sku };
    }),
    update: jest.fn(async (id: number, dto: any) => ({ id, ...dto })),
    createVariant: jest.fn(async (productId: number, dto: any) => {
      const id = nextVariantId++;
      variants.push({ id, product_id: productId, sku: dto.sku });
      return { id, ...dto };
    }),
    updateVariant: jest.fn(async (id: number, dto: any) => ({ id, ...dto })),
  };

  /** Same effect the real initial_load has on stock: the absolute quantity. */
  const adjustments = {
    createAdjustment: jest.fn(async (dto: any, _options?: unknown) => {
      const variantId = dto.product_variant_id ?? null;
      const row = stock.find(
        (r) =>
          r.product_id === dto.product_id &&
          r.product_variant_id === variantId &&
          r.location_id === dto.location_id,
      );
      if (dto.type === 'initial_load' && Number(row?.quantity_on_hand ?? 0) !== 0) {
        throw new Error('initial_load requires current stock 0');
      }
      if (row) row.quantity_on_hand = dto.quantity_after;
      else {
        stock.push({
          product_id: dto.product_id,
          product_variant_id: variantId,
          location_id: dto.location_id,
          quantity_on_hand: dto.quantity_after,
        });
      }
      return { adjustment_type: dto.type };
    }),
  };

  const locations = {
    getDefaultLocation: jest.fn(async () => ({ id: LOCATION_ID })),
  };

  const productsBulk = new ProductsBulkService(
    prisma as any,
    productsService as any,
    { validateStoreAccess: jest.fn() } as any,
    {} as any,
    adjustments as any,
    locations as any,
  );

  const mapper = new BulkColumnMapperService();
  const bulkImport = new BulkImportService(
    mapper,
    new BulkImportSessionService(createMockRedis() as any),
    { read: jest.fn() } as any,
    {
      describeFile: jest.fn(),
      trackSessionPage: jest.fn().mockResolvedValue(undefined),
    } as any,
  );
  bulkImport.registerHandler(
    new ProductsBulkImportHandler(prisma as any, productsBulk, mapper),
  );

  return {
    stock,
    products,
    variants,
    prisma,
    productsService,
    adjustments,
    locations,
    productsBulk,
    bulkImport,
  };
}

/** Parent row + S/M/L rows linked by "SKU Padre". */
const SML_ROWS = (parentQty = '') => [
  {
    Nombre: 'Camiseta Básica',
    Codigo: 'CAM',
    'SKU Padre': '',
    Talla: '',
    Precio: '40000',
    Cantidad: parentQty,
  },
  { Nombre: '', Codigo: 'CAM-S', 'SKU Padre': 'CAM', Talla: 'S', Precio: '40000', Cantidad: '30' },
  { Nombre: '', Codigo: 'CAM-M', 'SKU Padre': 'CAM', Talla: 'M', Precio: '40000', Cantidad: '20' },
  { Nombre: '', Codigo: 'CAM-L', 'SKU Padre': 'CAM', Talla: 'L', Precio: '40000', Cantidad: '10' },
];

const USER = { id: 42, store_id: 10, organization_id: 1 };

/** Handler-shaped payload for a parent with S/M/L variants and their stock. */
function smlPayload(): Record<string, any> {
  return {
    name: 'Camiseta Básica',
    sku: 'CAM',
    base_price: 40000,
    variants: [
      { sku: 'CAM-S', name: 'Camiseta Básica S', attributes: { Talla: 'S' }, stock_quantity: 30 },
      { sku: 'CAM-M', name: 'Camiseta Básica M', attributes: { Talla: 'M' }, stock_quantity: 20 },
      { sku: 'CAM-L', name: 'Camiseta Básica L', attributes: { Talla: 'L' }, stock_quantity: 10 },
    ],
  };
}

function stockBySku(world: ReturnType<typeof createWorld>) {
  return Object.fromEntries(
    world.stock.map((r) => [
      r.product_variant_id === null
        ? `parent:${r.product_id}`
        : world.variants.find((v) => v.id === r.product_variant_id)!.sku,
      r.quantity_on_hand,
    ]),
  );
}

describe('Bulk import F7: stock por variante', () => {
  it('variantes S/M/L con 30/20/10 dejan tres stock_levels distintos con esas cantidades y ninguno (ni 90) en el padre', async () => {
    const world = createWorld();
    await runWithContext(async () => {
      const dry = await world.bulkImport.dryRun('products', {
        rows: SML_ROWS(),
      });
      expect(dry.status).toBe('ready');
      expect(dry.initial_load_requires_ack).toBe(true);
      expect(dry.variants_summary).toMatchObject({
        parent_count: 1,
        variant_count: 3,
        variants_with_stock: 3,
        variant_stock_units: 60,
        parent_stock_ignored_rows: [],
      });

      const applied = await world.bulkImport.apply('products', PRODUCTS_APPLY, {
        session_id: dry.session_id,
        initial_load_ack: true,
      });

      expect(applied.created).toBe(1);
      expect(applied.failed).toBe(0);
      expect(world.stock).toHaveLength(3);
      expect(stockBySku(world)).toEqual({ 'CAM-S': 30, 'CAM-M': 20, 'CAM-L': 10 });
      const variantIds = world.stock.map((r) => r.product_variant_id);
      expect(new Set(variantIds).size).toBe(3);
      expect(variantIds).not.toContain(null);
      for (const row of world.stock) {
        expect(row.product_id).toBe(500);
        expect(row.location_id).toBe(LOCATION_ID);
      }
      expect(world.locations.getDefaultLocation).toHaveBeenCalledTimes(1);
      for (const [dto, options] of world.adjustments.createAdjustment.mock.calls) {
        expect(dto).toMatchObject({ product_id: 500, type: 'initial_load' });
        expect(options).toEqual({ approvedByUserId: 42 });
      }

      // Variant stock never reaches ProductsService (it would bypass the
      // initial load circuit): it only enters through the adjustment.
      const [createDto] = world.productsService.create.mock.calls[0];
      expect(createDto).not.toHaveProperty('stock_quantity');
      for (const v of createDto.variants) {
        expect(v).not.toHaveProperty('stock_quantity');
      }

      // The report says how many variants got stock.
      expect(applied.results[0].variant_stock?.loaded).toHaveLength(3);
      expect(applied.variant_stock).toEqual({
        loaded_variants: 3,
        loaded_units: 60,
        not_loaded_variants: 0,
        not_loaded_by_reason: {},
      });
      const status = await world.bulkImport.getSessionStatus(dry.session_id);
      expect(status.variant_stock).toEqual(applied.variant_stock);
    });
  });

  it('variante con stock y sin ack: no se escribe stock y cada variante queda advertida', async () => {
    const world = createWorld();
    await runWithContext(async () => {
      // Session: the dry-run asks for the ack and apply refuses without it.
      const dry = await world.bulkImport.dryRun('products', { rows: SML_ROWS() });
      await expect(
        world.bulkImport.apply('products', PRODUCTS_APPLY, {
          session_id: dry.session_id,
        }),
      ).rejects.toMatchObject({ errorCode: 'PROD_BULK_INITIAL_LOAD_ACK_001' });
      expect(world.productsService.create).not.toHaveBeenCalled();

      // Service: without initialLoad the product is saved, stock is not.
      const result = await world.productsBulk.uploadProducts(
        { products: [smlPayload() as any] },
        USER,
        { initialLoad: false, allowVariantStock: true },
      );
      expect(result.successful).toBe(1);
      expect(world.stock).toHaveLength(0);
      expect(world.adjustments.createAdjustment).not.toHaveBeenCalled();
      expect(world.locations.getDefaultLocation).not.toHaveBeenCalled();
      const item = result.results[0];
      expect(item.variant_stock?.loaded).toEqual([]);
      expect(item.variant_stock?.not_loaded.map((v) => [v.sku, v.quantity, v.code])).toEqual([
        ['CAM-S', 30, 'VARIANT_STOCK_NO_ACK'],
        ['CAM-M', 20, 'VARIANT_STOCK_NO_ACK'],
        ['CAM-L', 10, 'VARIANT_STOCK_NO_ACK'],
      ]);
      expect(item.message).toContain('Advertencia');
      expect(item.message).toContain('initial_load_ack');
    });
  });

  it('variante que ya tenía stock: no se sobrescribe, se advierte y las demás sí se cargan', async () => {
    const world = createWorld();
    world.products.push({
      id: 500,
      sku: 'CAM',
      name: 'Camiseta Básica',
      state: 'active',
      track_inventory: true,
      product_type: 'physical',
      base_price: 40000,
    });
    world.variants.push(
      { id: 901, product_id: 500, sku: 'CAM-S' },
      { id: 902, product_id: 500, sku: 'CAM-M' },
      { id: 903, product_id: 500, sku: 'CAM-L' },
    );
    world.stock.push({
      product_id: 500,
      product_variant_id: 901,
      location_id: LOCATION_ID,
      quantity_on_hand: 7,
    });

    await runWithContext(async () => {
      const first = await world.productsBulk.uploadProducts(
        { products: [smlPayload() as any] },
        USER,
        { initialLoad: true, allowVariantStock: true },
      );
      expect(first.successful).toBe(1);
      expect(stockBySku(world)).toEqual({ 'CAM-S': 7, 'CAM-M': 20, 'CAM-L': 10 });
      const item = first.results[0];
      expect(item.action).toBe('update');
      expect(item.variant_stock?.loaded.map((v) => [v.sku, v.variant_id, v.quantity])).toEqual([
        ['CAM-M', 902, 20],
        ['CAM-L', 903, 10],
      ]);
      expect(item.variant_stock?.not_loaded).toEqual([
        expect.objectContaining({
          sku: 'CAM-S',
          quantity: 30,
          code: 'VARIANT_STOCK_NOT_OVERWRITTEN',
          quantity_on_hand: 7,
        }),
      ]);
      expect(item.message).toContain('Advertencia');
      expect(world.adjustments.createAdjustment).toHaveBeenCalledTimes(2);

      // Same file again (retry): nothing is overwritten, nothing is added.
      world.adjustments.createAdjustment.mockClear();
      const again = await world.productsBulk.uploadProducts(
        { products: [smlPayload() as any] },
        USER,
        { initialLoad: true, allowVariantStock: true },
      );
      expect(world.adjustments.createAdjustment).not.toHaveBeenCalled();
      expect(stockBySku(world)).toEqual({ 'CAM-S': 7, 'CAM-M': 20, 'CAM-L': 10 });
      expect(again.results[0].variant_stock?.not_loaded.map((v) => v.code)).toEqual([
        'VARIANT_STOCK_NOT_OVERWRITTEN',
        'VARIANT_STOCK_NOT_OVERWRITTEN',
        'VARIANT_STOCK_NOT_OVERWRITTEN',
      ]);
    });
  });

  it('padre con variantes y stock en el padre: el del padre se ignora con warning y nunca se reparte ni se multiplica', async () => {
    const world = createWorld();
    await runWithContext(async () => {
      // Explicit parent row with 90 + variant rows 30/20/10.
      const dry = await world.bulkImport.dryRun('products', {
        rows: SML_ROWS('90'),
      });
      const parentRow = dry.rows.find((r) => r.data.sku === 'CAM')!;
      expect(parentRow.data.stock_quantity).toBeUndefined();
      expect(
        parentRow.issues.find((i) => i.code === 'PARENT_STOCK_IGNORED_WITH_VARIANTS'),
      ).toMatchObject({ severity: 'warning', row: 1 });
      expect(dry.variants_summary?.parent_stock_ignored_rows).toEqual([1]);
      expect(dry.variants_summary?.variant_stock_units).toBe(60);

      await world.bulkImport.apply('products', PRODUCTS_APPLY, {
        session_id: dry.session_id,
        initial_load_ack: true,
      });
      expect(stockBySku(world)).toEqual({ 'CAM-S': 30, 'CAM-M': 20, 'CAM-L': 10 });

      // Column expansion (Talla "S; M; L", Cantidad 5): the 5 is the parent's,
      // it is not copied to each size (that loaded 15 before).
      const expanded = await world.bulkImport.dryRun('products', {
        rows: [{ Nombre: 'Buzo', Codigo: 'BUZO', Talla: 'S; M; L', Precio: '85000', Cantidad: '5' }],
      });
      const buzo = expanded.rows[0];
      expect((buzo.data.variants as any[]).map((v) => v.stock_quantity)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(buzo.data.stock_quantity).toBeUndefined();
      expect(buzo.issues.map((i) => i.code)).toContain('PARENT_STOCK_IGNORED_WITH_VARIANTS');
      expect(expanded.variants_summary?.variants_with_stock).toBe(0);
      expect(expanded.initial_load_requires_ack).toBe(false);
      world.adjustments.createAdjustment.mockClear();
      await world.bulkImport.apply('products', PRODUCTS_APPLY, {
        session_id: expanded.session_id,
      });
      expect(world.adjustments.createAdjustment).not.toHaveBeenCalled();
      expect(world.stock.filter((r) => r.product_id !== 500)).toEqual([]);
    });
  });

  it('import legacy (sin allowVariantStock): el stock de variante se sigue ignorando', async () => {
    const world = createWorld();
    await runWithContext(async () => {
      const result = await world.productsBulk.uploadProducts(
        { products: [smlPayload() as any] },
        USER,
        { initialLoad: true },
      );
      expect(result.successful).toBe(1);
      expect(world.stock).toHaveLength(0);
      expect(world.adjustments.createAdjustment).not.toHaveBeenCalled();
      expect(world.locations.getDefaultLocation).not.toHaveBeenCalled();
      expect(result.results[0].variant_stock).toBeUndefined();
      const [createDto] = world.productsService.create.mock.calls[0];
      for (const v of createDto.variants) {
        expect(v).not.toHaveProperty('stock_quantity');
      }
    });

    // Its strip keeps reporting variant stock as ignored.
    const payload = smlPayload();
    const ignored = (world.productsBulk as any).stripCatalogOnlyIgnoredFields(payload);
    expect(ignored).toContain('variants.stock_quantity');
    expect(payload.variants.every((v: any) => v.stock_quantity === undefined)).toBe(true);
  });
});
