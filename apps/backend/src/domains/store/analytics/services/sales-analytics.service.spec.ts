import { staffCreatorWhere } from '../../sellers/order-people.util';
import { Prisma } from '@prisma/client';
import { SalesAnalyticsService } from './sales-analytics.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  apportionOrderRevenue,
  computeOperatingRevenue,
  lineRevenueWeight,
} from '../analytics-metrics.contract';

/**
 * Mock shape for StorePrismaService. Only the delegates touched by
 * SalesAnalyticsService.getOrdersForExport are declared; everything else is
 * `any` so the service constructor accepts it.
 */
type MockStorePrismaService = {
  orders: { findMany: jest.Mock };
  store_settings: { findFirst: jest.Mock };
  withoutScope: jest.Mock;
} & Partial<StorePrismaService>;

/**
 * Builds a single mocked order as returned by the scoped `orders.findMany`
 * include used by getOrdersForExport. Monetary fields are plain numbers here
 * (Prisma Decimal instances behave identically under `Number()`); dates are
 * real Date instances.
 */
function makeOrder(overrides: {
  id: number;
  order_number: string;
  grand_total: number;
  itemCount: number;
  created_at?: Date;
  subtotal_amount?: number;
  tax_amount?: number;
  shipping_cost?: number;
  shipping_tax_amount?: number;
}) {
  const items = Array.from({ length: overrides.itemCount }, (_, i) => ({
    product_name: `Producto ${i + 1}`,
    variant_sku: null,
    quantity: 1,
    unit_price: 100,
    total_price: 100,
    products: { name: `Producto ${i + 1}`, sku: `SKU-${i + 1}` },
  }));

  return {
    id: overrides.id,
    order_number: overrides.order_number,
    created_at: overrides.created_at ?? new Date('2026-07-08T15:30:00.000Z'),
    channel: 'pos',
    state: 'delivered',
    currency: 'COP',
    subtotal_amount: overrides.subtotal_amount ?? overrides.grand_total,
    discount_amount: 0,
    tax_amount: overrides.tax_amount ?? 0,
    shipping_cost: overrides.shipping_cost ?? 0,
    shipping_tax_amount: overrides.shipping_tax_amount ?? 0,
    tip_amount: null,
    grand_total: overrides.grand_total,
    users: {
      first_name: 'Ada',
      last_name: 'Lovelace',
      email: 'ada@example.com',
      document_number: '900123456',
      document_type: 'NIT',
    },
    // `ORDER_PAYMENT_MEANS_INCLUDE` lee los pagos con `include` (no `select`),
    // así que Prisma devuelve TODOS los escalares de `payments` — `state` entre
    // ellos — y su `where: { state: 'succeeded' }` garantiza que toda fila que
    // llegue al mapper traiga ese valor. El mock lo declara porque el contrato
    // compartido vuelve a filtrar por estado A PROPÓSITO: una función que sólo
    // es correcta cuando el llamador ya filtró bien es una trampa. Antes de
    // `ORDER_PAYMENT_MEANS_INCLUDE` el mapper leía `payments[0]` sin mirar el
    // estado, y por eso este mock podía omitirlo.
    payments: [
      {
        state: 'succeeded',
        paid_at: new Date('2026-07-08T15:31:00.000Z'),
        store_payment_method: {
          display_name: 'Efectivo',
          system_payment_method: { display_name: 'Cash' },
        },
      },
    ],
    order_items: items,
  };
}

describe('SalesAnalyticsService', () => {
  let service: SalesAnalyticsService;
  let prisma: MockStorePrismaService;

  const QUERY = { date_from: '2026-07-08', date_to: '2026-07-08' };

  beforeEach(() => {
    jest.clearAllMocks();

    prisma = {
      orders: { findMany: jest.fn() },
      store_settings: { findFirst: jest.fn() },
      withoutScope: jest.fn(),
    } as MockStorePrismaService;

    // getStoreTimezone -> resolveStoreTimezone reads store_settings.findFirst.
    // Returning null yields DEFAULT_STORE_TIMEZONE ('America/Bogota'), so the
    // tz-aware parseDateRange path runs.
    prisma.store_settings.findFirst.mockResolvedValue(null);
    prisma.withoutScope.mockReturnValue({
      $queryRaw: jest.fn().mockResolvedValue([]),
    });

    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, is_super_admin: false, is_owner: false });

    const mockCache = {
      get: jest.fn().mockResolvedValue(undefined),
      set: jest.fn().mockResolvedValue(undefined),
    };
    service = new SalesAnalyticsService(prisma as any, mockCache as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('getOrdersForExport', () => {
    it('separa el impuesto del envío: total_tax = tax + shipping_tax y la fila cuadra con el envío base', async () => {
      // Envío $15.000 con INC 8 % incluido (1.111,11); IVA de líneas 190.
      prisma.orders.findMany.mockResolvedValue([
        makeOrder({
          id: 11,
          order_number: 'O-ENV',
          grand_total: 1000 + 190 + 15000,
          itemCount: 1,
          subtotal_amount: 1000,
          tax_amount: 190,
          shipping_cost: 15000,
          shipping_tax_amount: 1111.11,
        }),
      ]);
      const result = await service.getOrdersForExport(QUERY as any);
      const row = result.orders[0];

      expect(row.tax).toBe(190);
      expect(row.shipping_tax).toBe(1111.11);
      expect(row.total_tax).toBe(1301.11);
      expect(row.shipping).toBe(15000);
      expect(row.shipping_base).toBe(13888.89);
      // Subtotal − Descuento + Total impuestos + Envío (base) = Gran Total.
      expect(
        Math.round(
          (row.subtotal - row.discount + row.total_tax + row.shipping_base) * 100,
        ) / 100,
      ).toBe(row.grand_total);
    });

    it('DATA-COMPLETE-1: 3-item order counts grand_total ONCE (not ×3)', async () => {
      // A single order of 3 items with grand_total 300. Pre-fix, flattening one
      // row per item put grand_total 300 on each of the 3 rows, so summing the
      // export over-counted to 900. The split shape must state it once.
      prisma.orders.findMany.mockResolvedValue([
        makeOrder({
          id: 10,
          order_number: 'O-1',
          grand_total: 300,
          itemCount: 3,
        }),
      ]);

      const result = await service.getOrdersForExport(QUERY as any);

      // One order-level row, three line-level rows.
      expect(result.orders).toHaveLength(1);
      expect(result.items).toHaveLength(3);

      // Order-level total stated exactly once.
      expect(result.orders[0].grand_total).toBe(300);
      const summedGrandTotal = result.orders.reduce(
        (sum, r) => sum + r.grand_total,
        0,
      );
      expect(summedGrandTotal).toBe(300);

      // Line rows carry NO order-level totals.
      expect(result.items[0]).not.toHaveProperty('grand_total');
      expect(result.items[0]).not.toHaveProperty('subtotal');
      expect(result.items[0].order_number).toBe('O-1');
      expect(result.items[0].line_total).toBe(100);

      expect(result.truncated).toBe(false);
    });

    it('DATA-COMPLETE-3: payment_method filter is applied to the where', async () => {
      prisma.orders.findMany.mockResolvedValue([]);

      await service.getOrdersForExport({
        ...QUERY,
        payment_method: 'cash',
      } as any);

      const where = prisma.orders.findMany.mock.calls[0][0].where;
      expect(where.payments).toEqual({
        some: {
          state: 'succeeded',
          store_payment_method: {
            system_payment_method: { name: 'cash' },
          },
        },
      });
    });

    it('DATA-COMPLETE-3: category_id and brand_id filters are applied', async () => {
      prisma.orders.findMany.mockResolvedValue([]);

      await service.getOrdersForExport({
        ...QUERY,
        category_id: 7,
        brand_id: 3,
      } as any);

      const where = prisma.orders.findMany.mock.calls[0][0].where;
      expect(where.order_items).toEqual({
        some: {
          products: {
            is: {
              product_categories: { some: { category_id: 7 } },
              brand_id: 3,
            },
          },
        },
      });
    });

    it('DATA-COMPLETE-4: default state filter is COMPLETED_STATES; override honored', async () => {
      prisma.orders.findMany.mockResolvedValue([]);

      await service.getOrdersForExport(QUERY as any);
      expect(prisma.orders.findMany.mock.calls[0][0].where.state).toEqual({
        in: ['delivered', 'finished'],
      });

      prisma.orders.findMany.mockClear();
      prisma.orders.findMany.mockResolvedValue([]);

      await service.getOrdersForExport(QUERY as any, {
        states: ['cancelled', 'refunded'] as any,
      });
      expect(prisma.orders.findMany.mock.calls[0][0].where.state).toEqual({
        in: ['cancelled', 'refunded'],
      });
    });

    it('returns RAW dates (Date instances), not formatted strings', async () => {
      const createdAt = new Date('2026-07-08T15:30:00.000Z');
      prisma.orders.findMany.mockResolvedValue([
        makeOrder({
          id: 11,
          order_number: 'O-2',
          grand_total: 100,
          itemCount: 1,
          created_at: createdAt,
        }),
      ]);

      const result = await service.getOrdersForExport(QUERY as any);

      expect(result.orders[0].created_at).toBeInstanceOf(Date);
      expect(result.orders[0].created_at).toEqual(createdAt);
      expect(typeof result.orders[0].created_at).not.toBe('string');
      // paid_at is also raw.
      expect(result.orders[0].paid_at).toBeInstanceOf(Date);
    });

    it('DATA-COMPLETE-2: exposes cheap corporate columns (document, currency, payment method)', async () => {
      prisma.orders.findMany.mockResolvedValue([
        makeOrder({
          id: 12,
          order_number: 'O-3',
          grand_total: 100,
          itemCount: 1,
        }),
      ]);

      const result = await service.getOrdersForExport(QUERY as any);
      const row = result.orders[0];

      expect(row.customer_document).toBe('900123456');
      expect(row.customer_document_type).toBe('NIT');
      expect(row.currency).toBe('COP');
      expect(row.payment_method).toBe('Efectivo');
      expect(row.customer_name).toBe('Ada Lovelace');
    });
  });

  // ==================== QUI-549: VENTAS POR CANAL ====================

  describe('getSalesByChannelForExport (QUI-549 + QUI-610 propagation)', () => {
    it('aggregates by channel, sorts by revenue desc, and computes % participation with 2-decimal rounding', async () => {
      prisma.orders.groupBy = prisma.orders.groupBy ?? jest.fn();
      // QUI-610: el servicio ahora deriva el ingreso de subtotal − discount + shipping
      // (ex-IVA), no de grand_total. El mock tiene que entregar los TRES componentes
      // que `computeOperatingRevenue` consume; sin descuentos ni flete, los totales
      // quedan iguales al subtotal (caso base sin IVA).
      prisma.orders.groupBy.mockResolvedValue([
        {
          channel: 'pos',
          _sum: {
            subtotal_amount: 600000,
            discount_amount: 0,
            shipping_cost: 0,
          },
          _count: { id: 12 },
        },
        {
          channel: 'ecommerce',
          _sum: {
            subtotal_amount: 300000,
            discount_amount: 0,
            shipping_cost: 0,
          },
          _count: { id: 8 },
        },
        {
          channel: 'agent',
          _sum: {
            subtotal_amount: 100000,
            discount_amount: 0,
            shipping_cost: 0,
          },
          _count: { id: 2 },
        },
      ] as any);

      const rows = await service.getSalesByChannelForExport({} as any);

      expect(rows).toHaveLength(3);
      // Total 1,000,000. POS 60%, ecommerce 30%, agent 10%.
      const pos = rows.find((r) => r.channel === 'pos');
      expect(pos!.revenue).toBe(600000);
      expect(pos!.order_count).toBe(12);
      expect(pos!.percentage).toBe(60);
      expect(pos!.display_name).toBe('Punto de Venta');

      const ecom = rows.find((r) => r.channel === 'ecommerce');
      expect(ecom!.revenue).toBe(300000);
      expect(ecom!.percentage).toBe(30);
      expect(ecom!.display_name).toBe('Tienda Online');

      const agent = rows.find((r) => r.channel === 'agent');
      expect(agent!.revenue).toBe(100000);
      expect(agent!.percentage).toBe(10);
      expect(agent!.display_name).toBe('Agente IA');

      // Sort: POS (600k) > ecommerce (300k) > agent (100k).
      expect(rows[0].channel).toBe('pos');
      expect(rows[1].channel).toBe('ecommerce');
      expect(rows[2].channel).toBe('agent');
    });

    it('excludes VAT from channel revenue (subtotal − discount + shipping, not grand_total)', async () => {
      prisma.orders.groupBy = prisma.orders.groupBy ?? jest.fn();
      // Si se mantuviera la antigua SUM(grand_total), POS daría 1_190_000
      // (1_000_000 + 19 % IVA). Con el contract, el ingreso es exactamente
      // subtotal − discount + shipping = 1_000_000, sin IVA. La diferencia
      // del 19 % es la garantía de que la propagación de QUI-610 está viva
      // y no solo cambia el nombre de la columna.
      prisma.orders.groupBy.mockResolvedValue([
        {
          channel: 'pos',
          _sum: {
            subtotal_amount: 1_000_000,
            discount_amount: 0,
            shipping_cost: 0,
          },
          _count: { id: 10 },
        },
      ] as any);

      const rows = await service.getSalesByChannelForExport({} as any);
      expect(rows).toHaveLength(1);
      expect(rows[0].revenue).toBe(1_000_000); // ex-VAT, no 1_190_000
      expect(rows[0].percentage).toBe(100);
    });

    it('returns empty array (not paginated envelope) when no channels have sales', async () => {
      prisma.orders.groupBy = prisma.orders.groupBy ?? jest.fn();
      prisma.orders.groupBy.mockResolvedValue([] as any);
      const rows = await service.getSalesByChannelForExport({} as any);
      expect(Array.isArray(rows)).toBe(true);
      expect(rows).toHaveLength(0);
      expect((rows as any).data).toBeUndefined();
    });
  });

  describe('getSalesByCategory (QUI-612: categoría primaria, una sola vez)', () => {
    let queryRaw: jest.Mock;

    /** The captured $queryRaw, flattened (`.sql` uses `?` placeholders). */
    const capturedSql = (): { text: string; values: unknown[] } => {
      const call = queryRaw.mock.calls[0];
      const sql = Prisma.sql(call[0] as TemplateStringsArray, ...call.slice(1));
      return { text: sql.sql, values: sql.values };
    };

    /** Rows as Postgres returns them: SUM(int) → bigint, SUM(numeric) → Decimal. */
    const sqlRow = (
      category_id: number | null,
      category_name: string | null,
      units: number,
      revenue: string,
    ) => ({
      kind: 'category',
      category_id,
      category_name,
      units_sold: BigInt(units),
      revenue: new Prisma.Decimal(revenue),
    });

    /** The shipping branch of the UNION: one row, revenue = Σ shipping net. */
    const shippingRow = (revenue: string) => ({
      kind: 'shipping',
      category_id: null,
      category_name: null,
      units_sold: 0,
      revenue: new Prisma.Decimal(revenue),
    });

    const percentageSum = (rows: Array<{ percentage_of_total: number }>) =>
      rows.reduce((sum, row) => sum + row.percentage_of_total, 0);

    beforeEach(() => {
      queryRaw = jest.fn().mockResolvedValue([]);
      prisma.withoutScope.mockReturnValue({ $queryRaw: queryRaw });
    });

    it('asigna cada línea a UNA categoría: la de menor id de la tienda (LATERAL … LIMIT 1), nunca a todas', async () => {
      await service.getSalesByCategory(QUERY as any);

      const { text, values } = capturedSql();
      // Política A: el producto aporta su línea a una sola categoría, la
      // primaria = menor category_id (desempate determinista de PR #644).
      expect(text).toMatch(
        /LEFT JOIN LATERAL \([\s\S]*FROM product_categories pc[\s\S]*WHERE pc\.product_id = sl\.product_id[\s\S]*AND cat\.store_id = \?[\s\S]*ORDER BY pc\.category_id ASC\s+LIMIT 1\s*\) primary_category ON TRUE/,
      );
      // Se agrupa por la categoría primaria, no por producto × categoría.
      expect(text).toContain(
        'GROUP BY primary_category.id, primary_category.name',
      );
      // Tenant explícito en la consulta y en la subconsulta de categoría.
      expect(text).toContain('WHERE o.store_id = ?');
      expect(values.filter((v) => v === 1)).toHaveLength(2);
      // Estados desde el contrato y líneas canceladas fuera.
      expect(text).toContain("o.state IN ('delivered', 'finished')");
      expect(text).toContain('oi.cancelled_at IS NULL');
      expect(text).toContain('SUM(sl.quantity)');
    });

    it('usa la base del ingreso operacional del contrato: subtotal − descuento repartido por línea y el envío aparte', async () => {
      await service.getSalesByCategory(QUERY as any);

      const { text } = capturedSql();
      // Mismos términos que OPERATING_REVENUE_SQL (Resumen de Ventas).
      expect(text).toContain('(o.subtotal_amount - o.discount_amount) AS goods_revenue');
      expect(text).toContain(
        '(o.shipping_cost - COALESCE(o.shipping_tax_amount, 0)) AS shipping_revenue',
      );
      // Peso de la línea = base neta; el reparto es proporcional dentro de la orden.
      expect(text).toContain(
        '(oi.total_price - COALESCE(oi.discount_amount, 0)) AS line_weight',
      );
      expect(text).toContain('OVER (PARTITION BY so.id) AS order_weight');
      expect(text).toContain('sl.goods_revenue * sl.line_weight / sl.order_weight');
      // El envío no se reparte entre categorías: rama propia de la UNION.
      expect(text).toContain("'shipping' AS kind");
      expect(text).toContain('SUM(so.shipping_revenue)');
    });

    it('con descuento de orden y envío, Σ ingreso de las filas = ingreso operacional del Resumen (computeOperatingRevenue)', async () => {
      // Dos órdenes del período:
      //  #1 subtotal 100.000 (Bebidas 60.000 + Snacks 40.000), descuento de
      //     orden 10.000 (legado: sin descuento por línea), envío 11.900 con
      //     IVA 1.900 → envío neto 10.000.
      //  #2 subtotal 50.000 (una línea sin categoría con descuento propio
      //     5.000), sin envío.
      const orders = [
        {
          subtotal: 100000,
          discount: 10000,
          shipping: 11900,
          shipping_tax: 1900,
          lines: [
            { category: 3, total_price: 60000, discount_amount: null },
            { category: 7, total_price: 40000, discount_amount: null },
          ],
        },
        {
          subtotal: 50000,
          discount: 5000,
          shipping: 0,
          shipping_tax: 0,
          lines: [{ category: 0, total_price: 50000, discount_amount: 5000 }],
        },
      ];
      // Lo que devuelve el SQL, construido con la regla del contrato.
      const byCategory = new Map<number, number>();
      for (const order of orders) {
        const parts = apportionOrderRevenue(
          order.subtotal - order.discount,
          order.lines.map(lineRevenueWeight),
        );
        order.lines.forEach((line, i) =>
          byCategory.set(
            line.category,
            (byCategory.get(line.category) ?? 0) + parts[i],
          ),
        );
      }
      expect(Object.fromEntries(byCategory)).toEqual({
        3: 54000,
        7: 36000,
        0: 45000,
      });
      queryRaw.mockResolvedValue([
        sqlRow(3, 'Bebidas', 6, '54000.00'),
        sqlRow(7, 'Snacks', 4, '36000.00'),
        sqlRow(null, null, 1, '45000.00'),
        shippingRow('10000.00'),
      ]);

      const rows = (await service.getSalesByCategory(QUERY as any)) as any[];

      const resumen = computeOperatingRevenue({
        subtotal: 150000,
        discounts: 15000,
        shipping: 11900,
        shipping_tax: 1900,
        tax: 0,
      });
      expect(resumen).toBe(145000);
      expect(rows.reduce((sum, row) => sum + row.revenue, 0)).toBe(resumen);
      // Categorías por ingreso; «Envío» al final y marcada como no atribuible.
      expect(
        rows.map((r) => [r.category_id, r.category_name, r.revenue, r.attributable]),
      ).toEqual([
        [3, 'Bebidas', 54000, true],
        [0, 'Sin categoría', 45000, true],
        [7, 'Snacks', 36000, true],
        [-1, 'Envío', 10000, false],
      ]);
      expect(Math.abs(percentageSum(rows) - 100)).toBeLessThanOrEqual(0.01);
    });

    it('sin envío en el período no emite la fila «Envío»', async () => {
      queryRaw.mockResolvedValue([
        sqlRow(3, 'Bebidas', 1, '1000.00'),
        shippingRow('0.00'),
      ]);
      const rows = (await service.getSalesByCategory(QUERY as any)) as any[];
      expect(rows.map((r) => r.category_id)).toEqual([3]);
    });

    it('reparte los centavos para que Σ filas sea exactamente el total redondeado', async () => {
      // Una orden de 100,00 repartida en tres líneas iguales: 33,333… cada una.
      queryRaw.mockResolvedValue([
        sqlRow(1, 'A', 1, '33.3333333333'),
        sqlRow(2, 'B', 1, '33.3333333333'),
        sqlRow(3, 'C', 1, '33.3333333334'),
      ]);
      const rows = (await service.getSalesByCategory(QUERY as any)) as any[];
      expect(rows.reduce((sum, row) => sum + Math.round(row.revenue * 100), 0)).toBe(10000);
    });

    it('cuenta un producto de 2 categorías una sola vez: las partes suman el total y los % suman 100', async () => {
      // Período: Gaseosa (categorías 3 «Bebidas» y 7 «Snacks») vende 60.000;
      // Papas (solo «Snacks») 30.000; una línea sin categoría 10.000. Total del
      // período = 100.000. Con la regresión «Bebidas» y «Snacks» recibían la
      // gaseosa completa: 60 % + 90 % + 10 % = 160 %.
      queryRaw.mockResolvedValue([
        sqlRow(3, 'Bebidas', 6, '60000.00'),
        sqlRow(7, 'Snacks', 3, '30000.00'),
        sqlRow(null, null, 1, '10000.00'),
      ]);

      const rows = (await service.getSalesByCategory(QUERY as any)) as any[];

      expect(rows).toEqual([
        {
          category_id: 3,
          category_name: 'Bebidas',
          units_sold: 6,
          revenue: 60000,
          percentage_of_total: 60,
          attributable: true,
          attribution_policy: 'primary',
        },
        {
          category_id: 7,
          category_name: 'Snacks',
          units_sold: 3,
          revenue: 30000,
          percentage_of_total: 30,
          attributable: true,
          attribution_policy: 'primary',
        },
        {
          category_id: 0,
          category_name: 'Sin categoría',
          units_sold: 1,
          revenue: 10000,
          percentage_of_total: 10,
          attributable: true,
          attribution_policy: 'primary',
        },
      ]);
      expect(rows.reduce((sum, row) => sum + row.revenue, 0)).toBe(100000);
      expect(percentageSum(rows)).toBe(100);
    });

    it('los % suman 100 (±0,01) aunque el redondeo individual se desvíe (6 categorías iguales)', async () => {
      queryRaw.mockResolvedValue(
        [1, 2, 3, 4, 5, 6].map((id) => sqlRow(id, `Cat ${id}`, 1, '1000.00')),
      );

      const rows = (await service.getSalesByCategory(QUERY as any)) as any[];

      // round2 fila a fila daría 16.67 × 6 = 100.02.
      expect(Math.abs(percentageSum(rows) - 100)).toBeLessThanOrEqual(0.01);
      for (const row of rows) {
        expect(Math.abs(row.percentage_of_total - 100 / 6)).toBeLessThan(0.01);
      }
    });

    it('aplica el canal en la consulta cuando viene, y no filtra canal cuando no viene', async () => {
      await service.getSalesByCategory({ ...QUERY, channel: 'pos' } as any);
      const withChannel = capturedSql();
      expect(withChannel.text).toContain('AND o.channel = ?::order_channel_enum');
      expect(withChannel.values).toContain('pos');

      queryRaw.mockClear();
      await service.getSalesByCategory(QUERY as any);
      expect(capturedSql().text).not.toContain('o.channel');
    });

    it('ventana en hora de la tienda: el día local de Bogotá va de 05:00Z a 04:59:59.999Z', async () => {
      await service.getSalesByCategory(QUERY as any);

      const { text, values } = capturedSql();
      expect(text).toContain('o.created_at >= ?');
      expect(text).toContain('o.created_at <= ?');
      const dates = values.filter((v): v is Date => v instanceof Date);
      expect(dates.map((d) => d.toISOString())).toEqual([
        '2026-07-08T05:00:00.000Z',
        '2026-07-09T04:59:59.999Z',
      ]);
    });

    it('pagina igual que antes y calcula el % sobre TODAS las categorías, no sobre la página', async () => {
      queryRaw.mockResolvedValue([
        sqlRow(1, 'A', 5, '50000.00'),
        sqlRow(2, 'B', 2, '20000.00'),
        sqlRow(3, 'C', 2, '15000.00'),
        sqlRow(null, null, 1, '10000.00'),
        sqlRow(4, 'D', 1, '5000.00'),
      ]);

      const result = (await service.getSalesByCategory({
        ...QUERY,
        page: 2,
        limit: 2,
      } as any)) as any;

      expect(result.meta).toEqual({
        pagination: { total: 5, page: 2, limit: 2, total_pages: 3 },
      });
      expect(result.data.map((r: any) => r.category_id)).toEqual([3, 0]);
      expect(result.data.map((r: any) => r.percentage_of_total)).toEqual([15, 10]);
      expect(result.data.every((r: any) => r.attribution_policy === 'primary')).toBe(true);
    });

    it('sin paginación devuelve el arreglo plano recortado por limit', async () => {
      queryRaw.mockResolvedValue([
        sqlRow(1, 'A', 5, '50000.00'),
        sqlRow(2, 'B', 2, '30000.00'),
        sqlRow(3, 'C', 2, '20000.00'),
      ]);

      const rows = (await service.getSalesByCategory({
        ...QUERY,
        limit: 2,
      } as any)) as any[];

      expect(Array.isArray(rows)).toBe(true);
      expect(rows.map((r) => r.category_id)).toEqual([1, 2]);
      // El % sigue siendo sobre el total del período (100.000).
      expect(rows.map((r) => r.percentage_of_total)).toEqual([50, 30]);
    });

    it('sin ventas devuelve un arreglo vacío; con ingreso cero no inventa porcentajes (0, no NaN)', async () => {
      const empty = await service.getSalesByCategory(QUERY as any);
      expect(empty).toEqual([]);

      queryRaw.mockResolvedValue([sqlRow(1, 'Cortesías', 2, '0.00')]);
      const [row] = (await service.getSalesByCategory(QUERY as any)) as any[];
      expect(row.revenue).toBe(0);
      expect(row.percentage_of_total).toBe(0);
    });
  });

  describe('getSalesByUser (QUI-551)', () => {
    it('aggregates sales by seller, computes avg_order, and handles unassigned sellers', async () => {
      prisma.orders.findMany.mockResolvedValue([
        {
          id: 1,
          created_at: new Date('2026-07-08T10:00:00.000Z'),
          grand_total: 200,
          created_by_user_id: 10,
          users_orders_created_by: {
            id: 10,
            first_name: 'Carlos',
            last_name: 'Vendedor',
            email: 'carlos@vendix.com',
          },
          order_items: [{ quantity: 2 }, { quantity: 1 }],
        },
        {
          id: 2,
          created_at: new Date('2026-07-08T12:00:00.000Z'),
          grand_total: 100,
          created_by_user_id: 10,
          users_orders_created_by: {
            id: 10,
            first_name: 'Carlos',
            last_name: 'Vendedor',
            email: 'carlos@vendix.com',
          },
          order_items: [{ quantity: 1 }],
        },
        {
          id: 3,
          created_at: new Date('2026-07-08T15:00:00.000Z'),
          grand_total: 150,
          created_by_user_id: null,
          users_orders_created_by: null,
          order_items: [{ quantity: 3 }],
        },
      ] as any);

      const result = await service.getSalesByUser({ page: 1, limit: 10 } as any);

      expect(result.data).toHaveLength(2);
      expect(result.meta.pagination.total).toBe(2);
      expect(result.meta.truncated).toBe(false);

      const carlos = result.data.find((r) => r.user_id === 10);
      expect(carlos).toBeDefined();
      expect(carlos!.user_name).toBe('Carlos Vendedor');
      expect(carlos!.user_email).toBe('carlos@vendix.com');
      expect(carlos!.orders_count).toBe(2);
      expect(carlos!.items_sold).toBe(4);
      expect(carlos!.grand_total).toBe(300);
      expect(carlos!.avg_order).toBe(150);

      const unassigned = result.data.find((r) => r.user_id === null);
      expect(unassigned).toBeDefined();
      expect(unassigned!.user_name).toBe('Sin asignar');
      expect(unassigned!.orders_count).toBe(1);
      expect(unassigned!.items_sold).toBe(3);
      expect(unassigned!.grand_total).toBe(150);
      expect(unassigned!.avg_order).toBe(150);
    });

    it('flags truncated when orders.length >= 10_000', async () => {
      const orders = Array(10_000).fill({
        id: 1,
        created_at: new Date('2026-07-08T10:00:00.000Z'),
        grand_total: 100,
        created_by_user_id: 1,
        users_orders_created_by: { id: 1, first_name: 'A', last_name: 'B', email: 'a@b.c' },
        order_items: [{ quantity: 1 }],
      });
      prisma.orders.findMany.mockResolvedValue(orders as any);
      const result = await service.getSalesByUser({ page: 1, limit: 10 } as any);
      expect(result.meta.truncated).toBe(true);
    });

    it('excludes orders created by users with the customer role (ecommerce clients)', async () => {
      // Mock vacío — lo importante es validar la cláusula where enviada a Prisma.
      prisma.orders.findMany.mockResolvedValue([] as any);
      await service.getSalesByUser({ page: 1, limit: 10 } as any);

      const { where } = prisma.orders.findMany.mock.calls[0][0] as any;
      expect(where.store_id).toBe(1);
      expect(where.OR).toEqual([
        { seller_user_id: { not: null } },
        {
          seller_user_id: null,
          created_by_user_id: { not: null },
          users_orders_created_by: staffCreatorWhere(1),
        },
      ]);
      expect(where.payments).toBeUndefined();
    });

    it('QUI-1284: la venta es del dueño del código, no de quien la registró, y muestra lo devuelto', async () => {
      const ana = { id: 2, first_name: 'Ana', last_name: 'Ruiz', email: 'ana@x.co' };
      const juan = { id: 3, first_name: 'Juan', last_name: 'Paz', email: 'juan@x.co' };
      const base = { created_at: new Date(), order_items: [{ quantity: 1 }], created_by_user_id: 3, users_orders_created_by: juan };
      const orders = [
        { ...base, id: 1, grand_total: 100, seller_user_id: 2, users_orders_seller: ana, refunds: [{ amount: 30 }] },
        { ...base, id: 2, grand_total: 50, seller_user_id: null, users_orders_seller: null, refunds: [] },
      ];
      prisma.orders.findMany.mockResolvedValue(orders as any);

      const { data } = await service.getSalesByUser({ page: 1, limit: 10 } as any);
      expect(data).toEqual([
        expect.objectContaining({ user_id: 2, user_name: 'Ana Ruiz', orders_count: 1, grand_total: 100, refunded_total: 30, net_total: 70 }),
        expect.objectContaining({ user_id: 3, user_name: 'Juan Paz', orders_count: 1, grand_total: 50, refunded_total: 0, net_total: 50 }),
      ]);

      // El archivo trae los mismos vendedores y los mismos valores.
      const exported = await service.getSalesByUserForExport({} as any);
      expect(exported.summary).toEqual(data);
    });

    it('QUI-1397: el dinero devuelto como descuento ya bajó la venta y el que se debe no la baja', async () => {
      const ana = { id: 2, first_name: 'Ana', last_name: 'Ruiz', email: 'ana@x.co' };
      const base = { created_at: new Date(), order_items: [{ quantity: 1 }], seller_user_id: 2, users_orders_seller: ana };
      prisma.orders.findMany.mockResolvedValue([
        { ...base, id: 1, grand_total: 80, refunds: [{ amount: 20, order_effect: 'discount', order_discount_amount: 20 }] },
        { ...base, id: 2, grand_total: 100, refunds: [{ amount: 20, order_effect: 'owed', order_discount_amount: 0 }] },
      ] as any);

      const { data } = await service.getSalesByUser({ page: 1, limit: 10 } as any);
      expect(data[0]).toMatchObject({ grand_total: 180, refunded_total: 0, net_total: 180 });
    });

    it('QUI-1284: filtra por vendedor y por quién cobró', async () => {
      prisma.orders.findMany.mockResolvedValue([] as any);
      await service.getSalesByUser({ seller_user_id: [2], collected_by_user_id: [3] } as any);
      const { where } = prisma.orders.findMany.mock.calls[0][0] as any;
      expect(where.OR[0]).toEqual({ seller_user_id: { in: [2] } });
      expect(where.OR[1]).toMatchObject({ seller_user_id: null, created_by_user_id: { in: [2] } });
      expect(where.payments.some.OR[0]).toEqual({ collected_by_user_id: { in: [3] } });
    });
  });

  describe('getSalesByUserForExport (QUI-551)', () => {
    it('returns 3 sheets (summary, byBrand, bySupplier) with matching totals', async () => {
      prisma.orders.findMany.mockResolvedValue([
        {
          id: 101,
          created_at: new Date('2026-07-08T10:00:00.000Z'),
          grand_total: 500,
          created_by_user_id: 20,
          users_orders_created_by: {
            id: 20,
            first_name: 'Laura',
            last_name: 'Gómez',
            email: 'laura@vendix.com',
          },
          order_items: [
            {
              id: 1,
              order_id: 101,
              quantity: 2,
              total_price: 300,
              products: {
                id: 50,
                brands: { name: 'Nike' },
                supplier_products: [
                  { is_preferred: true, suppliers: { name: 'Distribuidora Central' } },
                ],
              },
            },
            {
              id: 2,
              order_id: 101,
              quantity: 1,
              total_price: 200,
              products: {
                id: 51,
                brands: null,
                supplier_products: [],
              },
            },
          ],
        },
      ] as any);

      const exportData = await service.getSalesByUserForExport({} as any);

      expect(exportData.summary).toHaveLength(1);
      expect(exportData.summary[0].user_name).toBe('Laura Gómez');
      expect(exportData.summary[0].orders_count).toBe(1);
      expect(exportData.summary[0].items_sold).toBe(3);
      expect(exportData.summary[0].grand_total).toBe(500);

      expect(exportData.byBrand).toHaveLength(2);
      const nike = exportData.byBrand.find((b) => b.brand_name === 'Nike');
      expect(nike).toBeDefined();
      expect(nike!.items_sold).toBe(2);
      expect(nike!.grand_total).toBe(300);

      const noBrand = exportData.byBrand.find((b) => b.brand_name === 'Sin marca');
      expect(noBrand).toBeDefined();
      expect(noBrand!.items_sold).toBe(1);
      expect(noBrand!.grand_total).toBe(200);

      expect(exportData.bySupplier).toHaveLength(2);
      const supplier1 = exportData.bySupplier.find(
        (s) => s.supplier_name === 'Distribuidora Central',
      );
      expect(supplier1).toBeDefined();
      expect(supplier1!.items_sold).toBe(2);
      expect(supplier1!.grand_total).toBe(300);

      const noSupplier = exportData.bySupplier.find(
        (s) => s.supplier_name === 'Sin proveedor',
      );
      expect(noSupplier).toBeDefined();
      expect(noSupplier!.items_sold).toBe(1);
      expect(noSupplier!.grand_total).toBe(200);
      expect(exportData.truncated).toBe(false);
    });

    it('preserves correct last_order_date irrespective of batch order processing sequence in export', async () => {
      // Order 200 has older created_at than order 100, but higher ID
      prisma.orders.findMany.mockResolvedValue([
        {
          id: 200,
          created_at: new Date('2026-07-01T10:00:00.000Z'),
          grand_total: 100,
          created_by_user_id: 15,
          users_orders_created_by: { id: 15, first_name: 'Mateo', last_name: 'Ríos', email: 'mateo@vendix.com' },
          order_items: [{ quantity: 1, total_price: 100, products: null }],
        },
        {
          id: 100,
          created_at: new Date('2026-07-15T18:30:00.000Z'),
          grand_total: 250,
          created_by_user_id: 15,
          users_orders_created_by: { id: 15, first_name: 'Mateo', last_name: 'Ríos', email: 'mateo@vendix.com' },
          order_items: [{ quantity: 2, total_price: 250, products: null }],
        },
      ] as any);

      const exportData = await service.getSalesByUserForExport({} as any);
      expect(exportData.summary[0].last_order_date).toEqual(new Date('2026-07-15T18:30:00.000Z'));
      expect(exportData.summary[0].grand_total).toBe(350);
      expect(exportData.truncated).toBe(false);
    });
  });

  describe('getTipsByWaiter (QUI-1293: descuenta la propina devuelta)', () => {
    const waiter = { id: 7, first_name: 'Ana', last_name: 'Mesa', email: 'ana@example.com' };
    const tipped = (id: number, tip: number, refunds: unknown[]) => ({
      id,
      created_at: new Date('2026-07-08T15:30:00.000Z'),
      tip_amount: tip,
      tip_waiter_id: 7,
      users_orders_tip_waiter_idTousers: waiter,
      refunds,
    });

    it('resta lo devuelto y omite la orden cuya propina se devolvió toda', async () => {
      prisma.orders.findMany.mockResolvedValue([
        // Parcial 50 %: devolvió 5.650 de propina (residuo del reembolso con productos).
        tipped(1, 11300, [
          { amount: 62150, subtotal_refund: 56500, tax_refund: 0, shipping_refund: 0, refund_items: [{ id: 1 }] },
        ]),
        // Reembolso sin propina: el mesero la conserva entera.
        tipped(2, 1000, [
          { amount: 5000, subtotal_refund: 5000, tax_refund: 0, shipping_refund: 0, refund_items: [{ id: 2 }] },
        ]),
        // Propina devuelta por completo.
        tipped(3, 2000, [
          { amount: 12000, subtotal_refund: 10000, tax_refund: 0, shipping_refund: 0, refund_items: [{ id: 3 }] },
        ]),
      ]);

      const result = await service.getTipsByWaiter(QUERY as any);
      const row = result.data.find((r) => r.waiter_id === 7)!;
      expect(row.total_tips).toBe(5650 + 1000);
      expect(row.tipped_orders_count).toBe(2);
      expect(prisma.orders.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            refunds: expect.objectContaining({ where: { state: 'completed' } }),
          }),
        }),
      );
    });

    it('MINOR-1: un reembolso directo del pago no quita la propina al mesero, pero un reembolso solo de propina sí', async () => {
      prisma.orders.findMany.mockResolvedValue([
        // Reembolso directo del pago ($50.000, sin productos y desglose en 0):
        // supera la propina cobrada ($11.300), así que no se atribuye como propina.
        tipped(10, 11300, [
          { amount: 50000, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [] },
        ]),
        // Reembolso solo de propina ($5.000 de $11.300): sí descuenta $5.000.
        tipped(11, 11300, [
          { amount: 5000, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [] },
        ]),
      ]);

      const result = await service.getTipsByWaiter(QUERY as any);
      const row = result.data.find((r) => r.waiter_id === 7)!;
      expect(row.total_tips).toBe(11300 + 6300);
      expect(row.tipped_orders_count).toBe(2);
    });
  });
});
