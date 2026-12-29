import {
  InventoryAnalyticsService,
  MOVEMENT_EXPORT_HARD_LIMIT,
  MOVEMENT_EXPORT_TRUNCATION_NOTICE,
  resolveMovementReference,
  toMovementExportSheetRows,
} from './inventory-analytics.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from 'src/common/errors';

// Use REAL query-extension registration/scoping without a Prisma pool/DB.
jest.mock('../../../../prisma/base/base-prisma.service', () => ({
  BasePrismaService: class {
    protected baseClient = { $extends: () => ({}) };
  },
}));

/**
 * Mock shape for StorePrismaService. Only the delegates touched by
 * InventoryAnalyticsService (in the paths exercised here) are declared;
 * everything else is `any` so the service constructor accepts it.
 */
type MockStorePrismaService = {
  products: { findMany: jest.Mock };
  store_settings: { findFirst: jest.Mock };
  inventory_movements: { findMany: jest.Mock; count: jest.Mock };
  supplier_products: { findMany: jest.Mock };
  $queryRaw: jest.Mock;
  withoutScope: jest.Mock;
} & Partial<StorePrismaService>;

/** Builds `count` product rows for the stock-levels reader. */
function buildProducts(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    name: `Producto ${i + 1}`,
    sku: `SKU-${i + 1}`,
    product_images: [],
    stock_quantity: i, // varied so statuses differ
    cost_price: 10,
    min_stock_level: 0,
    max_stock_level: 1000,
    reorder_point: 5,
  }));
}

/** Product fields the stock-row fixture translates (QUI-1086). */
type StockSource = {
  id: number;
  store_id?: number;
  state?: string;
  stock_quantity?: number | null;
  cost_price?: number | string | null;
};

/**
 * QUI-1086: Info de Stock and Stock Bajo read quantities and values from
 * stock_levels (+ cost layers), never from products.stock_quantity/cost_price.
 * This fixture turns the legacy product fixtures into ONE stock row per
 * product (location 1 of the product's store) with that quantity and that
 * unit cost recorded, so the historical scenarios keep their meaning.
 * A `null` quantity means "no stock row at all".
 */
function stockRowsFromProducts(products: readonly StockSource[]) {
  return products
    .filter((p) => p.stock_quantity !== null && p.stock_quantity !== undefined)
    .map((p) => ({
      location_id: 1,
      product_id: p.id,
      product_variant_id: null,
      quantity_on_hand: Number(p.stock_quantity),
      quantity_reserved: 0,
      cost_per_unit:
        p.cost_price === null || p.cost_price === undefined
          ? null
          : Number(p.cost_price),
      inventory_locations: { id: 1, name: 'Bodega 1', store_id: p.store_id ?? 1 },
      products: { state: p.state ?? 'active' },
    }));
}

describe('InventoryAnalyticsService', () => {
  let service: InventoryAnalyticsService;
  let costingMethodResolver: { resolveCostingMethod: jest.Mock };
  let prisma: MockStorePrismaService;
  /** stock_levels rows behind withoutScope() (see stockRowsFromProducts). */
  let stockDataset: ReturnType<typeof stockRowsFromProducts>;
  let stockLevelsFindMany: jest.Mock;

  /** Backs the stock snapshot with the legacy product fixtures. */
  function useStockOf(products: readonly StockSource[]) {
    stockDataset = stockRowsFromProducts(products);
  }

  /** Same products for the catalog read and the stock snapshot. */
  function mockProducts<T extends StockSource>(products: readonly T[]) {
    prisma.products.findMany.mockResolvedValue(products);
    useStockOf(products);
  }

  beforeEach(() => {
    jest.clearAllMocks();

    prisma = {
      products: { findMany: jest.fn() },
      // resolveStoreTimezone / loadMergedSettings read store_settings.findFirst;
      // null -> DEFAULT_STORE_TIMEZONE ('America/Bogota') + default settings.
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      inventory_movements: { findMany: jest.fn(), count: jest.fn() },
      supplier_products: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn().mockResolvedValue([]),
      withoutScope: jest.fn(),
    } as MockStorePrismaService;

    // Store-filtered stock_levels read (the real one goes through
    // withoutScope() with an explicit inventory_locations store filter).
    stockDataset = [];
    stockLevelsFindMany = jest.fn((args: any) =>
      Promise.resolve(
        stockDataset.filter(
          (row) =>
            row.inventory_locations.store_id ===
              args?.where?.inventory_locations?.store_id &&
            (args?.where?.products?.state === undefined ||
              row.products.state === args.where.products.state),
        ),
      ),
    );
    prisma.withoutScope.mockReturnValue({
      $queryRaw: jest.fn().mockResolvedValue([]),
      stock_levels: { findMany: stockLevelsFindMany },
      inventory_cost_layers: { findMany: jest.fn().mockResolvedValue([]) },
    });

    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: 1,
      organization_id: 1,
      is_super_admin: false,
      is_owner: false,
    } as any);

    costingMethodResolver = {
      resolveCostingMethod: jest.fn().mockResolvedValue('weighted_average'),
    };
    service = new InventoryAnalyticsService(
      prisma as any,
      {} as any,
      costingMethodResolver as any,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // ==================== DATA-COMPLETE-7 ====================

  describe('getStockLevelsForExport (DATA-COMPLETE-7)', () => {
    it('returns the COMPLETE array (not a {data,meta} envelope) even past 100 rows, ignoring page/limit', async () => {
      prisma.products.findMany.mockResolvedValue(buildProducts(150));
      useStockOf(buildProducts(150));

      // The frontend sends page+limit; the export reader must ignore them and
      // return every row instead of a paginated envelope or a 100-row cap.
      const result = await service.getStockLevelsForExport({
        page: 1,
        limit: 50,
      } as any);

      expect(Array.isArray(result)).toBe(true);
      expect(result).toHaveLength(150);
      // It is a flat array, NOT the paginated envelope that broke the export.
      expect((result as any).data).toBeUndefined();
      expect((result as any).meta).toBeUndefined();
      // Row carries raw numeric fields (no pre-formatting).
      expect(typeof result[0].total_value).toBe('number');
      expect(result[0]).toHaveProperty('product_id');
    });

    it('honors the status filter but still returns a flat array', async () => {
      prisma.products.findMany.mockResolvedValue(buildProducts(150));
      useStockOf(buildProducts(150));

      const result = await service.getStockLevelsForExport({
        status: 'out_of_stock',
      } as any);

      expect(Array.isArray(result)).toBe(true);
      // Only the single stock_quantity === 0 product qualifies.
      expect(result.every((r) => r.status === 'out_of_stock')).toBe(true);
      expect(result).toHaveLength(1);
    });

    it('regression: getStockLevels(page+limit) returns the {data,meta} envelope that broke the CSV export', async () => {
      prisma.products.findMany.mockResolvedValue(buildProducts(150));
      useStockOf(buildProducts(150));

      const paged = await service.getStockLevels({
        page: 1,
        limit: 50,
      } as any);

      // This is the exact shape whose `.length` was undefined downstream.
      expect(Array.isArray(paged)).toBe(false);
      expect((paged as any).data).toHaveLength(50);
      expect((paged as any).meta.pagination.total).toBe(150);
    });
  });

  // ==================== QUI-545: STOCK BAJO / PUNTOS DE REORDEN ====================

  describe('getLowStockForExport (QUI-545)', () => {
    it('returns ONLY products where stock_quantity <= reorder_point, with stock_value_at_risk = qty * cost_price rounded to 2 decimals', async () => {
      mockProducts([
        {
          id: 1,
          name: 'Coca-Cola 350ml',
          sku: 'CC350',
          product_images: [],
          stock_quantity: 2,
          cost_price: 1500,
          min_stock_level: 5,
          reorder_point: 10,
        },
        {
          id: 2,
          name: 'Galletas Festival',
          sku: 'GAL-FES',
          product_images: [{ image_url: 'https://cdn/festival.jpg' }],
          stock_quantity: 50, // > reorder_point, debe excluirse
          cost_price: 800,
          min_stock_level: 5,
          reorder_point: 10,
        },
        {
          id: 3,
          name: 'Chocorramo',
          sku: 'CHOCO',
          product_images: [],
          stock_quantity: 0, // out_of_stock
          cost_price: 2000,
          min_stock_level: 3,
          reorder_point: 5,
        },
      ] as any);

      const rows = await service.getLowStockForExport({} as any);

      // 2 de 3 productos (el segundo está sobre el reorder_point).
      expect(rows).toHaveLength(2);
      // Coca-Cola: stock 2 * cost 1500 = 3000.00
      const coca = rows.find((r) => r.product_id === 1);
      expect(coca).toBeDefined();
      expect(coca!.stock_quantity).toBe(2);
      expect(coca!.reorder_point).toBe(10);
      expect(coca!.min_stock_level).toBe(5);
      expect(coca!.status).toBe('low_stock');
      expect(coca!.stock_value_at_risk).toBe(3000);
      // Chocorramo: stock 0 → out_of_stock, value 0.
      const choco = rows.find((r) => r.product_id === 3);
      expect(choco).toBeDefined();
      expect(choco!.stock_quantity).toBe(0);
      expect(choco!.status).toBe('out_of_stock');
      expect(choco!.stock_value_at_risk).toBe(0);
      // Galletas Festival NO debe estar en el resultado.
      expect(rows.find((r) => r.product_id === 2)).toBeUndefined();
    });

    it('returns a flat array (not the {data,meta} envelope that getLowStockAlerts produces with page+limit)', async () => {
      mockProducts([]);
      const rows = await service.getLowStockForExport({} as any);
      expect(Array.isArray(rows)).toBe(true);
      expect((rows as any).data).toBeUndefined();
      expect((rows as any).meta).toBeUndefined();
    });

    it('handles cost_price = 0 (free product) and null cost_price without throwing, returning stock_value_at_risk = 0', async () => {
      // Edge case: productos con costo 0 o sin costo registrado (por ejemplo,
      // muestras gratis o ítems sin precio de compra todavía). El cálculo
      // `qty * cost` debe tolerarlo sin NaN ni excepciones, y reportar
      // `stock_value_at_risk = 0` para que el reporte no muestre $NaN o rompa
      // la suma del footer.
      mockProducts([
        {
          id: 4,
          name: 'Muestra Gratis',
          sku: 'SAMPLE-1',
          product_images: [],
          stock_quantity: 1,
          cost_price: 0, // costo cero explícito
          min_stock_level: 1,
          reorder_point: 2,
        },
        {
          id: 5,
          name: 'Sin Costo Registrado',
          sku: 'NULL-COST',
          product_images: [],
          stock_quantity: 1,
          cost_price: null, // sin costo
          min_stock_level: 1,
          reorder_point: 2,
        },
      ] as any);

      const rows = await service.getLowStockForExport({} as any);

      expect(rows).toHaveLength(2);
      const free = rows.find((r) => r.product_id === 4);
      expect(free).toBeDefined();
      expect(free!.stock_value_at_risk).toBe(0);
      expect(Number.isNaN(free!.stock_value_at_risk)).toBe(false);
      expect(free!.status).toBe('low_stock');
      const noCost = rows.find((r) => r.product_id === 5);
      expect(noCost).toBeDefined();
      expect(noCost!.stock_value_at_risk).toBe(0);
      expect(Number.isNaN(noCost!.stock_value_at_risk)).toBe(false);
    });
  });

  // ==================== RAW DATES ====================

  describe('getMovementsForExport (raw values)', () => {
    it('returns created_at as a RAW Date (no toISOString/split) and raw field keys (no Spanish headers, no presentation fallbacks)', async () => {
      const rawInstant = new Date('2026-07-15T23:30:00.000Z');
      prisma.inventory_movements.findMany.mockResolvedValue([
        {
          id: 7,
          created_at: rawInstant,
          product_id: 3,
          products: { name: 'Café', sku: 'CF-1' },
          from_location: null,
          to_location: { name: 'Bodega' },
          users: { username: 'ana' },
          movement_type: 'stock_in',
          quantity: 12,
          reason: 'compra',
          source_order_type: 'purchase',
          source_order_id: 99,
        },
      ]);

      const { rows, truncated } = await service.getMovementsForExport({
        date_from: '2026-07-01',
        date_to: '2026-07-31',
      } as any);

      expect(truncated).toBe(false);
      expect(rows).toHaveLength(1);
      const row = rows[0];

      // Date is the raw instant, NOT a formatted 'YYYY-MM-DD' string.
      expect(row.created_at).toBeInstanceOf(Date);
      expect(row.created_at).toBe(rawInstant);

      // Raw English field keys — no Spanish header keys leaked as data keys.
      expect(row).not.toHaveProperty('Fecha');
      expect(row).not.toHaveProperty('Producto');
      expect(row).not.toHaveProperty('Cantidad');

      // Raw values: missing relations are null, not '-'/'Desconocido'.
      expect(row.product_name).toBe('Café');
      expect(row.sku).toBe('CF-1');
      expect(row.movement_type).toBe('stock_in');
      expect(row.quantity).toBe(12);
      expect(row.from_location).toBeNull();
      expect(row.to_location).toBe('Bodega');
      expect(row.user_name).toBe('ana');
      expect(row.reason).toBe('compra');
      expect(row.reference_id).toBe('99');
      expect(row.reference_type).toBe('purchase');
    });

    it('keeps created_at null when the movement has no timestamp (raw passthrough)', async () => {
      prisma.inventory_movements.findMany.mockResolvedValue([
        {
          id: 8,
          created_at: null,
          product_id: 4,
          products: null,
          from_location: null,
          to_location: null,
          users: null,
          movement_type: 'adjustment',
          quantity: 1,
          reason: null,
          source_order_type: null,
          source_order_id: null,
        },
      ]);

      const { rows } = await service.getMovementsForExport({
        date_from: '2026-07-01',
        date_to: '2026-07-31',
      } as any);

      expect(rows[0].created_at).toBeNull();
      expect(rows[0].product_name).toBeNull();
      expect(rows[0].reference_id).toBeNull();
      expect(rows[0].reference_type).toBeNull();
    });
  });

  // ==================== QUI-618: movements log ====================

  describe('movements log (QUI-618)', () => {
    /** A raw movement as the DB returns it with MOVEMENT_LOG_INCLUDE. */
    function movement(id: number, overrides: Record<string, unknown> = {}) {
      return {
        id,
        created_at: new Date('2026-07-15T01:00:00.000Z'),
        product_id: 3,
        products: { name: 'Café', sku: 'CF-1' },
        from_location: null,
        to_location: { name: 'Bodega Norte' },
        users: { username: 'ana' },
        movement_type: 'stock_in',
        quantity: 5,
        reason: null,
        source_order_type: null,
        source_order_id: null,
        source_module: null,
        ...overrides,
      };
    }

    /**
     * In-memory movements table for the cursor-paged export: newest first
     * (descending id), honouring `take` and `cursor` + `skip`.
     */
    function serveTable(total: number) {
      const ids = Array.from({ length: total }, (_, i) => total - i);
      prisma.inventory_movements.findMany.mockImplementation(
        async (args: { take: number; cursor?: { id: number }; skip?: number }) => {
          const from = args.cursor
            ? ids.indexOf(args.cursor.id) + (args.skip ?? 0)
            : 0;
          return ids.slice(from, from + args.take).map((id) => movement(id));
        },
      );
    }

    const range = { date_from: '2026-07-01', date_to: '2026-07-31' };

    it('filters the table by location in DB with the summary/trends predicate (from OR to), next to the store scope', async () => {
      prisma.inventory_movements.count.mockResolvedValue(1);
      prisma.inventory_movements.findMany.mockResolvedValue([movement(1)]);

      await service.getStockMovements({
        ...range,
        location_id: 12,
        page: 1,
        limit: 25,
      } as any);

      const expectedLocation = {
        AND: [{ OR: [{ from_location_id: 12 }, { to_location_id: 12 }] }],
      };
      const expectedStore = {
        OR: [
          { products: { store_id: 1 } },
          { from_location: { store_id: 1 } },
          { to_location: { store_id: 1 } },
        ],
      };
      const countWhere = prisma.inventory_movements.count.mock.calls[0][0].where;
      const listWhere = prisma.inventory_movements.findMany.mock.calls[0][0].where;
      for (const where of [countWhere, listWhere]) {
        expect(where).toMatchObject(expectedLocation);
        expect(where).toMatchObject(expectedStore);
        expect(where.created_at.gte).toBeInstanceOf(Date);
      }
    });

    it('does not add a location predicate when no location is requested (previous behaviour)', async () => {
      prisma.inventory_movements.findMany.mockResolvedValue([movement(1)]);

      await service.getStockMovements({ ...range, movement_type: 'sale' } as any);

      const where = prisma.inventory_movements.findMany.mock.calls[0][0].where;
      expect(where).not.toHaveProperty('AND');
      expect(where.movement_type).toBe('sale');
    });

    it('opens the window at 00:00 Bogotá (05:00Z) and closes it at 23:59:59.999 Bogotá', async () => {
      prisma.inventory_movements.findMany.mockResolvedValue([]);

      await service.getStockMovements({
        date_from: '2026-07-01',
        date_to: '2026-07-01',
      } as any);

      const where = prisma.inventory_movements.findMany.mock.calls[0][0].where;
      // A 23:00 Bogotá movement (04:00Z on the 2nd) is inside day 1, a
      // 00:30 Bogotá movement (05:30Z) too.
      expect(where.created_at.gte.toISOString()).toBe('2026-07-01T05:00:00.000Z');
      expect(where.created_at.lte.toISOString()).toBe('2026-07-02T04:59:59.999Z');
    });

    it('emits null instead of presentation fallbacks and the raw ISO instant', async () => {
      prisma.inventory_movements.findMany.mockResolvedValue([
        movement(1, { products: null, users: null, to_location: null }),
      ]);

      const result = await service.getStockMovements(range as any);
      const [row] = result.data;

      expect(row.product_name).toBeNull();
      expect(row.sku).toBeNull();
      expect(row.user_name).toBeNull();
      expect(row.to_location).toBeNull();
      expect(row.date).toBe('2026-07-15T01:00:00.000Z');
    });

    it('resolves the reference with its origin kind', async () => {
      prisma.inventory_movements.findMany.mockResolvedValue([
        movement(1, { source_order_type: 'purchase', source_order_id: 45 }),
        movement(2, { source_order_type: 'transfer', source_order_id: 7 }),
        movement(3, { source_order_type: null, source_order_id: 88 }),
        movement(4, { source_module: 'pop_purchase' }),
      ]);

      const { data } = await service.getStockMovements(range as any);

      expect(data.map((r) => [r.reference_type, r.reference_id])).toEqual([
        ['purchase', '45'],
        ['transfer', '7'],
        [null, '88'],
        [null, null],
      ]);
      expect(data[3].source_module).toBe('pop_purchase');
    });

    it('resolveMovementReference never invents an id', () => {
      expect(
        resolveMovementReference({
          source_order_type: 'return',
          source_order_id: null,
          source_module: '',
        }),
      ).toEqual({
        reference_id: null,
        reference_type: 'return',
        source_module: null,
      });
    });

    it('non-paginated: cuts at the default 100 rows and says so with meta.truncated', async () => {
      prisma.inventory_movements.findMany.mockResolvedValue(
        Array.from({ length: 101 }, (_, i) => movement(200 - i)),
      );

      const result = await service.getStockMovements(range as any);

      expect(prisma.inventory_movements.findMany.mock.calls[0][0].take).toBe(101);
      expect(result.data).toHaveLength(100);
      expect(result.meta).toEqual({ limit: 100, truncated: true });
    });

    it('non-paginated: exactly the limit is not truncated', async () => {
      prisma.inventory_movements.findMany.mockResolvedValue(
        Array.from({ length: 30 }, (_, i) => movement(100 - i)),
      );

      const result = await service.getStockMovements({ ...range, limit: 30 } as any);

      expect(result.data).toHaveLength(30);
      expect(result.meta).toEqual({ limit: 30, truncated: false });
    });

    it('paginated: keeps the COUNT-based pagination envelope', async () => {
      prisma.inventory_movements.count.mockResolvedValue(51);
      prisma.inventory_movements.findMany.mockResolvedValue([movement(1)]);

      const result = await service.getStockMovements({
        ...range,
        page: 3,
        limit: 25,
      } as any);

      expect(result.meta).toEqual({
        pagination: { total: 51, page: 3, limit: 25, total_pages: 3 },
      });
      const args = prisma.inventory_movements.findMany.mock.calls[0][0];
      expect(args.skip).toBe(50);
      expect(args.take).toBe(25);
    });

    it('export: pages by cursor and flags truncated when rows exist past the ceiling', async () => {
      serveTable(MOVEMENT_EXPORT_HARD_LIMIT + 1);

      const { rows, truncated } = await service.getMovementsForExport({
        ...range,
        location_id: 12,
      } as any);

      expect(truncated).toBe(true);
      expect(rows).toHaveLength(MOVEMENT_EXPORT_HARD_LIMIT);
      // No row repeated across batches, newest first.
      expect(new Set(rows.map((r) => r.id)).size).toBe(MOVEMENT_EXPORT_HARD_LIMIT);
      expect(rows[0].id).toBe(MOVEMENT_EXPORT_HARD_LIMIT + 1);
      // Every batch carries the same filter as the screen.
      for (const [args] of prisma.inventory_movements.findMany.mock.calls) {
        expect(args.where).toMatchObject({
          AND: [{ OR: [{ from_location_id: 12 }, { to_location_id: 12 }] }],
        });
      }
    });

    it('export: exactly the ceiling is complete, not truncated', async () => {
      serveTable(MOVEMENT_EXPORT_HARD_LIMIT);

      const { rows, truncated } = await service.getMovementsForExport(range as any);

      expect(truncated).toBe(false);
      expect(rows).toHaveLength(MOVEMENT_EXPORT_HARD_LIMIT);
    });

    it('export: a small window is one batch and not truncated', async () => {
      serveTable(3);

      const { rows, truncated } = await service.getMovementsForExport(range as any);

      expect(truncated).toBe(false);
      expect(rows.map((r) => r.id)).toEqual([3, 2, 1]);
      expect(prisma.inventory_movements.findMany).toHaveBeenCalledTimes(1);
    });

    it('export sheet rows: reference kind as its label and a closing AVISO row when truncated', () => {
      const base = {
        id: 1,
        created_at: new Date('2026-07-15T01:00:00.000Z'),
        product_id: 3,
        product_name: 'Café',
        sku: null,
        movement_type: 'stock_in' as const,
        quantity: 5,
        unit: '',
        from_location: null,
        to_location: 'Bodega',
        user_name: null,
        reason: null,
        reference_id: '45',
        reference_type: 'purchase' as const,
      };

      const complete = toMovementExportSheetRows({ rows: [base], truncated: false });
      expect(complete).toHaveLength(1);
      expect(complete[0].reference_type).toBe('Orden de Compra');

      const cut = toMovementExportSheetRows({ rows: [base], truncated: true });
      expect(cut).toHaveLength(2);
      expect(cut[1]).toEqual({ product_name: MOVEMENT_EXPORT_TRUNCATION_NOTICE });
    });
  });

  // ==================== DATA-SCOPE-1 ====================

  describe('getInventorySummary (QUI-616: one stock_levels snapshot)', () => {
    /** Stock row as returned by the valuation reader's stock_levels.findMany. */
    function stockRow(row: {
      product_id: number;
      location_id?: number;
      product_variant_id?: number | null;
      quantity_on_hand: number;
      cost_per_unit?: number | null;
    }) {
      const locationId = row.location_id ?? 1;
      return {
        location_id: locationId,
        product_id: row.product_id,
        product_variant_id: row.product_variant_id ?? null,
        quantity_on_hand: row.quantity_on_hand,
        cost_per_unit: row.cost_per_unit ?? null,
        inventory_locations: {
          id: locationId,
          name: `Bodega ${locationId}`,
          store_id: 1,
        },
        products: { cost_price: 999 },
        product_variants: null,
      };
    }

    /** Tracked product of the current store (scoped client). */
    function trackedProduct(id: number, reorder_point = 5) {
      // stock_quantity is the DENORMALIZED total; it is deliberately wrong here
      // so any count derived from it fails the assertions.
      return { id, stock_quantity: 777, min_stock_level: 0, reorder_point };
    }

    /**
     * Wires the readers the snapshot walks: stock_levels + cost layers through
     * withoutScope() (store filter explicit), plus an org-wide products spy
     * that must never be used.
     */
    function mockSnapshot(options: {
      products: ReturnType<typeof trackedProduct>[];
      stockLevels: ReturnType<typeof stockRow>[];
      layers?: Array<{
        product_id: number;
        product_variant_id: number | null;
        location_id: number;
        quantity_remaining: number;
        unit_cost: number;
        purchase_order_id?: number | null;
      }>;
    }) {
      prisma.products.findMany.mockResolvedValue(options.products);
      const stockLevelsFindMany = jest
        .fn()
        .mockResolvedValue(options.stockLevels);
      const costLayersFindMany = jest
        .fn()
        .mockResolvedValue(options.layers ?? []);
      const snapshotsFindMany = jest.fn().mockResolvedValue([]);
      const orgProductsFindMany = jest.fn().mockResolvedValue([]);
      prisma.withoutScope.mockReturnValue({
        stock_levels: { findMany: stockLevelsFindMany },
        inventory_cost_layers: { findMany: costLayersFindMany },
        inventory_valuation_snapshots: { findMany: snapshotsFindMany },
        products: { findMany: orgProductsFindMany },
      });
      return {
        stockLevelsFindMany,
        costLayersFindMany,
        snapshotsFindMany,
        orgProductsFindMany,
      };
    }

    it('regression: total_stock_value, units and cost coverage are IDENTICAL to Valoración for the same store', async () => {
      costingMethodResolver.resolveCostingMethod.mockResolvedValue('fifo');
      mockSnapshot({
        products: [trackedProduct(1), trackedProduct(2), trackedProduct(3)],
        stockLevels: [
          // 5 units costed by layers: 5 x 10 = 50.
          stockRow({ product_id: 1, quantity_on_hand: 5, cost_per_unit: 99 }),
          // No layer, unit cost recorded: 3 x 4 = 12.
          stockRow({ product_id: 2, quantity_on_hand: 3, cost_per_unit: 4 }),
          // No layer, no unit cost: enters at 0 and is flagged.
          stockRow({ product_id: 3, quantity_on_hand: 2 }),
        ],
        layers: [
          {
            product_id: 1,
            product_variant_id: null,
            location_id: 1,
            quantity_remaining: 5,
            unit_cost: 10,
          },
        ],
      });

      const summary = await service.getInventorySummary({} as any);
      const valuation = await service.getInventoryValuation({} as any);

      expect(summary.total_stock_value).toBe(62);
      expect(summary.total_stock_value).toBe(valuation.totals.total_value);
      expect(summary.total_quantity_on_hand).toBe(10);
      expect(summary.total_quantity_on_hand).toBe(
        valuation.totals.total_quantity,
      );
      expect(summary.coverage).toEqual(valuation.coverage);
      expect(summary.coverage).toEqual({
        units_total: 10,
        units_without_cost: 2,
        coverage_ratio: 0.8,
        is_authoritative: false,
      });
      // One SKU (product 3) has stock that entered the value at 0.
      expect(summary.skus_without_cost_layer).toBe(1);
    });

    it('regression: Valoración rows per warehouse are unchanged by the shared reader (value, unauditable units, average cost, share)', async () => {
      costingMethodResolver.resolveCostingMethod.mockResolvedValue('fifo');
      mockSnapshot({
        products: [trackedProduct(1), trackedProduct(2), trackedProduct(3)],
        stockLevels: [
          // Bodega 1: 5 units costed by layers (5 x 10 = 50) ...
          stockRow({ product_id: 1, location_id: 1, quantity_on_hand: 5, cost_per_unit: 99 }),
          // ... plus 2 units with no layer and no unit cost: value 0, unauditable.
          stockRow({ product_id: 3, location_id: 1, quantity_on_hand: 2 }),
          // Bodega 2: no layer, unit cost recorded: 3 x 4 = 12.
          stockRow({ product_id: 2, location_id: 2, quantity_on_hand: 3, cost_per_unit: 4 }),
        ],
        layers: [
          {
            product_id: 1,
            product_variant_id: null,
            location_id: 1,
            quantity_remaining: 5,
            unit_cost: 10,
          },
        ],
      });

      const valuation = await service.getInventoryValuation({} as any);

      // Same shape and figures the pre-QUI-616 inline aggregation produced,
      // sorted by value (desc).
      expect(valuation.rows).toEqual([
        {
          location_id: 1,
          location_name: 'Bodega 1',
          total_quantity: 7,
          total_value: 50,
          unauditable_quantity: 2,
          average_cost: 50 / 7,
          percentage_of_total: (50 / 62) * 100,
        },
        {
          location_id: 2,
          location_name: 'Bodega 2',
          total_quantity: 3,
          total_value: 12,
          unauditable_quantity: 0,
          average_cost: 4,
          percentage_of_total: (12 / 62) * 100,
        },
      ]);
      expect(valuation.totals).toEqual({
        total_quantity: 10,
        total_value: 62,
        average_cost: 6.2,
        total_locations: 2,
      });
    });

    it.each([
      ['weighted_average', 102_000],
      ['fifo', 2_000 + 100 * 1_009.901],
    ])(
      'QUI-1497 (%s): units without a layer still count after a transfer creates the first one',
      async (method, expected) => {
        costingMethodResolver.resolveCostingMethod.mockResolvedValue(method);
        mockSnapshot({
          products: [trackedProduct(1)],
          stockLevels: [
            stockRow({ product_id: 1, quantity_on_hand: 101, cost_per_unit: 1_009.901 }),
          ],
          layers: [
            {
              product_id: 1,
              product_variant_id: null,
              location_id: 1,
              quantity_remaining: 1,
              unit_cost: 2_000,
            },
          ],
        });

        const summary = await service.getInventorySummary({} as any);
        const valuation = await service.getInventoryValuation({} as any);

        expect(valuation.totals.total_value).toBeCloseTo(expected, 1);
        expect(summary.total_stock_value).toBe(valuation.totals.total_value);
        expect(costingMethodResolver.resolveCostingMethod).toHaveBeenCalledWith(1, 1);
      },
    );

    it('QUI-1497: a $0 layer warns about its units unless a purchase brought them at $0', async () => {
      costingMethodResolver.resolveCostingMethod.mockResolvedValue('fifo');
      const layer = { product_variant_id: null, location_id: 1, unit_cost: 0 };
      mockSnapshot({
        products: [trackedProduct(1), trackedProduct(2)],
        stockLevels: [
          stockRow({ product_id: 1, quantity_on_hand: 100, cost_per_unit: 2_000 }),
          stockRow({ product_id: 2, quantity_on_hand: 5, cost_per_unit: 2_000 }),
        ],
        layers: [
          { ...layer, product_id: 1, quantity_remaining: 100, purchase_order_id: null },
          { ...layer, product_id: 2, quantity_remaining: 5, purchase_order_id: 77 },
        ],
      });

      const { totals, coverage } = await service.getInventoryValuation({} as any);

      expect(totals.total_value).toBe(0);
      expect(coverage.units_without_cost).toBe(100);
    });

    it('a product with no reorder_point nor min_stock_level is classified with the store settings threshold', async () => {
      prisma.store_settings.findFirst.mockResolvedValue({
        settings: { inventory: { low_stock_threshold: 4 } },
      });
      mockSnapshot({
        // reorder_point 0 and min_stock_level 0 -> fall back to settings (4).
        products: [trackedProduct(1, 0), trackedProduct(2, 0)],
        stockLevels: [
          stockRow({ product_id: 1, quantity_on_hand: 4, cost_per_unit: 1 }),
          // 5 > 4: in stock (with the default threshold of 10 it would be low).
          stockRow({ product_id: 2, quantity_on_hand: 5, cost_per_unit: 1 }),
        ],
      });

      const summary = await service.getInventorySummary({} as any);

      expect(summary.total_sku_count).toBe(2);
      expect(summary.low_stock_count).toBe(1);
      expect(summary.out_of_stock_count).toBe(0);
      expect(summary.low_stock_percentage).toBe(50);
    });

    it('an untracked product with stock enters the value and units, never the SKU counts nor skus_without_cost_layer', async () => {
      mockSnapshot({
        // Only tracked products form the SKU universe (8 and 9 are untracked).
        products: [trackedProduct(1), trackedProduct(2)],
        stockLevels: [
          stockRow({ product_id: 1, quantity_on_hand: 20, cost_per_unit: 1 }),
          // Tracked, no cost: one SKU without cost.
          stockRow({ product_id: 2, quantity_on_hand: 3 }),
          // Untracked with cost: 6 x 2 = 12 in the value.
          stockRow({ product_id: 9, quantity_on_hand: 6, cost_per_unit: 2 }),
          // Untracked without cost: in the uncosted units, not a SKU.
          stockRow({ product_id: 8, quantity_on_hand: 4 }),
        ],
      });

      const summary = await service.getInventorySummary({} as any);
      const valuation = await service.getInventoryValuation({} as any);

      expect(summary.total_sku_count).toBe(2);
      expect(summary.out_of_stock_count).toBe(0);
      expect(summary.low_stock_count).toBe(1);
      expect(summary.total_quantity_on_hand).toBe(33);
      expect(summary.total_stock_value).toBe(32);
      expect(summary.total_stock_value).toBe(valuation.totals.total_value);
      expect(summary.coverage.units_without_cost).toBe(7);
      expect(summary.skus_without_cost_layer).toBe(1);
    });

    it('starts the independent reads together instead of one after another', async () => {
      const { costLayersFindMany } = mockSnapshot({
        products: [trackedProduct(1)],
        stockLevels: [],
      });
      let releaseStock!: (rows: unknown[]) => void;
      const stockLevelsFindMany = jest.fn(
        () => new Promise((resolve) => (releaseStock = resolve)),
      );
      prisma.withoutScope.mockReturnValue({
        stock_levels: { findMany: stockLevelsFindMany },
        inventory_cost_layers: { findMany: costLayersFindMany },
      });

      const pending = service.getInventorySummary({} as any);
      await new Promise((resolve) => setImmediate(resolve));

      // stock_levels has not answered yet, and every other read already ran.
      expect(costLayersFindMany).toHaveBeenCalledTimes(1);
      expect(prisma.products.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.store_settings.findFirst).toHaveBeenCalledTimes(2);

      releaseStock([
        stockRow({ product_id: 1, quantity_on_hand: 4, cost_per_unit: 1 }),
      ]);
      const summary = await pending;
      expect(summary.total_quantity_on_hand).toBe(4);
    });

    it('counts and percentages come from the SAME stock_levels universe, never products.stock_quantity', async () => {
      mockSnapshot({
        products: [
          trackedProduct(1),
          trackedProduct(2),
          trackedProduct(3),
          trackedProduct(4),
        ],
        stockLevels: [
          stockRow({ product_id: 1, quantity_on_hand: 0, cost_per_unit: 1 }),
          stockRow({ product_id: 2, quantity_on_hand: 3, cost_per_unit: 1 }),
          stockRow({ product_id: 3, quantity_on_hand: 50, cost_per_unit: 1 }),
          stockRow({ product_id: 4, quantity_on_hand: 5, cost_per_unit: 1 }),
        ],
      });

      const summary = await service.getInventorySummary({} as any);

      expect(summary.total_sku_count).toBe(4);
      expect(summary.out_of_stock_count).toBe(1);
      expect(summary.low_stock_count).toBe(2);
      expect(summary.out_of_stock_percentage).toBe(25);
      expect(summary.low_stock_percentage).toBe(50);
      // Units on hand are the same rows the counts were classified on (58),
      // not the denormalized 4 x 777.
      expect(summary.total_quantity_on_hand).toBe(58);
      expect(summary.total_stock_value).toBe(58);
      expect(summary.skus_without_cost_layer).toBe(0);
      expect(summary.coverage.is_authoritative).toBe(true);
    });

    it('a product in two warehouses (one empty) and with two variants is ONE SKU, not out of stock', async () => {
      mockSnapshot({
        products: [trackedProduct(1), trackedProduct(2, 3)],
        stockLevels: [
          // Product 1: warehouse 1 empty, warehouse 2 has 30.
          stockRow({ product_id: 1, location_id: 1, quantity_on_hand: 0, cost_per_unit: 2 }),
          stockRow({ product_id: 1, location_id: 2, quantity_on_hand: 30, cost_per_unit: 2 }),
          // Product 2: variant 21 sold out, variant 22 has 20 (summed: 20 > 3).
          stockRow({ product_id: 2, product_variant_id: 21, quantity_on_hand: 0, cost_per_unit: 2 }),
          stockRow({ product_id: 2, product_variant_id: 22, location_id: 2, quantity_on_hand: 20, cost_per_unit: 2 }),
        ],
      });

      const summary = await service.getInventorySummary({} as any);

      expect(summary.total_sku_count).toBe(2);
      expect(summary.out_of_stock_count).toBe(0);
      expect(summary.low_stock_count).toBe(0);
      expect(summary.out_of_stock_percentage).toBe(0);
      expect(summary.total_quantity_on_hand).toBe(50);
    });

    it('a tracked product with NO stock record in the store counts as out of stock', async () => {
      mockSnapshot({
        products: [trackedProduct(1), trackedProduct(2)],
        stockLevels: [
          stockRow({ product_id: 1, quantity_on_hand: 20, cost_per_unit: 1 }),
        ],
      });

      const summary = await service.getInventorySummary({} as any);

      expect(summary.total_sku_count).toBe(2);
      expect(summary.out_of_stock_count).toBe(1);
      expect(summary.out_of_stock_percentage).toBe(50);
      expect(summary.low_stock_count).toBe(0);
    });

    it('QUI-553: reads stock_levels and cost layers of the CURRENT store only, and the product universe from the scoped client', async () => {
      const { stockLevelsFindMany, costLayersFindMany, orgProductsFindMany } =
        mockSnapshot({
          products: [trackedProduct(1)],
          stockLevels: [
            stockRow({ product_id: 1, location_id: 7, quantity_on_hand: 4, cost_per_unit: 1 }),
          ],
        });

      await service.getInventorySummary({ location_id: 7 } as any);

      const stockWhere = stockLevelsFindMany.mock.calls[0][0].where;
      expect(stockWhere.inventory_locations).toEqual({
        organization_id: 1,
        store_id: 1,
      });
      expect(stockWhere.location_id).toBe(7);
      expect(stockWhere.products).toEqual({ state: 'active' });
      // Only the location is joined; catalog cost_price is never read (QUI-619).
      expect(stockLevelsFindMany.mock.calls[0][0].include).toEqual({
        inventory_locations: { select: { id: true, name: true, store_id: true } },
      });
      const layerWhere = costLayersFindMany.mock.calls[0][0].where;
      expect(layerWhere.inventory_locations).toEqual({
        organization_id: 1,
        store_id: 1,
      });
      expect(layerWhere.location_id).toBe(7);

      expect(orgProductsFindMany).not.toHaveBeenCalled();
      expect(prisma.products.findMany).toHaveBeenCalledTimes(1);
      const productWhere = prisma.products.findMany.mock.calls[0][0].where;
      expect(productWhere.stores).toBeUndefined();
      expect(productWhere.state).toBe('active');
      expect(productWhere.track_inventory).toBe(true);
    });

    it('is a snapshot of the present: emits as_of + store timezone and ignores the date window and as_of', async () => {
      const { stockLevelsFindMany, snapshotsFindMany } = mockSnapshot({
        products: [trackedProduct(1)],
        stockLevels: [
          stockRow({ product_id: 1, quantity_on_hand: 4, cost_per_unit: 1 }),
        ],
      });

      const before = Date.now();
      const summary = await service.getInventorySummary({
        start_date: '2025-01-01',
        end_date: '2025-01-31',
        as_of: '2025-01-31',
      } as any);
      const after = Date.now();

      const asOf = new Date(summary.as_of).getTime();
      expect(asOf).toBeGreaterThanOrEqual(before);
      expect(asOf).toBeLessThanOrEqual(after);
      expect(summary.timezone).toBe('America/Bogota');
      // The historical snapshot reader is never used by the summary.
      expect(snapshotsFindMany).not.toHaveBeenCalled();
      expect(stockLevelsFindMany).toHaveBeenCalledTimes(1);
      expect(summary.total_quantity_on_hand).toBe(4);
    });

    it('QUI-553: rejects with a typed store-context error when there is no store in context, instead of consolidating the organization', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        organization_id: 1,
        store_id: undefined,
        is_super_admin: false,
        is_owner: false,
      } as any);

      await expect(service.getInventorySummary({} as any)).rejects.toBeInstanceOf(
        VendixHttpException,
      );
      expect(prisma.products.findMany).not.toHaveBeenCalled();
      expect(prisma.withoutScope).not.toHaveBeenCalled();
    });
  });

  describe('getInventoryValuation (QUI-553: store-only locations)', () => {
    /** Wires withoutScope() with the two readers the valuation walks. */
    function mockValuationClient() {
      const stockLevelsFindMany = jest.fn().mockResolvedValue([]);
      const costLayersFindMany = jest.fn().mockResolvedValue([]);
      prisma.withoutScope.mockReturnValue({
        stock_levels: { findMany: stockLevelsFindMany },
        inventory_cost_layers: { findMany: costLayersFindMany },
      });
      return { stockLevelsFindMany, costLayersFindMany };
    }

    it('restricts stock_levels AND cost layers to the current store, so org-level locations (store_id NULL) are excluded', async () => {
      const { stockLevelsFindMany, costLayersFindMany } = mockValuationClient();

      await service.getInventoryValuation({} as any);

      expect(stockLevelsFindMany.mock.calls[0][0].where.inventory_locations).toEqual(
        { organization_id: 1, store_id: 1 },
      );
      expect(costLayersFindMany.mock.calls[0][0].where.inventory_locations).toEqual(
        { organization_id: 1, store_id: 1 },
      );
    });

    it('carries the store filter into the historical (as_of) snapshot read', async () => {
      const snapshotsFindMany = jest.fn().mockResolvedValue([]);
      prisma.withoutScope.mockReturnValue({
        inventory_valuation_snapshots: { findMany: snapshotsFindMany },
      });

      await service.getInventoryValuation({ as_of: '2026-07-01' } as any);

      expect(snapshotsFindMany.mock.calls[0][0].where.store_id).toBe(1);
      expect(snapshotsFindMany.mock.calls[0][0].where.organization_id).toBe(1);
    });

    it('rejects with a typed store-context error when there is no store in context', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        organization_id: 1,
        store_id: undefined,
        is_super_admin: false,
        is_owner: false,
      } as any);
      mockValuationClient();

      await expect(
        service.getInventoryValuation({} as any),
      ).rejects.toBeInstanceOf(VendixHttpException);
      expect(prisma.withoutScope).not.toHaveBeenCalled();
    });
  });

  // ==================== QUI-550: GET-INVENTORY-BY-SUPPLIER-FOR-EXPORT ====================

  // ==================== QUI-550: INVENTORY BY SUPPLIER REPORT ====================

  describe('Inventory by Supplier Report (QUI-550)', () => {
    const sampleLinks = [
      {
        supplier_id: 10,
        product_id: 1,
        cost_per_unit: 1500,
        is_preferred: true,
        suppliers: {
          id: 10,
          name: 'Distribuidora Andina',
          code: 'AND',
          tax_id: '900123456',
          verification_digit: '1',
        },
        products: {
          id: 1,
          name: 'Producto A',
          sku: 'SKU-A',
          stock_quantity: 100,
          cost_price: 1500,
        },
      },
      {
        supplier_id: 10,
        product_id: 2,
        cost_per_unit: 800,
        is_preferred: true,
        suppliers: {
          id: 10,
          name: 'Distribuidora Andina',
          code: 'AND',
          tax_id: '900123456',
          verification_digit: '1',
        },
        products: {
          id: 2,
          name: 'Producto B',
          sku: 'SKU-B',
          stock_quantity: 50,
          cost_price: 800,
        },
      },
      {
        supplier_id: 20,
        product_id: 3,
        cost_per_unit: 2000,
        is_preferred: true,
        suppliers: {
          id: 20,
          name: 'Post Colombiano SA',
          code: 'COL',
          tax_id: null,
          verification_digit: null,
        },
        products: {
          id: 3,
          name: 'Producto C',
          sku: 'SKU-C',
          stock_quantity: 200,
          cost_price: 2000,
        },
      },
    ];

    describe('getInventoryBySupplier (preview / pagination)', () => {
      it('returns paginated data with calculated fields, document formatting and aggregated totals', async () => {
        prisma.supplier_products.findMany.mockResolvedValue(sampleLinks as any);

        const result = await service.getInventoryBySupplier({
          page: 1,
          limit: 10,
        } as any);

        expect(result).toBeDefined();
        expect(result.data).toHaveLength(2);

        // First item sorted by total_stock_value descending: Post Colombiano (400000)
        const col = result.data.find((r) => r.supplier_id === 20);
        expect(col).toBeDefined();
        expect(col!.supplier_name).toBe('Post Colombiano SA');
        expect(col!.supplier_document).toBe('COL'); // Fallback to code when tax_id is null
        expect(col!.product_count).toBe(1);
        expect(col!.total_units_on_hand).toBe(200);
        expect(col!.total_units_reserved).toBe(0);
        expect(col!.total_units_available).toBe(200);
        expect(col!.total_stock_value).toBe(400000);
        expect(col!.avg_unit_cost).toBe(2000);
        expect(col!.top_product_name).toBe('Producto C');

        // Second item: Distribuidora Andina (190000)
        const andina = result.data.find((r) => r.supplier_id === 10);
        expect(andina).toBeDefined();
        expect(andina!.supplier_name).toBe('Distribuidora Andina');
        expect(andina!.supplier_document).toBe('900123456-1'); // Formatted tax_id + verification_digit
        expect(andina!.product_count).toBe(2);
        expect(andina!.total_units_on_hand).toBe(150);
        expect(andina!.total_units_reserved).toBe(0);
        expect(andina!.total_units_available).toBe(150);
        // total_stock_value = (100 * 1500) + (50 * 800) = 150000 + 40000 = 190000
        expect(andina!.total_stock_value).toBe(190000);
        // avg_unit_cost = 190000 / 150 = 1266.67
        expect(andina!.avg_unit_cost).toBe(1266.67);
        // Top product: Producto A (value 150000 vs 40000)
        expect(andina!.top_product_name).toBe('Producto A');

        // Metadata and global totals
        expect(result.meta.pagination.total).toBe(2);
        expect(result.meta.pagination.page).toBe(1);
        expect(result.meta.pagination.limit).toBe(10);
        expect(result.meta.totals.product_count).toBe(3);
        expect(result.meta.totals.total_units_on_hand).toBe(350);
        expect(result.meta.totals.total_units_available).toBe(350);
        expect(result.meta.totals.total_stock_value).toBe(590000);
      });

      it('filters rows by search term across supplier name and document', async () => {
        prisma.supplier_products.findMany.mockResolvedValue(sampleLinks as any);

        const result = await service.getInventoryBySupplier({
          search: 'Andina',
        } as any);

        expect(result.data).toHaveLength(1);
        expect(result.data[0].supplier_name).toBe('Distribuidora Andina');
        expect(result.meta.totals.total_stock_value).toBe(190000);
      });

      it('paginates correctly when limit is smaller than total rows', async () => {
        prisma.supplier_products.findMany.mockResolvedValue(sampleLinks as any);

        const result = await service.getInventoryBySupplier({
          page: 2,
          limit: 1,
        } as any);

        expect(result.data).toHaveLength(1);
        expect(result.meta.pagination.page).toBe(2);
        expect(result.meta.pagination.limit).toBe(1);
        expect(result.meta.pagination.total).toBe(2);
        expect(result.meta.pagination.totalPages).toBe(2);
        expect(result.meta.pagination.hasNextPage).toBe(false);
        expect(result.meta.pagination.hasPreviousPage).toBe(true);
      });

      it('returns empty dataset with zero totals when no products are found', async () => {
        prisma.supplier_products.findMany.mockResolvedValue([]);

        const result = await service.getInventoryBySupplier({} as any);

        expect(result.data).toEqual([]);
        expect(result.meta.pagination.total).toBe(0);
        expect(result.meta.totals).toEqual({
          product_count: 0,
          total_units_on_hand: 0,
          total_units_reserved: 0,
          total_units_available: 0,
          total_stock_value: 0,
        });
      });

      it('resolves supplier from purchase orders when supplier_products is empty', async () => {
        prisma.supplier_products.findMany.mockResolvedValue([]);

        const mockWithoutScope = {
          $queryRaw: jest.fn().mockImplementation((queryArg: any) => {
            const sql = queryArg?.strings?.join(' ') ?? '';
            if (sql.includes('purchase_order_items')) {
              return Promise.resolve([
                {
                  supplier_id: 30,
                  product_id: 5,
                  cost_per_unit: 25000,
                  s_id: 30,
                  s_name: 'Proveedor Directo POP',
                  s_code: 'PDP',
                  s_tax_id: '800555666',
                  s_verification_digit: '7',
                  p_id: 5,
                  p_name: 'Repuesto Moto X',
                  p_sku: 'RMX-001',
                  p_stock_quantity: 4,
                  p_cost_price: 25000,
                },
              ]);
            }
            if (sql.includes('stock_levels')) {
              return Promise.resolve([
                {
                  product_id: 5,
                  on_hand: 4,
                  reserved: 1,
                  available: 3,
                  cost_per_unit: 25000,
                },
              ]);
            }
            return Promise.resolve([]);
          }),
        };
        (prisma as any).withoutScope.mockReturnValue(mockWithoutScope);

        const result = await service.getInventoryBySupplier({} as any);

        expect(result.data).toHaveLength(1);
        const row = result.data[0];
        expect(row.supplier_id).toBe(30);
        expect(row.supplier_name).toBe('Proveedor Directo POP');
        expect(row.supplier_document).toBe('800555666-7');
        expect(row.product_count).toBe(1);
        expect(row.total_units_on_hand).toBe(4);
        expect(row.total_units_reserved).toBe(1);
        expect(row.total_units_available).toBe(3);
        expect(row.total_stock_value).toBe(100000);
        expect(row.avg_unit_cost).toBe(25000);
        expect(row.top_product_name).toBe('Repuesto Moto X');
      });
    });

    describe('getInventoryBySupplierForExport (complete dataset)', () => {
      it('returns unpaginated rows and totals for export', async () => {
        prisma.supplier_products.findMany.mockResolvedValue(sampleLinks as any);

        const result = await service.getInventoryBySupplierForExport({} as any);

        expect(result.rows).toHaveLength(2);
        expect(result.totals.total_stock_value).toBe(590000);
        expect(result.totals.total_units_on_hand).toBe(350);
      });

      it('incorporates stock_levels quantities and costs when available', async () => {
        prisma.supplier_products.findMany.mockResolvedValue([
          sampleLinks[0], // Product 1
        ] as any);

        // Mock stock_levels query via withoutScope().$queryRaw
        const mockWithoutScope = {
          $queryRaw: jest.fn().mockResolvedValue([
            {
              product_id: 1,
              on_hand: 80,
              reserved: 10,
              available: 70,
              cost_per_unit: 1400,
            },
          ]),
        };
        (prisma as any).withoutScope.mockReturnValue(mockWithoutScope);

        const result = await service.getInventoryBySupplierForExport({} as any);

        expect(result.rows).toHaveLength(1);
        const row = result.rows[0];
        expect(row.total_units_on_hand).toBe(80);
        expect(row.total_units_reserved).toBe(10);
        expect(row.total_units_available).toBe(70);
        expect(row.total_stock_value).toBe(80 * 1400); // 112000
        expect(row.avg_unit_cost).toBe(1400);
      });
    });
  });

  // ==================== INGREDIENT CONSUMPTION ====================

  describe('getIngredientConsumption & getIngredientConsumptionForExport', () => {
    const rawConsumptionRows = [
      {
        ingredient_id: 7,
        ingredient_name: 'Pechuga de Pollo',
        ingredient_sku: 'POLLO-01',
        ingredient_unit: 'kg',
        dish_id: 30,
        dish_name: 'Barril Pollo',
        transaction_count: 5,
        orders_count: 5,
        dish_quantity: '10',
        consumed_quantity: '5.5',
        avg_unit_cost: '18000',
        total_cost: '99000',
      },
      {
        ingredient_id: 7,
        ingredient_name: 'Pechuga de Pollo',
        ingredient_sku: 'POLLO-01',
        ingredient_unit: 'kg',
        dish_id: 31,
        dish_name: 'Barril Mixto',
        transaction_count: 3,
        orders_count: 3,
        dish_quantity: '5',
        consumed_quantity: '2.5',
        avg_unit_cost: '18000',
        total_cost: '45000',
      },
      {
        ingredient_id: 15,
        ingredient_name: 'Papas Francesas',
        ingredient_sku: 'PAPA-01',
        ingredient_unit: 'kg',
        dish_id: 30,
        dish_name: 'Barril Pollo',
        transaction_count: 5,
        orders_count: 5,
        dish_quantity: '10',
        consumed_quantity: '4',
        avg_unit_cost: '5000',
        total_cost: '20000',
      },
    ];

    it('returns ingredient consumption grouped by ingredient by default', async () => {
      const queryRawMock = jest.fn().mockResolvedValue(rawConsumptionRows);
      prisma.withoutScope.mockReturnValue({
        $queryRaw: queryRawMock,
      });

      const result = await service.getIngredientConsumption({
        date_from: '2026-09-01',
        date_to: '2026-09-14',
      } as any);

      expect(result.data).toHaveLength(3);
      expect(result.data[0].section).toBe('Pechuga de Pollo (kg)');
      expect(result.data[0].ingredient_name).toBe('Pechuga de Pollo');
      expect(result.data[0].dish_name).toBe('Barril Pollo');
      expect(result.data[0].consumed_quantity).toBe(5.5);
      expect(result.data[0].total_cost).toBe(99000);

      expect(result.data[2].section).toBe('Papas Francesas (kg)');
      expect(result.data[2].total_cost).toBe(20000);

      // Meta totals
      expect(result.meta.totals.total_cost).toBe(164000);
      expect(result.meta.totals.total_ingredients).toBe(2);
      expect(result.meta.totals.total_dishes).toBe(2);
      expect(result.meta.totals.total_movements).toBe(13);
      expect(result.meta.group_by).toBe('ingredient');
    });

    it('descuenta en el SQL las devoluciones por reuso (REUSO-INSUMO) del mismo ítem', async () => {
      const queryRawMock = jest.fn().mockResolvedValue(rawConsumptionRows);
      prisma.withoutScope.mockReturnValue({
        $queryRaw: queryRawMock,
      });

      await service.getIngredientConsumption({
        date_from: '2026-09-01',
        date_to: '2026-09-14',
      } as any);

      const sqlArg = queryRawMock.mock.calls[0][0];
      const sqlText: string = sqlArg.strings
        ? sqlArg.strings.join('?')
        : String(sqlArg.sql ?? sqlArg);
      expect(sqlText).toContain('REUSO-INSUMO:%');
      expect(sqlText).toContain('IS NOT DISTINCT FROM');
      expect(sqlText).toContain('n.factor > 0');
      expect(sqlText).toContain('MAX(oi.quantity)');
    });

    it('supports grouping by dish (group_by: "dish")', async () => {
      const queryRawMock = jest.fn().mockResolvedValue(rawConsumptionRows);
      prisma.withoutScope.mockReturnValue({
        $queryRaw: queryRawMock,
      });

      const result = await service.getIngredientConsumption({
        date_from: '2026-09-01',
        date_to: '2026-09-14',
        group_by: 'dish',
      } as any);

      expect(result.data).toHaveLength(3);
      expect(result.data[0].section).toBe('Barril Pollo (10 prep.)');
      expect(result.data[1].section).toBe('Barril Mixto (5 prep.)');
      expect(result.meta.group_by).toBe('dish');
    });

    it('rejects with STORE_CONTEXT_001 when store_id is missing', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        organization_id: 1,
        store_id: undefined,
      } as any);

      await expect(service.getIngredientConsumption({} as any)).rejects.toThrow(
        VendixHttpException,
      );
    });

    it('getIngredientConsumptionForExport returns two sheets (summaryRows and detailRows)', async () => {
      const queryRawMock = jest.fn().mockResolvedValue(rawConsumptionRows);
      prisma.withoutScope.mockReturnValue({
        $queryRaw: queryRawMock,
      });

      const result = await service.getIngredientConsumptionForExport({
        date_from: '2026-09-01',
        date_to: '2026-09-14',
      } as any);

      expect(result.summaryRows).toHaveLength(2);
      const polloSummary = result.summaryRows.find(
        (s) => s.ingredient_name === 'Pechuga de Pollo',
      );
      expect(polloSummary).toBeDefined();
      expect(polloSummary!.total_consumed).toBe(8);
      expect(polloSummary!.total_cost).toBe(144000);
      expect(polloSummary!.associated_dishes).toContain('Barril Pollo');
      expect(polloSummary!.associated_dishes).toContain('Barril Mixto');

      const papaSummary = result.summaryRows.find(
        (s) => s.ingredient_name === 'Papas Francesas',
      );
      expect(papaSummary).toBeDefined();
      expect(papaSummary!.total_consumed).toBe(4);
      expect(papaSummary!.total_cost).toBe(20000);

      expect(result.detailRows).toHaveLength(3);
    });
  });

  // ==================== STOCK BAJO / REGISTRY FIELDS ====================
  // El reporte "Stock Bajo" (Reportes > Inventario) pide stock_quantity,
  // min_stock_level y stock_value_at_risk. Si la fila no los trae, la tabla
  // pinta 0 aunque el producto tenga stock.

  describe('getLowStockAlerts (reporte Stock Bajo)', () => {
    function lowStockProducts() {
      return [
        {
          id: 612,
          name: 'VALVULAS CT100 TVR',
          sku: 'V-612',
          product_images: [],
          stock_quantity: 88,
          cost_price: 10000,
          min_stock_level: 90,
          reorder_point: 0,
        },
        {
          id: 41,
          name: 'MOTUL 3000',
          sku: '107306',
          product_images: [],
          stock_quantity: 0,
          cost_price: 50000,
          min_stock_level: 0,
          reorder_point: 0,
        },
        {
          id: 700,
          name: 'CON STOCK AMPLIO',
          sku: 'OK-1',
          product_images: [],
          stock_quantity: 500,
          cost_price: 1000,
          min_stock_level: 0,
          reorder_point: 0,
        },
      ];
    }

    it('emite stock_quantity, min_stock_level y stock_value_at_risk por fila', async () => {
      mockProducts(lowStockProducts());

      const result = (await service.getLowStockAlerts({} as any)) as any;
      const rows = (
        Array.isArray(result) ? result : result.data
      ) as any[];

      const valvulas = rows.find((r) => r.product_id === 612);
      expect(valvulas).toBeDefined();
      expect(valvulas.stock_quantity).toBe(88);
      expect(valvulas.min_stock_level).toBe(90);
      expect(valvulas.stock_value_at_risk).toBe(880000);
      expect(valvulas.status).toBe('low_stock');

      const agotado = rows.find((r) => r.product_id === 41);
      expect(agotado.stock_quantity).toBe(0);
      expect(agotado.stock_value_at_risk).toBe(0);
      expect(agotado.status).toBe('out_of_stock');

      // Con stock amplio no entra al reporte.
      expect(rows.find((r) => r.product_id === 700)).toBeUndefined();
    });

    it('ordena por nombre A-Z y Z-A cuando sort_by=name', async () => {
      mockProducts([
        {
          id: 2, name: 'Zebra', sku: 'Z', product_images: [],
          stock_quantity: 1, cost_price: 10, min_stock_level: 5, reorder_point: 0,
        },
        {
          id: 1, name: 'Alpha', sku: 'A', product_images: [],
          stock_quantity: 2, cost_price: 10, min_stock_level: 5, reorder_point: 0,
        },
      ]);

      const asc = (await service.getLowStockAlerts({
        sort_by: 'name', sort_direction: 'asc',
      } as any)) as any[];
      expect(asc.map((r) => r.product_id)).toEqual([1, 2]);

      const desc = (await service.getLowStockAlerts({
        sort_by: 'name', sort_direction: 'desc',
      } as any)) as any[];
      expect(desc.map((r) => r.product_id)).toEqual([2, 1]);
    });

    it('filtra por category_id y expone category_name', async () => {
      prisma.products.findMany.mockImplementation((args: any) => {
        const all = [
          {
            id: 1, name: 'Bebida Baja', sku: 'B', product_images: [],
            product_categories: [{ categories: { id: 7, name: 'Bebidas' } }],
            stock_quantity: 1, cost_price: 10, min_stock_level: 5, reorder_point: 0,
          },
          {
            id: 2, name: 'Otra Baja', sku: 'O', product_images: [],
            product_categories: [],
            stock_quantity: 1, cost_price: 10, min_stock_level: 5, reorder_point: 0,
          },
        ];
        const wanted = args?.where?.product_categories?.some?.category_id;
        return Promise.resolve(
          wanted !== undefined
            ? all.filter((p) =>
                p.product_categories.some((c) => c.categories.id === wanted),
              )
            : all,
        );
      });

      useStockOf([
        { id: 1, stock_quantity: 1, cost_price: 10 },
        { id: 2, stock_quantity: 1, cost_price: 10 },
      ]);
      const rows = (await service.getLowStockAlerts({
        category_id: 7,
      } as any)) as any[];

      expect(prisma.products.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            product_categories: { some: { category_id: 7 } },
          }),
        }),
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].category_id).toBe(7);
      expect(rows[0].category_name).toBe('Bebidas');
    });
  });
  describe('low-stock screen/export shared snapshot (PR883)', () => {
    type Link = { category_id: number; categories: { id: number; name: string } };
    type Product = {
      id: number; store_id: number; name: string; sku: string | null;
      state: string; track_inventory: boolean; product_images: { image_url: string }[];
      product_categories: Link[]; stock_quantity: number | null;
      cost_price: number | string | null; min_stock_level: number | null; reorder_point: number | null;
    };
    type Args = {
      where?: { store_id?: number; state?: string; track_inventory?: boolean; product_categories?: { some: { category_id: number } } };
      select?: { product_categories?: { where?: { category_id: number }; orderBy?: { category_id: string }; take?: number } };
      take?: number;
    };
    type Extensions = {
      products: { findMany(input: { args: Args; query: (args: Args) => Promise<Product[]> }): Promise<Product[]> };
      store_settings: { findFirst: unknown };
    };
    const A: Link = { category_id: 2, categories: { id: 2, name: 'Categoría A' } };
    const B: Link = { category_id: 7, categories: { id: 7, name: 'Categoría B' } };
    const product = (id: number, overrides: Partial<Product> = {}): Product => ({
      id, store_id: 1, name: `Producto ${id}`, sku: `SKU-${id}`, state: 'active', track_inventory: true,
      product_images: [], product_categories: [B, A], stock_quantity: 2,
      cost_price: 12.34, min_stock_level: 5, reorder_point: 0, ...overrides,
    });

    // Real extension registration/scoping, then an adapter which applies Prisma
    // where/select/order/take, including the nested category projection.
    function installDataset(dataset: Product[]) {
      useStockOf(dataset);
      const scoped = new StorePrismaService() as unknown as { createStoreQueryExtensions(): Extensions };
      const extensions = scoped.createStoreQueryExtensions();
      expect(extensions.products.findMany).toBeDefined();
      expect(extensions.store_settings.findFirst).toBeDefined();
      prisma.products.findMany.mockImplementation((args: Args) => extensions.products.findMany({
        args,
        query: async scopedArgs => {
          const where = scopedArgs.where ?? {};
          const category = where.product_categories?.some?.category_id;
          let rows = dataset.filter(row =>
            row.store_id === where.store_id && row.state === where.state && row.track_inventory === where.track_inventory &&
            (category === undefined || row.product_categories.some(link => link.category_id === category)),
          ).sort((a, b) => Number(a.stock_quantity) - Number(b.stock_quantity) || a.id - b.id);
          if (scopedArgs.take !== undefined) rows = rows.slice(0, scopedArgs.take);
          return rows.map(row => {
            const projection = scopedArgs.select?.product_categories;
            let links = [...row.product_categories];
            if (projection?.where) links = links.filter(link => link.category_id === projection.where!.category_id);
            if (projection?.orderBy) links.sort((a, b) => a.category_id - b.category_id);
            if (projection?.take !== undefined) links = links.slice(0, projection.take);
            return { ...row, product_categories: links };
          });
        },
      }));
    }

    it('projects matching B for an A+B product in both screen and export', async () => {
      installDataset([product(1, { product_categories: [A, B] }), product(2, { product_categories: [A] })]);
      const query = { category_id: 7 };
      const screen = await service.getLowStockAlerts(query);
      const exported = await service.getLowStockForExport(query);
      expect(exported).toHaveLength(1);
      expect(exported[0].category_id).toBe(7);
      expect(exported[0].category_name).toBe('Categoría B');
      expect(screen).toEqual(exported);
    });

    it('chooses the lowest category ID deterministically without a filter', async () => {
      installDataset([product(1, { product_categories: [B, A] }), product(2, { product_categories: [A, B] })]);
      expect((await service.getLowStockForExport({})).map(row => row.category_name)).toEqual(['Categoría A', 'Categoría A']);
    });

    it('preserves uncategorized products and returns empty for an unmatched category', async () => {
      installDataset([product(1, { product_categories: [] })]);
      const rows = await service.getLowStockForExport({});
      expect(rows[0].category_name).toBeNull();
      expect(rows[0].category_id).toBeNull();
      expect(await service.getLowStockForExport({ category_id: 999 })).toEqual([]);
    });

    it.each(['asc', 'desc'] as const)('sorts accents by Spanish names %s before paging and uses identical export order', async direction => {
      installDataset([product(3, { name: 'Zorro' }), product(2, { name: 'Béta' }), product(1, { name: 'Árbol' })]);
      const query = { category_id: 7, sort_by: 'name' as const, sort_direction: direction };
      const exported = await service.getLowStockForExport({ ...query, page: 20, limit: 1 });
      const pages = await Promise.all([1, 2, 3].map(page => service.getLowStockAlerts({ ...query, page, limit: 1 })));
      expect(exported.map(row => row.product_name)).toEqual(direction === 'asc' ? ['Árbol', 'Béta', 'Zorro'] : ['Zorro', 'Béta', 'Árbol']);
      expect(pages.flatMap(page => Array.isArray(page) ? page : page.data)).toEqual(exported);
      expect(prisma.products.findMany.mock.calls.every(([args]) => args.take === undefined)).toBe(true);
    });

    it('keeps complete totals when only one row is visible', async () => {
      installDataset([product(1, { stock_quantity: 2, cost_price: 10 }), product(2, { stock_quantity: 3, cost_price: 20 })]);
      const paged = await service.getLowStockAlerts({ page: 2, limit: 1 });
      if (Array.isArray(paged)) throw new Error('Expected pagination');
      expect(paged.data).toHaveLength(1);
      expect(paged.meta.pagination.total).toBe(2);
      expect(paged.meta.totals).toEqual({ stock_quantity: 5, stock_value_at_risk: 80 });
    });

    it('does not cap the inspected universe before low-stock filtering', async () => {
      const ample = Array.from({ length: 10005 }, (_, index) => product(index + 1, { stock_quantity: 20, min_stock_level: 5 }));
      installDataset([...ample, product(20000, { stock_quantity: 50, min_stock_level: 60 })]);
      expect((await service.getLowStockForExport({ page: 99, limit: 1 })).map(row => row.product_id)).toEqual([20000]);
    });

    it('preserves zero/exact thresholds, null/zero costs and raw decimal rounding', async () => {
      installDataset([
        product(1, { stock_quantity: 0, min_stock_level: 0, cost_price: null }),
        product(2, { stock_quantity: 5, min_stock_level: 5, cost_price: '1.234' }),
        product(3, { stock_quantity: 6, min_stock_level: 5 }),
        product(4, { stock_quantity: null, cost_price: 0 }),
        product(5, { stock_quantity: 7, min_stock_level: 2, reorder_point: 7 }),
      ]);
      const rows = await service.getLowStockForExport({});
      expect(rows.map(row => row.product_id)).toEqual([1, 4, 2, 5]);
      expect(rows[0].status).toBe('out_of_stock');
      expect(rows[0].stock_value_at_risk).toBe(0);
      expect(rows.find(row => row.product_id === 2)?.stock_value_at_risk).toBe(6.17);
      expect(rows.find(row => row.product_id === 5)?.reorder_point).toBe(7);
      expect(rows.every(row => typeof row.stock_quantity === 'number')).toBe(true);
    });

    it('uses configured threshold zero without excluding stock zero', async () => {
      prisma.store_settings.findFirst.mockResolvedValue({ settings: { inventory: { low_stock_threshold: 0 } } });
      installDataset([product(1, { stock_quantity: 0, min_stock_level: 0 }), product(2, { stock_quantity: 1, min_stock_level: 0 })]);
      expect((await service.getLowStockForExport({})).map(row => row.product_id)).toEqual([1]);
    });

    it('sorts stock descending when requested and keeps stable ID ties', async () => {
      installDataset([product(3, { stock_quantity: 3 }), product(2), product(1)]);
      expect((await service.getLowStockForExport({ sort_by: 'stock', sort_direction: 'desc' })).map(row => row.product_id)).toEqual([3, 1, 2]);
    });

    it('never exposes another store through category filters; inactive/untracked stay out', async () => {
      installDataset([product(1), product(2, { store_id: 2 }), product(3, { state: 'inactive' }), product(4, { track_inventory: false })]);
      expect((await service.getLowStockForExport({ category_id: 7 })).map(row => row.product_id)).toEqual([1]);
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 2, organization_id: 2, is_super_admin: false, is_owner: false });
      expect((await service.getLowStockForExport({ category_id: 7 })).map(row => row.product_id)).toEqual([2]);
      // QUI-1086: the stock snapshot goes through withoutScope() and reinstates
      // the store explicitly on every read.
      expect(stockLevelsFindMany.mock.calls.map(([args]) => args.where.inventory_locations))
        .toEqual([{ organization_id: 1, store_id: 1 }, { organization_id: 2, store_id: 2 }]);
    });

    it('rejects both readers without a store before querying settings/products', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue(undefined);
      await expect(service.getLowStockAlerts({})).rejects.toThrow(VendixHttpException);
      await expect(service.getLowStockForExport({})).rejects.toThrow(VendixHttpException);
      expect(prisma.products.findMany).not.toHaveBeenCalled();
      expect(prisma.store_settings.findFirst).not.toHaveBeenCalled();
    });
  });

  // ==================== QUI-1086: INFO DE STOCK Y ALERTAS = RESUMEN ====================

  describe('Info de Stock y Alertas de stock bajo use the Resumen universe (QUI-1086)', () => {
    /**
     * Catalog rows: stock_quantity and cost_price are deliberately WRONG so any
     * figure derived from them fails the assertions.
     */
    const catalog = (id: number, reorder_point = 5) => ({
      id,
      store_id: 1,
      name: `Producto ${id}`,
      sku: `SKU-${id}`,
      product_images: [],
      product_categories: [],
      stock_quantity: 777,
      cost_price: 999,
      min_stock_level: 0,
      max_stock_level: 1000,
      reorder_point,
    });

    const stock = (row: {
      product_id: number;
      location_id?: number;
      product_variant_id?: number | null;
      quantity_on_hand: number;
      quantity_reserved?: number;
      cost_per_unit?: number | null;
    }) => ({
      location_id: row.location_id ?? 1,
      product_id: row.product_id,
      product_variant_id: row.product_variant_id ?? null,
      quantity_on_hand: row.quantity_on_hand,
      quantity_reserved: row.quantity_reserved ?? 0,
      cost_per_unit: row.cost_per_unit ?? null,
      inventory_locations: {
        id: row.location_id ?? 1,
        name: `Bodega ${row.location_id ?? 1}`,
        store_id: 1,
      },
      products: { state: 'active' },
    });

    /**
     * Store 1 snapshot:
     *  - P1: 3 units in bodega 1 (variant 10) + 1 in bodega 2 (variant 11) =
     *    4 ≤ 5 → low stock, ONE SKU; valued by its cost layer (3 × 10) and by
     *    its recorded unit cost (1 × 6) = 36; 2 reserved.
     *  - P2: 20 units, unit cost 4 → in stock, value 80.
     *  - P3: 2 units with NO cost layer nor unit cost → low stock, value 0,
     *    flagged; never valued at the catalog cost_price (999).
     *  - P4: tracked, no stock row in the store → out of stock.
     */
    function mockStore() {
      prisma.products.findMany.mockResolvedValue([
        catalog(1),
        catalog(2),
        catalog(3),
        catalog(4),
      ]);
      const stockLevels = [
        stock({ product_id: 1, product_variant_id: 10, quantity_on_hand: 3, quantity_reserved: 2 }),
        stock({ product_id: 1, product_variant_id: 11, location_id: 2, quantity_on_hand: 1, cost_per_unit: 6 }),
        stock({ product_id: 2, quantity_on_hand: 20, cost_per_unit: 4 }),
        stock({ product_id: 3, quantity_on_hand: 2 }),
      ];
      prisma.withoutScope.mockReturnValue({
        $queryRaw: jest.fn().mockResolvedValue([]),
        stock_levels: { findMany: jest.fn().mockResolvedValue(stockLevels) },
        inventory_cost_layers: {
          findMany: jest.fn().mockResolvedValue([
            { product_id: 1, product_variant_id: 10, location_id: 1, quantity_remaining: 3, unit_cost: 10 },
          ]),
        },
        inventory_valuation_snapshots: { findMany: jest.fn().mockResolvedValue([]) },
      });
    }

    it('Info de Stock counts one SKU per product summing its variants and warehouses, from stock_levels, with the Resumen counts', async () => {
      mockStore();
      const rows = await service.getStockLevelsForExport({} as any);
      const summary = await service.getInventorySummary({} as any);

      const byId = new Map(rows.map((r) => [r.product_id, r]));
      expect(rows).toHaveLength(4);
      expect(byId.get(1)).toMatchObject({
        quantity_on_hand: 4,
        quantity_reserved: 2,
        quantity_available: 2,
        status: 'low_stock',
      });
      expect(byId.get(2)).toMatchObject({ quantity_on_hand: 20, status: 'in_stock' });
      expect(byId.get(4)).toMatchObject({ quantity_on_hand: 0, status: 'out_of_stock' });

      const low = rows.filter((r) => r.status === 'low_stock').length;
      const out = rows.filter((r) => r.status === 'out_of_stock').length;
      expect(low).toBe(summary.low_stock_count);
      expect(out).toBe(summary.out_of_stock_count);
      expect(rows.length).toBe(summary.total_sku_count);
    });

    it('Info de Stock values each product exactly like Valoración and flags products without a recorded cost instead of using the catalog cost', async () => {
      mockStore();
      const rows = await service.getStockLevelsForExport({} as any);
      const valuation = await service.getInventoryValuation({} as any);
      const byId = new Map(rows.map((r) => [r.product_id, r]));

      expect(byId.get(1)).toMatchObject({ total_value: 36, cost_per_unit: 9, has_cost: true });
      expect(byId.get(2)).toMatchObject({ total_value: 80, cost_per_unit: 4, has_cost: true });
      expect(byId.get(3)).toMatchObject({ total_value: 0, cost_per_unit: 0, has_cost: false });
      // Out of stock and never costed: nothing to value, no catalog price either.
      expect(byId.get(4)).toMatchObject({ total_value: 0, cost_per_unit: 0, has_cost: false });

      const infoTotal = rows.reduce((sum, r) => sum + r.total_value, 0);
      expect(infoTotal).toBe(116);
      expect(infoTotal).toBe(valuation.totals.total_value);
    });

    it('Alertas de stock bajo list exactly the Resumen low/out SKUs, valued with the stock snapshot and flagged without cost', async () => {
      mockStore();
      const rows = await service.getLowStockForExport({} as any);
      const summary = await service.getInventorySummary({} as any);

      expect(rows.map((r) => r.product_id)).toEqual([4, 3, 1]);
      expect(rows.filter((r) => r.status === 'low_stock')).toHaveLength(summary.low_stock_count);
      expect(rows.filter((r) => r.status === 'out_of_stock')).toHaveLength(summary.out_of_stock_count);

      const byId = new Map(rows.map((r) => [r.product_id, r]));
      expect(byId.get(1)).toMatchObject({ stock_quantity: 4, stock_value_at_risk: 36, has_cost: true });
      expect(byId.get(3)).toMatchObject({ stock_quantity: 2, stock_value_at_risk: 0, has_cost: false });
      expect(byId.get(4)).toMatchObject({ stock_quantity: 0, status: 'out_of_stock', has_cost: true });
    });

    it('both readers honor the warehouse filter like the Resumen', async () => {
      mockStore();
      await service.getStockLevelsForExport({ location_id: 2 } as any);
      await service.getLowStockForExport({ location_id: 2 } as any);
      const findMany = prisma.withoutScope.mock.results[0].value.stock_levels.findMany as jest.Mock;
      expect(findMany).toHaveBeenCalledTimes(2);
      for (const [args] of findMany.mock.calls) {
        expect(args.where).toMatchObject({
          location_id: 2,
          inventory_locations: { organization_id: 1, store_id: 1 },
        });
      }
    });
  });
});
