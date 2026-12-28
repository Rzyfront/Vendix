import { FinancialAnalyticsCacheInvalidationListener } from '../listeners/financial-analytics-cache-invalidation.listener';
import {
  CASH_SESSIONS_EXPORT_CAP,
  FinancialAnalyticsService,
} from './financial-analytics.service';
import { Logger } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { Prisma } from '@prisma/client';

/**
 * Mock shape for StorePrismaService. Only the delegates touched by
 * FinancialAnalyticsService are declared; everything else is `any` so the
 * service constructor accepts it.
 */
type MockStorePrismaService = {
  orders: { aggregate: jest.Mock; findFirst: jest.Mock };
  order_items: { findMany: jest.Mock };
  refunds: {
    aggregate: jest.Mock;
    count?: jest.Mock;
    groupBy?: jest.Mock;
    findMany?: jest.Mock;
  };
  expenses: { aggregate: jest.Mock; findMany: jest.Mock };
  order_return_decisions: { groupBy?: jest.Mock; findMany: jest.Mock };
  cash_register_sessions: {
    findMany: jest.Mock;
    count: jest.Mock;
    aggregate: jest.Mock;
  };
  store_settings: { findFirst: jest.Mock };
  organizations: { findFirst: jest.Mock };
  accounting_entities: { findFirst: jest.Mock };
  withholding_calculations: { groupBy: jest.Mock };
  // QUI-630: getTaxSummary moved to $queryRaw. Each call returns the rows the
  // SQL would have produced; the first call is the GROUP BY for taxes, the
  // second is the taxable/exempt split.
  $queryRaw: jest.Mock;
  withoutScope: jest.Mock;
} & Partial<StorePrismaService>;

/**
 * Mirrors `FinancialAnalyticsService.round2` (round-half-away-from-zero, 2 dec)
 * so the reconciliation/rounding assertions below are exact instead of relying
 * on `toBeCloseTo`.
 */
const round2 = (value: number): number => {
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(value) + Number.EPSILON) * 100)) / 100;
};

describe('FinancialAnalyticsService', () => {
  let service: FinancialAnalyticsService;
  let prisma: MockStorePrismaService;

  const QUERY = { date_from: '2026-07-08', date_to: '2026-07-08' };

  beforeEach(() => {
    jest.clearAllMocks();

    prisma = {
      orders: { aggregate: jest.fn(), findFirst: jest.fn() },
      order_items: { findMany: jest.fn() },
      refunds: { aggregate: jest.fn() },
      expenses: { aggregate: jest.fn(), findMany: jest.fn() },
      order_return_decisions: { findMany: jest.fn().mockResolvedValue([]) },
      cash_register_sessions: {
        findMany: jest.fn(),
        count: jest.fn(),
        aggregate: jest.fn(),
      },
      store_settings: { findFirst: jest.fn() },
      organizations: { findFirst: jest.fn() },
      accounting_entities: { findFirst: jest.fn() },
      withholding_calculations: { groupBy: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn(),
      withoutScope: jest.fn(),
    } as MockStorePrismaService;

    // getStoreTimezone -> resolveStoreTimezone reads store_settings.findFirst.
    // Returning null yields DEFAULT_STORE_TIMEZONE ('America/Bogota'), so the
    // tz-aware parseDateRange path runs (the legacy UTC path is not used here).
    prisma.store_settings.findFirst.mockResolvedValue(null);
    prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });
    prisma.organizations.findFirst.mockResolvedValue({
      fiscal_scope: 'STORE',
      operating_scope: 'STORE',
      account_type: 'SINGLE_STORE',
    });
    prisma.accounting_entities.findFirst.mockResolvedValue({ id: 71 });

    // QUI-630: the unscoped prisma client returned by withoutScope() is the
    // surface that getTaxSummary calls $queryRaw on. Share the mock function
    // across both the top-level `prisma.$queryRaw` and the `withoutScope()`
    // client so each test can set up its own per-call responses via
    // `mockResolvedValueOnce` on a SINGLE jest.fn().
    const queryRawMock = prisma.$queryRaw;
    prisma.withoutScope.mockReturnValue({
      $queryRaw: queryRawMock,
    });
    // Default empty responses for the two queries; individual tests override
    // these with mockResolvedValueOnce.
    queryRawMock.mockResolvedValue([]);
    // Re-bind after the previous mockResolvedValue to keep the default in sync.
    prisma.withoutScope.mockReturnValue({ $queryRaw: queryRawMock });

    // Default currency lookup for the financial export (overridable per test).
    prisma.orders.findFirst.mockResolvedValue({ currency: 'COP' });

    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({
        organization_id: 12,
        store_id: 1,
        is_super_admin: false,
        is_owner: false,
      });

    // Cache mock: get() -> undefined forces a cache miss so the real compute
    // path runs and the existing assertions hold; set() is a no-op.
    const mockCache = {
      get: jest.fn().mockResolvedValue(undefined),
      set: jest.fn().mockResolvedValue(undefined),
    };
    service = new FinancialAnalyticsService(prisma as any, mockCache as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('getProfitLossSummary', () => {
    it('nets delivered + refunded in the same period to zero net_profit and zero operating_revenue (QUI-662)', async () => {
      prisma.orders.aggregate.mockResolvedValue({
        _sum: {
          subtotal_amount: 2500,
          discount_amount: 0,
          tax_amount: 0,
          shipping_cost: 0,
          grand_total: 2500,
        },
        _count: { id: 2 },
      });
      prisma.refunds.aggregate.mockResolvedValue({
        _sum: {
          amount: 2500,
          subtotal_refund: 2500,
          tax_refund: 0,
          shipping_refund: 0,
        },
      });
      prisma.expenses.aggregate.mockResolvedValue({ _sum: { amount: 0 } });

      const result = await service.getProfitLossSummary(QUERY as any);

      // QUI-662: the refund must also drop operating_revenue, not only net_profit
      // (operatingRevenue = 2500, refundSubtotal = 2500, refundShipping = 0).
      expect(result.revenue.operating_revenue).toBe(0);
      expect(result.bottom_line.net_profit).toBe(0);
      expect(result.bottom_line.order_count).toBe(2);
    });

    it('taxed freight: revenue and refund net out on the freight BASE; the freight tax goes to tax_collected', async () => {
      // Tarifa de envío $15.000 con INC 8 % incluido → base 13.888,89 + 1.111,11.
      // La orden se entrega y se devuelve completa (subtotal + envío bruto) en
      // el mismo período: el ingreso operativo debe cerrar en 0, no en +2×envío.
      prisma.orders.aggregate.mockResolvedValue({
        _sum: {
          subtotal_amount: 1000,
          discount_amount: 0,
          tax_amount: 190,
          shipping_cost: 15000,
          shipping_tax_amount: 1111.11,
          grand_total: 16190,
        },
        _count: { id: 1 },
      });
      prisma.refunds.aggregate.mockResolvedValue({
        _sum: {
          amount: 16190,
          subtotal_refund: 1000,
          tax_refund: 1301.11,
          shipping_refund: 15000,
        },
      });
      prisma.expenses.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      prisma.$queryRaw.mockImplementation((q: any) => {
        const text = Array.isArray(q) ? q.join('') : (q?.strings ?? []).join('');
        if (text.includes('shipping_tax_refund')) {
          return Promise.resolve([{ shipping_tax_refund: 1111.11 }]);
        }
        return Promise.resolve([{ cogs: 0 }]);
      });

      const result = await service.getProfitLossSummary(QUERY as any);

      expect(result.revenue.shipping_revenue).toBe(13888.89);
      expect(result.revenue.tax_collected).toBe(1301.11);
      // 1000 + 13.888,89 − 1000 − (15.000 − 1.111,11) = 0
      expect(result.revenue.operating_revenue).toBe(0);
    });

    it('untaxed freight refund is SUBTRACTED from operating revenue (never added back)', async () => {
      prisma.orders.aggregate.mockResolvedValue({
        _sum: {
          subtotal_amount: 1000,
          discount_amount: 0,
          tax_amount: 0,
          shipping_cost: 500,
          shipping_tax_amount: 0,
          grand_total: 1500,
        },
        _count: { id: 1 },
      });
      prisma.refunds.aggregate.mockResolvedValue({
        _sum: {
          amount: 500,
          subtotal_refund: 0,
          tax_refund: 0,
          shipping_refund: 500,
        },
      });
      prisma.expenses.aggregate.mockResolvedValue({ _sum: { amount: 0 } });

      const result = await service.getProfitLossSummary(QUERY as any);

      // 1000 + 500 − 0 − 500 = 1000 (antes: 2000 por sumar el envío devuelto)
      expect(result.revenue.operating_revenue).toBe(1000);
    });

    it('QUI-662: cross-period refund makes operating_revenue negative (no base, refund in current period)', async () => {
      // Orders aggregate is called twice (current + previous). With the same
      // mock both calls return 0; the previous-period result has the same
      // operating_revenue = 0. Refund in BOTH periods = 2500 subtotal_refund
      // with 0 shipping_refund, so:
      //   current:  operatingRevenue = 0 - 2500 + 0 = -2500
      //   previous: previousOperatingRevenue = 0 (no orders)
      // We assert the current-period value to lock in the contract that a
      // cross-period refund moves operating_revenue negative (same asymmetry
      // as net_profit — the "real" cost of the refund is recognized here even
      // though the sale was elsewhere).
      prisma.orders.aggregate.mockResolvedValue({
        _sum: {
          subtotal_amount: 0,
          discount_amount: 0,
          tax_amount: 0,
          shipping_cost: 0,
          grand_total: 0,
        },
        _count: { id: 0 },
      });
      prisma.refunds.aggregate.mockResolvedValue({
        _sum: {
          amount: 2500,
          subtotal_refund: 2500,
          tax_refund: 0,
          shipping_refund: 0,
        },
      });
      prisma.expenses.aggregate.mockResolvedValue({ _sum: { amount: 0 } });

      const result = await service.getProfitLossSummary(QUERY as any);

      expect(result.revenue.operating_revenue).toBe(-2500);
    });

    it('QUI-662: emits total_invoiced (grand_total sum) and balance (invoiced - refunds - operating_expenses)', async () => {
      // 1 order, $25k base + $4.75k tax = $29.75k grand_total.
      // No refunds, $2k operating expenses. COGS is intentionally not in the
      // balance formula (asset-consumption charge, not a cash outflow).
      prisma.orders.aggregate.mockResolvedValue({
        _sum: {
          subtotal_amount: 25000,
          discount_amount: 0,
          tax_amount: 4750,
          shipping_cost: 0,
          grand_total: 29750,
        },
        _count: { id: 1 },
      });
      prisma.withoutScope.mockReturnValue({
        $queryRaw: jest.fn().mockResolvedValue([{ cogs: 0 }]),
      });
      prisma.refunds.aggregate.mockResolvedValue({
        _sum: {
          amount: 0,
          subtotal_refund: 0,
          tax_refund: 0,
          shipping_refund: 0,
        },
      });
      prisma.expenses.aggregate.mockResolvedValue({ _sum: { amount: 2000 } });

      const result = await service.getProfitLossSummary(QUERY as any);

      expect(result.revenue.total_invoiced).toBe(29750);
      // balance = total_invoiced - refundAmount - operating_expenses
      //        = 29750 - 0 - 2000 = 27750
      expect(result.bottom_line.balance).toBe(27750);
      // Previous period inherits the same mock (no separate `Once` for it),
      // so previousBalance == currentBalance == 27750 and growth is 0.
      expect(result.comparison.balance_growth).toBe(0);
    });

    it('regression: refunded-only period yields net_profit 0 (not -2500)', async () => {
      // Pre-fix: 'refunded' was excluded from revenue, so this returned -2500.
      prisma.orders.aggregate.mockResolvedValue({
        _sum: {
          subtotal_amount: 2500,
          discount_amount: 0,
          tax_amount: 0,
          shipping_cost: 0,
          grand_total: 2500,
        },
        _count: { id: 1 },
      });
      prisma.refunds.aggregate.mockResolvedValue({
        _sum: {
          amount: 2500,
          subtotal_refund: 2500,
          tax_refund: 0,
          shipping_refund: 0,
        },
      });
      prisma.expenses.aggregate.mockResolvedValue({ _sum: { amount: 0 } });

      const result = await service.getProfitLossSummary(QUERY as any);

      expect(result.revenue.gross_revenue).toBe(2500);
      expect(result.refunds.subtotal_refunds).toBe(2500);
      expect(result.bottom_line.net_profit).toBe(0);
      expect(result.bottom_line.order_count).toBe(1);
    });

    it('computes net_profit for a delivered-only period', async () => {
      prisma.orders.aggregate.mockResolvedValue({
        _sum: {
          subtotal_amount: 2500,
          discount_amount: 0,
          tax_amount: 0,
          shipping_cost: 0,
          grand_total: 2500,
        },
        _count: { id: 1 },
      });
      // COGS = 1000
      prisma.withoutScope.mockReturnValue({
        $queryRaw: jest.fn().mockResolvedValue([{ cogs: 1000 }]),
      });
      prisma.refunds.aggregate.mockResolvedValue({
        _sum: {
          amount: 0,
          subtotal_refund: 0,
          tax_refund: 0,
          shipping_refund: 0,
        },
      });
      prisma.expenses.aggregate.mockResolvedValue({ _sum: { amount: 0 } });

      const result = await service.getProfitLossSummary(QUERY as any);

      expect(result.revenue.gross_revenue).toBe(2500);
      expect(result.costs.cost_of_goods_sold).toBe(1000);
      expect(result.bottom_line.net_profit).toBe(1500);
    });

    it('locks in cross-period refund asymmetry: no revenue this period -> net_profit -2500', async () => {
      prisma.orders.aggregate.mockResolvedValue({
        _sum: {
          subtotal_amount: 0,
          discount_amount: 0,
          tax_amount: 0,
          shipping_cost: 0,
          grand_total: 0,
        },
        _count: { id: 0 },
      });
      prisma.refunds.aggregate.mockResolvedValue({
        _sum: {
          amount: 2500,
          subtotal_refund: 2500,
          tax_refund: 0,
          shipping_refund: 0,
        },
      });
      prisma.expenses.aggregate.mockResolvedValue({ _sum: { amount: 0 } });

      const result = await service.getProfitLossSummary(QUERY as any);

      expect(result.revenue.gross_revenue).toBe(0);
      expect(result.refunds.subtotal_refunds).toBe(2500);
      expect(result.bottom_line.net_profit).toBe(-2500);
    });

    it('DATA-CELL-1: every monetary output is rounded to 2 decimals (no float artifacts)', async () => {
      prisma.orders.aggregate.mockResolvedValue({
        _sum: {
          subtotal_amount: 1234.567,
          discount_amount: 34.561,
          tax_amount: 0,
          shipping_cost: 0,
          grand_total: 1200.006,
        },
        _count: { id: 3 },
      });
      prisma.withoutScope.mockReturnValue({
        $queryRaw: jest.fn().mockResolvedValue([{ cogs: 200.123 }]),
      });
      prisma.refunds.aggregate.mockResolvedValue({
        _sum: {
          amount: 0,
          subtotal_refund: 0,
          tax_refund: 0,
          shipping_refund: 0,
        },
      });
      prisma.expenses.aggregate.mockResolvedValue({ _sum: { amount: 0 } });

      const result = await service.getProfitLossSummary(QUERY as any);

      // Exact expected 2-decimal values (raw math rounded only at output).
      expect(result.revenue.gross_revenue).toBe(1234.57);
      expect(result.revenue.discounts).toBe(34.56);
      expect(result.revenue.net_revenue).toBe(1200.01);
      expect(result.costs.cost_of_goods_sold).toBe(200.12);
      expect(result.costs.gross_profit).toBe(999.88);
      expect(result.bottom_line.net_profit).toBe(999.88);

      // Generic invariant: no emitted number carries >2 decimals / float noise.
      // QUI-662: include the new fields in the same invariant.
      const numbers = [
        result.revenue.gross_revenue,
        result.revenue.discounts,
        result.revenue.net_revenue,
        result.revenue.shipping_revenue,
        result.revenue.operating_revenue,
        result.revenue.total_invoiced,
        result.revenue.tax_collected,
        result.costs.cost_of_goods_sold,
        result.costs.gross_profit,
        result.costs.gross_margin,
        result.refunds.total_refunds,
        result.refunds.subtotal_refunds,
        result.refunds.tax_refunds,
        result.refunds.shipping_refunds,
        result.operating_expenses,
        result.bottom_line.net_profit,
        result.bottom_line.net_margin,
        result.bottom_line.balance,
      ];
      for (const n of numbers) {
        expect(n).toBe(round2(n));
      }
    });
  });

  // QUI-1017 — el COGS del P&L multiplica el costo por las unidades de STOCK
  // realmente movidas. Una venta por peso legado guarda quantity = 1 y los
  // gramos en stock_units_consumed; una línea QUI-978 guarda la cantidad ya en
  // unidad de stock y stock_units_consumed = NULL (sin doble conteo).
  describe('getProfitLossSummary — costo en unidades de stock (QUI-1017)', () => {
    const sqlOf = (args: unknown[]): string => {
      const [first, ...values] = args;
      if (!Array.isArray(first)) return (first as { sql: string }).sql;
      return Prisma.sql(
        first as unknown as TemplateStringsArray,
        ...(values as never[]),
      ).sql;
    };

    /** Evalúa la fórmula de COGS que el SQL usa sobre filas en memoria. */
    const cogsOf = (
      rows: Array<{
        quantity: number;
        stock_units_consumed: number | null;
        cost_price: number | null;
      }>,
    ) =>
      rows.reduce(
        (sum, r) =>
          sum + (r.stock_units_consumed ?? r.quantity) * (r.cost_price ?? 0),
        0,
      );

    beforeEach(() => {
      prisma.orders.aggregate.mockResolvedValue({
        _sum: {
          subtotal_amount: 0,
          discount_amount: 0,
          tax_amount: 0,
          shipping_cost: 0,
          grand_total: 0,
        },
        _count: { id: 0 },
      });
      prisma.refunds.aggregate.mockResolvedValue({
        _sum: { amount: 0, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0 },
      });
      prisma.expenses.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    });

    it('todas las consultas de COGS (base y prorrateada por caja) usan COALESCE(stock_units_consumed, quantity)', async () => {
      await service.getProfitLossSummary(QUERY as any);

      const cogsSql = prisma.$queryRaw.mock.calls
        .map((call: unknown[]) => sqlOf(call))
        .filter((sql: string) => /AS cogs/.test(sql));

      // aggregateCogs y aggregateCashIncome, cada uno actual + anterior. El
      // acumulado no usa costo y no lo calcula (QUI-1396).
      expect(cogsSql.length).toBe(4);
      for (const sql of cogsSql) {
        expect(sql).toContain(
          '(COALESCE(oi.stock_units_consumed, oi.quantity) * COALESCE(oi.cost_price, 0))',
        );
        expect(sql).not.toMatch(/oi\.quantity \* COALESCE\(oi\.cost_price/);
      }
    });

    it('QUI-1311: el costo de lo reembolsado sigue contando si la orden se cancela después', async () => {
      await service.getProfitLossSummary(QUERY as any);

      const costSql = prisma.$queryRaw.mock.calls
        .map((call: unknown[]) => sqlOf(call))
        .filter((sql: string) => /AS cogs|AS restocked_cogs/.test(sql));

      // Los cuatro de arriba y el costo repuesto (causación, caja y caja anterior).
      expect(costSql.length).toBe(7);
      for (const sql of costSql) {
        expect(sql).toMatch(/oi\.cancelled_at IS NULL\)?\s+OR EXISTS \(\s+SELECT 1 FROM order_events oe/);
        expect(sql).toContain("oe.payload->>'refunded' = 'true'");
      }
    });

    it('línea de peso legado: costo = gramos × costo por gramo, no 1 × costo', () => {
      // 180 g de carne a $30/g: quantity 1 (una pesada), 180 g consumidos.
      expect(
        cogsOf([{ quantity: 1, stock_units_consumed: 180, cost_price: 30 }]),
      ).toBe(5400);
    });

    it('línea QUI-978: cantidad ya en unidad de stock, no se cuenta dos veces', () => {
      // 500 g vendidos con UoM de venta: quantity 500, stock_units_consumed NULL.
      expect(
        cogsOf([{ quantity: 500, stock_units_consumed: null, cost_price: 30 }]),
      ).toBe(15000);
    });

    it('el COGS consultado llega tal cual al P&L', async () => {
      prisma.$queryRaw.mockImplementation((...args: unknown[]) => {
        const sql = sqlOf(args);
        if (/AS cogs/.test(sql) && !/paid_per_order/.test(sql)) {
          return Promise.resolve([
            {
              cogs: cogsOf([
                { quantity: 1, stock_units_consumed: 180, cost_price: 30 },
                { quantity: 500, stock_units_consumed: null, cost_price: 30 },
              ]),
              units: 501,
              units_without_cost: 0,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const result = await service.getProfitLossSummary(QUERY as any);

      expect(result.costs.cost_of_goods_sold).toBe(20400);
    });

    it('QUI-576: base caja prorratea por lo SALDADO (amount + withheld_amount), no sólo lo cobrado', async () => {
      await service.getProfitLossSummary(QUERY as any);

      const cashSql = prisma.$queryRaw.mock.calls
        .map((call: unknown[]) => sqlOf(call))
        .filter((sql: string) => /paid_per_order/.test(sql));

      expect(cashSql.length).toBeGreaterThanOrEqual(1);
      for (const sql of cashSql) {
        expect(sql).toContain('p.amount + p.withheld_amount AS income');
        expect(sql).not.toMatch(/p\.amount AS income/);
      }
    });
  });

  describe('reembolso antes de entregar: no se resta dos veces', () => {
    const sqlOf = (args: unknown[]): string => {
      const [first, ...values] = args;
      if (!Array.isArray(first)) return (first as { sql: string }).sql;
      return Prisma.sql(
        first as unknown as TemplateStringsArray,
        ...(values as never[]),
      ).sql;
    };

    /** Órdenes del período ya recalculadas + reembolsos + parte de líneas canceladas. */
    const arrange = (
      order: { subtotal: number; tax: number; shipping?: number },
      refund: { subtotal: number; tax: number; shipping?: number },
      cancelled: { amount: number; tax: number; shipping?: number },
    ) => {
      const shipping = order.shipping ?? 0;
      const shippingRefund = refund.shipping ?? 0;
      prisma.orders.aggregate.mockResolvedValue({
        _sum: {
          subtotal_amount: order.subtotal,
          discount_amount: 0,
          tax_amount: order.tax,
          shipping_cost: shipping,
          shipping_tax_amount: 0,
          grand_total: order.subtotal + order.tax + shipping,
        },
        _count: { id: 1 },
      });
      prisma.refunds.aggregate.mockResolvedValue({
        _sum: {
          amount: refund.subtotal + refund.tax + shippingRefund,
          subtotal_refund: refund.subtotal,
          tax_refund: refund.tax,
          shipping_refund: shippingRefund,
        },
      });
      prisma.expenses.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      prisma.$queryRaw.mockImplementation((...args: unknown[]) => {
        const sql = sqlOf(args);
        if (/AS cancelled_amount/.test(sql)) {
          return Promise.resolve([
            {
              cancelled_amount: cancelled.amount,
              cancelled_subtotal: cancelled.amount - cancelled.tax - (cancelled.shipping ?? 0),
              cancelled_tax: cancelled.tax,
              cancelled_shipping_base: cancelled.shipping ?? 0,
            },
          ]);
        }
        if (/AS total_tax/.test(sql)) {
          return Promise.resolve([
            { tax_type: 'iva', tax_name: 'IVA', tax_rate: 0.25, is_compound: false, total_tax: order.tax, taxable_amount: order.subtotal },
          ]);
        }
        return Promise.resolve([]);
      });
    };

    // Orden de 100 (80 + 20 de IVA); la línea devuelta vale 30 (24 + 6).
    it.each([
      ['parcial: quedan 70', { subtotal: 56, tax: 14 }, { subtotal: 24, tax: 6 }, { amount: 30, tax: 6 }, 70, 56, 14],
      ['total: queda 0', { subtotal: 0, tax: 0 }, { subtotal: 80, tax: 20 }, { amount: 100, tax: 20 }, 0, 0, 0],
      ['tras la entrega: igual que antes', { subtotal: 80, tax: 20 }, { subtotal: 24, tax: 6 }, { amount: 0, tax: 0 }, 70, 56, 14],
      ['ambos tipos: 30 antes y 10 después', { subtotal: 56, tax: 14 }, { subtotal: 32, tax: 8 }, { amount: 30, tax: 6 }, 60, 48, 12],
      ['el envío devuelto se sigue restando', { subtotal: 56, tax: 14, shipping: 10 }, { subtotal: 24, tax: 6, shipping: 3 }, { amount: 30, tax: 6 }, 77, 63, 14],
      // QUI-1311: la orden cancelada ya no suma venta ni envío; su reembolso completo no se resta.
      ['orden devuelta con envío y luego cancelada: queda 0', { subtotal: 0, tax: 0 }, { subtotal: 80, tax: 20, shipping: 10 }, { amount: 110, tax: 20, shipping: 10 }, 0, 0, 0],
      // QUI-1397: venta de 100 pagada con 105 y devuelta completa; los 5 de más nunca fueron venta.
      ['devuelta con dinero de más: queda 0, no −5', { subtotal: 80, tax: 20 }, { subtotal: 85, tax: 20 }, { amount: 5, tax: 0 }, 0, 0, 0],
    ])('%s', async (_name, order, refund, cancelled, balance, revenue, netTax) => {
      arrange(order, refund, cancelled);

      const pl = await service.getProfitLossSummary(QUERY as any);
      const tax = await service.getTaxSummary(QUERY as any);

      expect(pl.bottom_line.balance).toBe(balance);
      expect(pl.comparison.balance).toBe(balance);
      expect(pl.revenue.operating_revenue).toBe(revenue);
      expect(pl.comparison.operating_revenue).toBe(revenue);
      expect(pl.bottom_line.net_profit).toBe(revenue);
      expect(tax.net_tax).toBe(netTax);
      // En el Estado de Resultados lo devuelto se sigue informando completo.
      expect(pl.refunds.tax_refunds).toBe(refund.tax);
      // QUI-1418: «Cobrados» menos «Devueltos» es el neto que se muestra.
      expect(tax.total_tax_refunded).toBe(refund.tax - cancelled.tax);
      expect(tax.total_tax_collected - tax.total_tax_refunded).toBe(tax.net_tax);
    });

    it('la consulta de líneas canceladas filtra tienda, estado y período', async () => {
      await service.getTaxSummary(QUERY as any);

      const sql = prisma.$queryRaw.mock.calls
        .map((call: unknown[]) => sqlOf(call))
        .find((s: string) => /AS cancelled_amount/.test(s));
      expect(sql).toContain('oi.cancelled_at IS NOT NULL');
      // QUI-1397: lo que quedó como descuento ya bajó el total de la orden.
      expect(sql).toContain('COALESCE(line.amount, 0) + unsold.amount + COALESCE(r.order_discount_amount, 0)');
      expect(sql).toContain('o.store_id =');
      expect(sql).toContain('r.created_at >=');
      // QUI-1397: lo que nunca fue venta tampoco se resta, sin pasar del subtotal devuelto.
      expect(sql).toContain('COALESCE(line.amount, 0) + unsold.amount');
      expect(sql).toContain('LEAST(unsold.amount, COALESCE(r.subtotal_refund, 0))');
    });

    it('panel: la venta cobrada conserva el impuesto y el total de la línea reembolsada', async () => {
      arrange({ subtotal: 56, tax: 14 }, { subtotal: 24, tax: 6 }, { amount: 30, tax: 6 });
      await service.getProfitLossSummary(QUERY as any);

      const cash = prisma.$queryRaw.mock.calls
        .map((call: unknown[]) => sqlOf(call))
        .filter((s: string) => /paid_per_order/.test(s));
      // Actual y anterior.
      expect(cash.length).toBe(2);
      for (const sql of cash) {
        expect(sql).toContain('o.grand_total + COALESCE(cr.amount, 0)');
        expect(sql).toContain('+ COALESCE(cr.tax, 0)');
      }
    });
  });

  describe('getProfitLossSummary — reembolsos que vuelven al inventario (QUI-1056)', () => {
    const sqlOf = (args: unknown[]): string => {
      const [first, ...values] = args;
      if (!Array.isArray(first)) return (first as { sql: string }).sql;
      return Prisma.sql(
        first as unknown as TemplateStringsArray,
        ...(values as never[]),
      ).sql;
    };

    beforeEach(() => {
      // Venta de $100.000 (costo $60.000) entregada y reembolsada completa en
      // el mismo período, con la mercancía devuelta al inventario.
      prisma.orders.aggregate.mockResolvedValue({
        _sum: {
          subtotal_amount: 100000,
          discount_amount: 0,
          tax_amount: 0,
          shipping_cost: 0,
          grand_total: 100000,
        },
        _count: { id: 1 },
      });
      prisma.refunds.aggregate.mockResolvedValue({
        _sum: {
          amount: 100000,
          subtotal_refund: 100000,
          tax_refund: 0,
          shipping_refund: 0,
        },
      });
      prisma.expenses.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    });

    const mockSql = (restocked: number, cashRestocked = restocked) =>
      prisma.$queryRaw.mockImplementation((...args: unknown[]) => {
        const sql = sqlOf(args);
        if (/AS restocked_cogs/.test(sql)) {
          const isCash = /processed_at/.test(sql);
          return Promise.resolve([
            { restocked_cogs: isCash ? cashRestocked : restocked },
          ]);
        }
        if (/paid_per_order/.test(sql)) {
          return Promise.resolve([
            { income: 100000, passthrough_tax: 0, cogs: 60000, units: 1, units_without_cost: 0, order_count: 1 },
          ]);
        }
        if (/AS cogs/.test(sql)) {
          return Promise.resolve([{ cogs: 60000, units: 1, units_without_cost: 0 }]);
        }
        if (/AS amount/.test(sql) && /refund_count/.test(sql)) {
          return Promise.resolve([
            { amount: 100000, subtotal_refund: 100000, tax_refund: 0, shipping_refund: 0, refund_count: 1 },
          ]);
        }
        return Promise.resolve([]);
      });

    it('restock: el costo vuelve y la orden cierra en cero', async () => {
      mockSql(60000);

      const result = await service.getProfitLossSummary(QUERY as any);

      expect(result.revenue.operating_revenue).toBe(0);
      expect(result.costs.gross_cost_of_goods_sold).toBe(60000);
      expect(result.costs.restocked_cogs).toBe(60000);
      expect(result.costs.cost_of_goods_sold).toBe(0);
      expect(result.costs.gross_profit).toBe(0);
      expect(result.bottom_line.net_profit).toBe(0);
    });

    it('QUI-1402: lo repuesto suma al costo y lo que volvió lo baja; en caja, según lo pagado', async () => {
      mockSql(60000);
      const sql = prisma.$queryRaw.getMockImplementation()!;
      // Volvieron 300 y el pedido está pagado a la mitad.
      prisma.$queryRaw.mockImplementation((...args: unknown[]) =>
        /AS returned_cogs/.test(sqlOf(args))
          ? Promise.resolve([{ income: 100000, cogs: 60000, returned_cogs: 150 }])
          : /AS delivered_cost/.test(sqlOf(args))
            ? Promise.resolve([{ delivered_cost: 900, returned_sale_cost: 300 }])
            : sql(...args),
      );

      const result = await service.getProfitLossSummary(QUERY as any);

      expect(result.costs.return_decision_cogs).toBe(600);
      expect(result.costs.cost_of_goods_sold).toBe(600);
      expect(result.bottom_line.net_profit).toBe(-600);
      expect(result.cash.net_profit).toBe(-750);
    });

    it('merma o sin devolución: el costo se queda (no hay reversa)', async () => {
      mockSql(0);

      const result = await service.getProfitLossSummary(QUERY as any);

      expect(result.costs.cost_of_goods_sold).toBe(60000);
      expect(result.costs.gross_profit).toBe(-60000);
    });

    it('base de caja: la tarjeta de Ganancias también descuenta el costo repuesto', async () => {
      mockSql(60000, 60000);

      const result = await service.getProfitLossSummary(QUERY as any);

      expect(result.cash.restocked_cogs).toBe(60000);
      expect(result.cash.cost_of_goods_sold).toBe(0);
      // 100.000 cobrados − 0 costo neto − 100.000 devueltos = 0
      expect(result.cash.net_profit).toBe(0);
    });

    it('la consulta solo revierte líneas restock, no canceladas, en la fracción devuelta y con la regla de unidades de stock', async () => {
      mockSql(0);

      await service.getProfitLossSummary(QUERY as any);

      const sqls = prisma.$queryRaw.mock.calls
        .map((call: unknown[]) => sqlOf(call))
        .filter((sql: string) => /AS restocked_cogs/.test(sql));

      // accrual actual + caja actual + caja anterior
      expect(sqls.length).toBe(3);
      for (const sql of sqls) {
        expect(sql).toContain("ri.inventory_action = 'restock'");
        expect(sql).toContain('oi.cancelled_at IS NULL');
        expect(sql).toContain(
          '(COALESCE(oi.stock_units_consumed, oi.quantity) * COALESCE(oi.cost_price, 0))',
        );
        expect(sql).toContain(
          'LEAST(ri.quantity::numeric / NULLIF(oi.quantity, 0), 1)',
        );
      }
    });
  });

  describe('getProfitLossSummary — sobrante devuelto al cliente (QUI-1360)', () => {
    const sqlOf = (args: unknown[]): string => {
      const [first, ...values] = args;
      if (!Array.isArray(first)) return (first as { sql: string }).sql;
      return Prisma.sql(
        first as unknown as TemplateStringsArray,
        ...(values as never[]),
      ).sql;
    };
    const cashOutSql = () =>
      prisma.$queryRaw.mock.calls
        .map((call: unknown[]) => sqlOf(call))
        .filter((sql: string) => /cash_out\.amount/.test(sql));

    beforeEach(() => {
      prisma.orders.aggregate.mockResolvedValue({ _sum: {}, _count: { id: 0 } });
      prisma.refunds.aggregate.mockResolvedValue({ _sum: {} });
      prisma.expenses.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      // El cliente pagó 30.000 en línea, sobraban 20.000 y se le devolvieron.
      prisma.$queryRaw.mockImplementation((...args: unknown[]) => {
        const sql = sqlOf(args);
        if (/paid_per_order/.test(sql)) {
          return Promise.resolve([{ income: 30000, passthrough_tax: 0, cogs: 4000 }]);
        }
        if (/AS accumulated_income/.test(sql)) {
          return Promise.resolve([{ accumulated_income: 70000 }]);
        }
        if (/cash_out\.amount/.test(sql)) {
          return Promise.resolve([
            {
              amount: 20000, tax_refund: 0, refund_count: 1,
              previous_amount: 5000, previous_tax_refund: 0,
              accumulated_amount: 25000,
            },
          ]);
        }
        return Promise.resolve([]);
      });
    });

    it('sale de la ganancia y del balance, también del acumulado', async () => {
      const { cash } = await service.getProfitLossSummary(QUERY as any);

      expect(cash.refunds).toBe(20000);
      expect(cash.net_profit).toBe(6000);
      expect(cash.balance).toBe(10000);
      // Cada ventana usa lo suyo: 70.000 − 25.000 y 30.000 − 5.000.
      expect(cash.balance_accumulated).toBe(45000);
      expect(cash.comparison.balance).toBe(25000);
    });

    it('QUI-1396: el acumulado suma lo saldado de la tienda, sin fecha de inicio', async () => {
      await service.getProfitLossSummary(QUERY as any);

      const sqls = prisma.$queryRaw.mock.calls
        .map((call: unknown[]) => sqlOf(call))
        .filter((sql: string) => /AS accumulated_income/.test(sql));
      expect(sqls).toHaveLength(1);
      expect(sqls[0]).toContain('SUM(p.amount + p.withheld_amount)');
      expect(sqls[0]).toContain('o.store_id = ');
      expect(sqls[0]).toContain('COALESCE(p.paid_at, p.created_at) <= ');
      expect(sqls[0]).not.toContain('>=');
    });

    it('se busca en los pagos de la tienda, en su fecha, y sin lo abonado a otra venta', async () => {
      await service.getProfitLossSummary(QUERY as any);

      // período actual, anterior y acumulado salen de una sola lectura
      const sqls = cashOutSql();
      expect(sqls).toHaveLength(1);
      for (const sql of sqls) {
        const surplus = sql.split('UNION ALL')[1];
        expect(surplus).toContain("p.gateway_response -> 'surplus_resolutions'");
        expect(surplus).toContain("sr.item ->> 'kind' = 'returned'");
        expect(surplus).toContain('o.store_id = ');
        expect(surplus).toContain('surplus.returned_at <= ');
      }
      // Solo el acumulado va sin fecha de inicio.
      expect(sqls[0].match(/FILTER \(WHERE cash_out\.at >= /g)).toHaveLength(5);
      expect(sqls[0]).toContain('COALESCE(SUM(cash_out.amount), 0) AS accumulated_amount');
    });

    it('lo devuelto no pagó la venta: no trae impuesto ni costo', async () => {
      await service.getProfitLossSummary(QUERY as any);

      const income = prisma.$queryRaw.mock.calls
        .map((call: unknown[]) => sqlOf(call))
        .filter((sql: string) => /paid_per_order/.test(sql));
      expect(income).toHaveLength(2);
      for (const sql of income) {
        expect(sql).toContain('p.amount + p.withheld_amount - sp.returned AS toward_sale');
        expect(sql).toContain('COALESCE(SUM(paid_in_window), 0) AS income');
      }
    });

    it('al devolverlo se borra la caché de la tienda', async () => {
      const invalidateCache = jest.fn();
      const listener = new FinancialAnalyticsCacheInvalidationListener({ invalidateCache } as any);
      await listener.handleSurplusResolved({ store_id: 1 } as any);
      expect(invalidateCache).toHaveBeenCalledWith(1);
    });

    it('QUI-1418: un abono registrado en Cartera también borra la caché', async () => {
      const invalidateCache = jest.fn();
      const listener = new FinancialAnalyticsCacheInvalidationListener({ invalidateCache } as any);
      await listener.handleArPaymentRegistered({ store_id: 1 });
      expect(invalidateCache).toHaveBeenCalledWith(1);
    });
  });

  describe('getTaxSummary', () => {
    it('tax_rate del breakdown es FRACCION con 5 decimales (0.08 y 0.00966 se conservan)', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        { tax_type: 'inc', tax_name: 'INC 8%', tax_rate: 0.08, is_compound: false, total_tax: '80.000', taxable_amount: '1000.000' },
        { tax_type: 'ica', tax_name: 'ICA 9.66x1000', tax_rate: '0.00966', is_compound: false, total_tax: '9.660', taxable_amount: '1000.000' },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '1000.000', exempt_revenue: '0.000' },
      ]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      const result = await service.getTaxSummary(QUERY as any);

      expect(result.breakdown[0].tax_rate).toBe(0.08);
      expect(result.breakdown[1].tax_rate).toBe(0.00966);
    });

    it('QUI-630 defect 1+2: base is derived from each tax row (tax/rate), NOT the item total — a line with two taxes splits its base correctly', async () => {
      // SQL output for one item that carries IVA 19% (tax=190) and INC 8% (tax=80).
      // Item total = 1000, but each tax's base must be derived from the tax's own
      // amount/rate: 190/0.19 = 1000, 80/0.08 = 1000. Before the fix the OLD code
      // summed `item.total_price` per tax row, so the IVA row would show base=1000
      // AND the INC row would show base=1000 (same item), inflating the aggregate.
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          tax_type: 'iva',
          tax_name: 'IVA 19%',
          tax_rate: 0.19,
          is_compound: false,
          total_tax: '190.000',
          taxable_amount: '1000.0000000000',
        },
        {
          tax_type: 'inc',
          tax_name: 'INC 8%',
          tax_rate: 0.08,
          is_compound: false,
          total_tax: '80.000',
          taxable_amount: '1000.0000000000',
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '1000.000', exempt_revenue: '0.000' },
      ]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      const result = await service.getTaxSummary(QUERY as any);

      const ivaRow = result.breakdown.find((b) => b.tax_name === 'IVA 19%');
      const incRow = result.breakdown.find((b) => b.tax_name === 'INC 8%');
      // Per-tax base derived from its OWN amount/rate, not duplicated from item.
      expect(ivaRow?.taxable_amount).toBe(1000);
      expect(incRow?.taxable_amount).toBe(1000);
      // taxable_revenue only counts items WITH at least one tax row.
      expect(result.total_taxable_revenue).toBe(1000);
      expect(result.exempt_revenue).toBe(0);
      expect(result.total_tax_collected).toBe(270);
    });

    it('QUI-630 defect 3: exempt_revenue is separate and does NOT dilute effective_tax_rate', async () => {
      // 1 item with tax (1000 base, 190 tax) and 1 exempt item (500, no taxes).
      // OLD code: taxable_revenue = 1500, effective_rate = 190/1500 = 12.67%
      // NEW code: taxable_revenue = 1000, exempt_revenue = 500, effective_rate = 19%
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          tax_type: 'iva',
          tax_name: 'IVA 19%',
          tax_rate: 0.19,
          is_compound: false,
          total_tax: '190.000',
          taxable_amount: '1000.0000000000',
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '1000.000', exempt_revenue: '500.000' },
      ]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      const result = await service.getTaxSummary(QUERY as any);

      expect(result.total_taxable_revenue).toBe(1000);
      expect(result.exempt_revenue).toBe(500);
      expect(result.effective_tax_rate).toBe(19);
    });

    it('QUI-1418: a fully returned sale keeps the tax it collected, so its refund leaves the net at zero', async () => {
      const sqlOf = (args: unknown[]): string => {
        const [first, ...values] = args;
        if (!Array.isArray(first)) return (first as { sql: string }).sql;
        return Prisma.sql(first as unknown as TemplateStringsArray, ...(values as never[])).sql;
      };
      prisma.$queryRaw.mockImplementation((...args: unknown[]) => {
        const sql = sqlOf(args);
        if (/AS total_tax/.test(sql)) {
          return Promise.resolve([
            { tax_type: 'iva', tax_name: 'IVA', tax_rate: 0.19, is_compound: false, total_tax: 190, taxable_amount: 1000 },
          ]);
        }
        if (/AS iva_refunded/.test(sql)) {
          return Promise.resolve([{ iva_refunded: 190, shipping_tax_refunded: 0 }]);
        }
        return Promise.resolve([]);
      });
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 190 } });

      const result = await service.getTaxSummary(QUERY as any);

      const taxRows = prisma.$queryRaw.mock.calls
        .map((call: unknown[]) => sqlOf(call))
        .find((sql: string) => /AS total_tax/.test(sql));
      expect(taxRows).toContain("'delivered', 'finished', 'refunded'");
      expect(result.total_tax_collected).toBe(190);
      expect(result.total_tax_refunded).toBe(190);
      expect(result.net_tax).toBe(0);
      expect(result.net_vat_position).toBe(0);
    });

    it('QUI-630 defect 7: tax_type NULL is surfaced as `unclassified` (never silently classified as `iva`)', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          tax_type: 'unclassified', // already COALESCEd in SQL
          tax_name: 'Unknown tax',
          tax_rate: 0.05,
          is_compound: false,
          total_tax: '50.000',
          taxable_amount: '1000.0000000000',
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '1000.000', exempt_revenue: '0.000' },
      ]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      const result = await service.getTaxSummary(QUERY as any);

      const row = result.breakdown.find((b) => b.tax_name === 'Unknown tax');
      expect(row?.tax_type).toBe('unclassified');
    });

    it('DATA-CELL-2: total_tax_collected equals the SUM of the rounded breakdown rows (regression check)', async () => {
      // Three rows with unrounded tax amounts that will round to 2 decimals.
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          tax_type: 'iva',
          tax_name: 'IVA 19%',
          tax_rate: 0.19,
          is_compound: false,
          total_tax: '138.126',
          taxable_amount: '727.0000000000',
        },
        {
          tax_type: 'inc',
          tax_name: 'INC 8%',
          tax_rate: 0.08,
          is_compound: false,
          total_tax: '139.514',
          taxable_amount: '1743.9250000000',
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '1743.925', exempt_revenue: '0.000' },
      ]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      const result = await service.getTaxSummary(QUERY as any);

      const ivaRow = result.breakdown.find((b) => b.tax_name === 'IVA 19%');
      const incRow = result.breakdown.find((b) => b.tax_name === 'INC 8%');
      expect(ivaRow?.total_tax).toBe(138.13);
      expect(incRow?.total_tax).toBe(139.51);

      const detailSum = result.breakdown.reduce((s, b) => s + b.total_tax, 0);
      expect(round2(detailSum)).toBe(result.total_tax_collected);
      expect(result.total_tax_collected).toBe(277.64);
    });

    it('QUI-630 defect 4: emits IVA descontable from purchase_order_items (deductible_tax_amount)', async () => {
      // Sales side: 1 delivered order, IVA 19% of 1000 base = 190 tax.
      // Purchase side: 1 received order, deductible_tax_amount = 95 (half the IVA).
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          tax_type: 'iva',
          tax_name: 'IVA 19%',
          tax_rate: 0.19,
          is_compound: false,
          total_tax: '190.000',
          taxable_amount: '1000.0000000000',
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '1000.000', exempt_revenue: '0.000' },
      ]);
      // Orphan-location probe (no orphans in this test).
      prisma.$queryRaw.mockResolvedValueOnce([]);
      // New purchase-side query (third $queryRaw call after orphan probe).
      prisma.$queryRaw.mockResolvedValueOnce([
        { tax_type: 'iva', total_tax: '190.000', deductible_tax: '95.000' },
      ]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      const result = await service.getTaxSummary(QUERY as any);

      expect(result.iva_descontable).toBe(95);
      // Sales-side IVA stays at 190, computed from the breakdown (defect 1+2).
      expect(result.iva_generado).toBe(190);
    });

    it('reads practiced withholdings from the typed role ledger, not tax rows', async () => {
      // Order tax rows remain visible in the raw tax report. The role-aware
      // withholding sums below come only from withholding_calculations.
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          tax_type: 'iva',
          tax_name: 'IVA 19%',
          tax_rate: 0.19,
          is_compound: false,
          total_tax: '190.000',
          taxable_amount: '1000.0000000000',
        },
        {
          tax_type: 'withholding',
          tax_name: 'ReteFuente 1%',
          tax_rate: 0.01,
          is_compound: false,
          total_tax: '10.000',
          taxable_amount: '1000.0000000000',
        },
        {
          tax_type: 'icui',
          tax_name: 'ICUI',
          tax_rate: 0.05,
          is_compound: false,
          total_tax: '25.000',
          taxable_amount: '1000.0000000000',
        },
        {
          tax_type: 'ibua',
          tax_name: 'IBUA',
          tax_rate: 0.02,
          is_compound: false,
          total_tax: '30.000',
          taxable_amount: '1000.0000000000',
        },
        {
          tax_type: 'reteiva',
          tax_name: 'ReteIVA 15%',
          tax_rate: 0.15,
          is_compound: false,
          total_tax: '15.000',
          taxable_amount: '1000.0000000000',
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '1000.000', exempt_revenue: '0.000' },
      ]);
      // Orphan-location probe (no orphans).
      prisma.$queryRaw.mockResolvedValueOnce([]);
      // No purchase rows in the period.
      prisma.$queryRaw.mockResolvedValueOnce([]);
      prisma.withholding_calculations.groupBy.mockResolvedValue([
        { role: 'practiced', withholding_type: 'retefuente', _sum: { withholding_amount: 10 } },
        { role: 'practiced', withholding_type: 'reteiva', _sum: { withholding_amount: 15 } },
        { role: 'practiced', withholding_type: 'reteica', _sum: { withholding_amount: 5 } },
      ]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      const result = await service.getTaxSummary(QUERY as any);

      expect(result.rete_practicadas).toBe(30);
      expect(result.rete_sufridas).toBe(0);
      expect(result.net_vat_position).toBe(190);
      expect(prisma.withholding_calculations.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organization_id: 12,
            store_id: 1,
            accounting_entity_id: 71,
            created_at: expect.objectContaining({ gte: expect.any(Date), lte: expect.any(Date) }),
          }),
        }),
      );
      expect(prisma.accounting_entities.findFirst).toHaveBeenCalledWith({
        where: {
          organization_id: 12,
          store_id: 1,
          scope: 'STORE',
          fiscal_scope: 'STORE',
          is_active: true,
        },
        select: { id: true },
      });
    });

    it('fails closed when this store has no active fiscal accounting entity', async () => {
      prisma.accounting_entities.findFirst.mockResolvedValue(null);

      await expect(service.getTaxSummary(QUERY as any)).rejects.toThrow();

      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(prisma.withholding_calculations.groupBy).not.toHaveBeenCalled();
    });

    it('resolves the consolidated organization entity when fiscal_scope is ORGANIZATION', async () => {
      prisma.organizations.findFirst.mockResolvedValue({
        fiscal_scope: 'ORGANIZATION',
        operating_scope: 'ORGANIZATION',
        account_type: 'MULTI_STORE_ORG',
      });
      await service.getTaxSummary(QUERY as any);

      expect(prisma.accounting_entities.findFirst).toHaveBeenCalledWith({
        where: {
          organization_id: 12,
          store_id: null,
          scope: 'ORGANIZATION',
          fiscal_scope: 'ORGANIZATION',
          is_active: true,
        },
        select: { id: true },
      });
    });

    it('reads suffered types from the role ledger and only reteIVA affects the IVA estimate', async () => {
      // The purchase tax rows are not the withholding source; role and type
      // come from the canonical withholding ledger.
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          tax_type: 'iva',
          tax_name: 'IVA 19%',
          tax_rate: 0.19,
          is_compound: false,
          total_tax: '190.000',
          taxable_amount: '1000.0000000000',
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '1000.000', exempt_revenue: '0.000' },
      ]);
      // Orphan-location probe (no orphans).
      prisma.$queryRaw.mockResolvedValueOnce([]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { tax_type: 'reteiva', total_tax: '15.000', deductible_tax: '0.000' },
      ]);
      prisma.withholding_calculations.groupBy.mockResolvedValue([
        { role: 'suffered', withholding_type: 'reteiva', _sum: { withholding_amount: 15 } },
        { role: 'suffered', withholding_type: 'retefuente', _sum: { withholding_amount: 20 } },
        { role: 'suffered', withholding_type: 'reteica', _sum: { withholding_amount: 5 } },
      ]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      const result = await service.getTaxSummary(QUERY as any);

      expect(result.rete_sufridas).toBe(40);
      expect(result.reteiva_sufrida).toBe(15);
      expect(result.net_vat_position).toBe(175);
    });

    it('reports all tax types without netting non-IVA taxes or practiced withholding from IVA', async () => {
      // Sales: IVA 190 + INC 80 + ICA 50 + ICUI 25 + IBUA 30, with
      // deductible IVA 95 and suffered reteIVA 15.
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          tax_type: 'iva',
          tax_name: 'IVA 19%',
          tax_rate: 0.19,
          is_compound: false,
          total_tax: '190.000',
          taxable_amount: '1000.0000000000',
        },
        {
          tax_type: 'inc',
          tax_name: 'INC 8%',
          tax_rate: 0.08,
          is_compound: false,
          total_tax: '80.000',
          taxable_amount: '1000.0000000000',
        },
        {
          tax_type: 'ica',
          tax_name: 'ICA Bogotá',
          tax_rate: 0.05,
          is_compound: false,
          total_tax: '50.000',
          taxable_amount: '1000.0000000000',
        },
        {
          tax_type: 'icui',
          tax_name: 'ICUI',
          tax_rate: 0.05,
          is_compound: false,
          total_tax: '25.000',
          taxable_amount: '1000.0000000000',
        },
        {
          tax_type: 'ibua',
          tax_name: 'IBUA',
          tax_rate: 0.02,
          is_compound: false,
          total_tax: '30.000',
          taxable_amount: '1000.0000000000',
        },
        {
          tax_type: 'withholding',
          tax_name: 'ReteFuente 1%',
          tax_rate: 0.01,
          is_compound: false,
          total_tax: '10.000',
          taxable_amount: '1000.0000000000',
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '1000.000', exempt_revenue: '0.000' },
      ]);
      // Orphan-location probe (no orphans).
      prisma.$queryRaw.mockResolvedValueOnce([]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { tax_type: 'iva', total_tax: '190.000', deductible_tax: '95.000' },
        { tax_type: 'reteiva', total_tax: '15.000', deductible_tax: '0.000' },
      ]);
      prisma.withholding_calculations.groupBy.mockResolvedValue([
        { role: 'practiced', withholding_type: 'retefuente', _sum: { withholding_amount: 10 } },
        { role: 'suffered', withholding_type: 'reteiva', _sum: { withholding_amount: 15 } },
        { role: 'suffered', withholding_type: 'retefuente', _sum: { withholding_amount: 20 } },
      ]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      const result = await service.getTaxSummary(QUERY as any);

      expect(result.iva_generado).toBe(190);
      expect(result.inc_generado).toBe(80);
      expect(result.ica_generado).toBe(50);
      expect(result.breakdown.map((row) => row.tax_type)).toEqual(
        expect.arrayContaining(['icui', 'ibua']),
      );
      expect(result.iva_descontable).toBe(95);
      expect(result.rete_practicadas).toBe(10);
      expect(result.rete_sufridas).toBe(35);
      expect(result.reteiva_sufrida).toBe(15);
      // 190 - 95 - 15 = 80; INC, ICA and other withholding types do not net.
      expect(result.net_vat_position).toBe(80);
      // Legacy net_tax remains all collected tax types minus refunds.
      expect(result.net_tax).toBe(385);
    });

    it('IVA estimate can be negative when deductible IVA + suffered reteIVA exceed generated IVA', async () => {
      // IVA generated 50, deductible 200, suffered reteIVA 20 => estimate -170.
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          tax_type: 'iva',
          tax_name: 'IVA 19%',
          tax_rate: 0.19,
          is_compound: false,
          total_tax: '50.000',
          taxable_amount: '263.1578947368',
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '263.158', exempt_revenue: '0.000' },
      ]);
      // Orphan-location probe (no orphans).
      prisma.$queryRaw.mockResolvedValueOnce([]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { tax_type: 'iva', total_tax: '380.000', deductible_tax: '200.000' },
      ]);
      prisma.withholding_calculations.groupBy.mockResolvedValue([
        { role: 'suffered', withholding_type: 'reteiva', _sum: { withholding_amount: 20 } },
      ]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      const result = await service.getTaxSummary(QUERY as any);

      expect(result.iva_generado).toBe(50);
      expect(result.iva_descontable).toBe(200);
      expect(result.net_vat_position).toBe(-170);
    });

    it('practiced withholding never reduces the IVA-only estimate', async () => {
      // Sales: IVA 100 + retefuente 40 (practicada on sales) = 100 generated.
      // Purchases: none. No descontable, no sufridas.
      // The sales breakdown row is not a role-aware withholding record.
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          tax_type: 'iva',
          tax_name: 'IVA 19%',
          tax_rate: 0.19,
          is_compound: false,
          total_tax: '100.000',
          taxable_amount: '526.3157894737',
        },
        {
          tax_type: 'withholding',
          tax_name: 'ReteFuente 4%',
          tax_rate: 0.04,
          is_compound: false,
          total_tax: '40.000',
          taxable_amount: '1000.0000000000',
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '526.316', exempt_revenue: '0.000' },
      ]);
      // Orphan-location probe (no orphans).
      prisma.$queryRaw.mockResolvedValueOnce([]);
      // No purchase rows in the period.
      prisma.$queryRaw.mockResolvedValueOnce([]);
      prisma.withholding_calculations.groupBy.mockResolvedValue([
        { role: 'practiced', withholding_type: 'reteiva', _sum: { withholding_amount: 40 } },
      ]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      const result = await service.getTaxSummary(QUERY as any);

      expect(result.iva_generado).toBe(100);
      expect(result.rete_practicadas).toBe(40);
      expect(result.rete_sufridas).toBe(0);
      expect(result.iva_descontable).toBe(0);
      expect(result.net_vat_position).toBe(100);
    });

    it('QUI-630: effective_tax_rate is null (NOT 0) when the period has no taxable revenue', async () => {
      // Empty period: no sales, no purchases. Old code returned 0.
      prisma.$queryRaw.mockResolvedValueOnce([]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '0.000', exempt_revenue: '0.000' },
      ]);
      // Orphan-location probe (no orphans).
      prisma.$queryRaw.mockResolvedValueOnce([]);
      prisma.$queryRaw.mockResolvedValueOnce([]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      const result = await service.getTaxSummary(QUERY as any);

      // Matches `computeGrowth(null)` semantics: null = sin base de comparación.
      expect(result.effective_tax_rate).toBeNull();
      expect(result.total_tax_collected).toBe(0);
      expect(result.net_vat_position).toBe(0);
    });

    it('QUI-630 review: logs a warning when orphan purchase_orders (deleted location) are detected in the period', async () => {
      // Sales side: 1 delivered order with IVA 19% of 1000 = 190 tax.
      // Orphan probe: 3 purchase_orders refer to a deleted location.
      // No purchase tax rows contribute (the orphan rows are EXCLUDED).
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          tax_type: 'iva',
          tax_name: 'IVA 19%',
          tax_rate: 0.19,
          is_compound: false,
          total_tax: '190.000',
          taxable_amount: '1000.0000000000',
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '1000.000', exempt_revenue: '0.000' },
      ]);
      // Orphan-location probe: 3 orphans detected.
      prisma.$queryRaw.mockResolvedValueOnce([{ orphan_count: 3 }]);
      // Purchase tax rows: empty (the orphan rows are excluded).
      prisma.$queryRaw.mockResolvedValueOnce([]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      const loggerSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      const result = await service.getTaxSummary(QUERY as any);

      expect(result.iva_generado).toBe(190);
      expect(result.iva_descontable).toBe(0);
      expect(result.net_vat_position).toBe(190);
      // The orphan probe must have logged a warning with the count.
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining('3 purchase_order(s)'),
      );
      loggerSpy.mockRestore();
    });

    it('QUI-630: blocks default to 0 when the period has no rows of that tax type (helper is safe)', async () => {
      // Sales with only IVA. No INC, no ICA, no retenciones.
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          tax_type: 'iva',
          tax_name: 'IVA 19%',
          tax_rate: 0.19,
          is_compound: false,
          total_tax: '190.000',
          taxable_amount: '1000.0000000000',
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '1000.000', exempt_revenue: '0.000' },
      ]);
      // No purchase rows in the period.
      prisma.$queryRaw.mockResolvedValueOnce([]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      const result = await service.getTaxSummary(QUERY as any);

      expect(result.iva_generado).toBe(190);
      expect(result.inc_generado).toBe(0);
      expect(result.ica_generado).toBe(0);
      expect(result.iva_descontable).toBe(0);
      expect(result.rete_practicadas).toBe(0);
      expect(result.rete_sufridas).toBe(0);
      // Position reduces to: 190 − 0 − 0 + 0 = 190
      expect(result.net_vat_position).toBe(190);
    });

    it('F-117: taxRows derives taxable_amount by dividing by the FRACTION tax_rate (Decimal(6,5), e.g. 0.19) — never by tax_rate/100', async () => {
      // order_item_taxes.tax_rate is Decimal(6,5): it stores 0.19, not 19.
      // Dividing by (tax_rate / 100) divides by 0.0019 instead of 0.19 and
      // inflates the taxable base 100x. The SQL text sent to $queryRaw is the
      // contract here — same inspection pattern as
      // customers-analytics.service.spec.ts (Prisma.sql `.strings` fragments).
      prisma.$queryRaw.mockResolvedValueOnce([]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '0.000', exempt_revenue: '0.000' },
      ]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });

      await service.getTaxSummary(QUERY as any);

      const calls = prisma.$queryRaw.mock.calls.map((c) => {
        const arg = c[0] as any;
        if (Array.isArray(arg?.strings)) return arg.strings.join(' ');
        return String(arg);
      });
      const taxRowsSql = calls.find((s) => s.includes('taxable_amount'));
      expect(taxRowsSql).toBeDefined();
      // The bad formula divided by `(oit.tax_rate / 100)` — must be gone.
      expect(taxRowsSql).not.toMatch(/tax_rate\s*\/\s*100/);
      // The correct formula divides the summed tax by the raw fraction.
      expect(taxRowsSql).toMatch(/SUM\(oit\.tax_amount\)\s*\/\s*oit\.tax_rate/);
      // F-117 also requires excluding cancelled items — revenueRows already
      // did; taxRows was the one query missing it.
      expect(taxRowsSql).toMatch(/oi\.cancelled_at IS NULL/);
    });
  });

  describe('getTaxSummaryForExport', () => {
    beforeEach(() => {
      // Two rows that match the SQL GROUP BY output: one IVA, one INC, each
      // with unrounded tax amounts that round to 2 decimals.
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          tax_type: 'iva',
          tax_name: 'IVA 19%',
          tax_rate: 0.19,
          is_compound: false,
          total_tax: '138.126',
          taxable_amount: '727.0000000000',
        },
        {
          tax_type: 'inc',
          tax_name: 'INC 8%',
          tax_rate: 0.08,
          is_compound: false,
          total_tax: '139.514',
          taxable_amount: '1743.9250000000',
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        { taxable_revenue: '1743.925', exempt_revenue: '0.000' },
      ]);
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 0 } });
    });

    it('DATA-CELL-2: the TOTAL row equals the sum of the detail tax_collected', async () => {
      const rows = await service.getTaxSummaryForExport(QUERY as any);

      const details = rows.filter((r) => r.row_type === 'detail');
      const total = rows.find((r) => r.row_type === 'total');

      expect(details).toHaveLength(2);
      expect(total).toBeDefined();

      const detailSum = details.reduce((s, r) => s + r.tax_collected, 0);
      expect(round2(detailSum)).toBe(total!.tax_collected);
      expect(total!.tax_collected).toBe(277.64);
    });

    it('QUI-1418: the file closes like the screen: collected, returned and net', async () => {
      prisma.refunds.aggregate.mockResolvedValue({ _sum: { tax_refund: 77.64 } });
      const rows = await service.getTaxSummaryForExport(QUERY as any);

      expect(rows.slice(-3).map((r) => [r.row_type, r.tax_name, r.tax_collected])).toEqual([
        ['total', 'TOTAL', 277.64],
        ['refunded', 'Impuestos devueltos', 77.64],
        ['net', 'Impuesto neto', 200],
      ]);
    });

    it('DATA-CELL-3: the TOTAL row uses null (never "") for non-applicable columns', async () => {
      const rows = await service.getTaxSummaryForExport(QUERY as any);
      const total = rows.find((r) => r.row_type === 'total')!;

      expect(total.tax_type).toBeNull();
      expect(total.tax_rate).toBeNull();
      expect(total.is_compound).toBeNull();
      // Never the empty string that would create mixed-type columns.
      expect(total.tax_rate as unknown).not.toBe('');
      expect(total.is_compound as unknown).not.toBe('');
    });

    it('no numeric/boolean cell is an empty string across all rows', async () => {
      const rows = await service.getTaxSummaryForExport(QUERY as any);

      for (const row of rows) {
        // tax_rate: number | null (never '')
        expect(
          row.tax_rate === null || typeof row.tax_rate === 'number',
        ).toBe(true);
        // is_compound: boolean | null (never '')
        expect(
          row.is_compound === null || typeof row.is_compound === 'boolean',
        ).toBe(true);
        // monetary columns are numeric (the base does not apply to refunded / net)
        expect(row.taxable_amount === null || typeof row.taxable_amount === 'number').toBe(true);
        expect(typeof row.tax_collected).toBe('number');
      }
    });
  });

  describe('getFinancialSummaryForExport', () => {
    beforeEach(() => {
      prisma.orders.aggregate.mockResolvedValue({
        _sum: {
          subtotal_amount: 1234.567,
          discount_amount: 34.561,
          tax_amount: 100.004,
          shipping_cost: 12.5,
          grand_total: 1300,
        },
        _count: { id: 4 },
      });
      prisma.withoutScope.mockReturnValue({
        $queryRaw: jest.fn().mockResolvedValue([{ cogs: 200.123 }]),
      });
      prisma.refunds.aggregate.mockResolvedValue({
        _sum: {
          amount: 50.117,
          subtotal_refund: 40.113,
          tax_refund: 8.001,
          shipping_refund: 2.003,
        },
      });
      prisma.expenses.aggregate.mockResolvedValue({ _sum: { amount: 30.5 } });
      prisma.order_items.findMany.mockResolvedValue([]);
    });

    it('DATA-COMPLETE-6: exposes enriched sections with raw values', async () => {
      const rows = await service.getFinancialSummaryForExport(QUERY as any);

      const byMetric = (metric: string) => rows.find((r) => r.metric === metric);

      // Period metadata is a RAW Date instant (not formatted, not a string).
      const start = byMetric('period_start');
      const end = byMetric('period_end');
      expect(start?.date).toBeInstanceOf(Date);
      expect(end?.date).toBeInstanceOf(Date);
      expect(start?.unit).toBe('date');

      // Currency surfaced from the period's latest order.
      expect(byMetric('currency')?.text).toBe('COP');

      // Enrichment fields present.
      expect(byMetric('discounts')?.value).toBe(34.56);
      expect(byMetric('shipping_revenue')?.value).toBe(12.5);
      expect(byMetric('subtotal_refunds')?.value).toBe(40.11);
      expect(byMetric('tax_refunds')?.value).toBe(8.0);
      expect(byMetric('gross_margin')?.unit).toBe('percent');
      expect(byMetric('net_margin')?.unit).toBe('percent');
      expect(byMetric('order_count')?.value).toBe(4);
      expect(byMetric('order_count')?.unit).toBe('count');
    });

    it('keeps every column single-typed: no cell is an empty string', async () => {
      const rows = await service.getFinancialSummaryForExport(QUERY as any);

      for (const row of rows) {
        expect(row.value === null || typeof row.value === 'number').toBe(true);
        expect(row.date === null || row.date instanceof Date).toBe(true);
        expect(row.text === null || typeof row.text === 'string').toBe(true);
        // no column ever carries '' (the mixed-type anti-pattern)
        expect(row.value as unknown).not.toBe('');
        expect(row.text as unknown).not.toBe('');
      }
    });
  });

  describe('getCashSessionsForExport', () => {
    beforeEach(() => {
      (prisma as any).cash_register_movements = {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 }, _count: { id: 0 } }),
      };
      prisma.cash_register_sessions.aggregate.mockResolvedValue({ _sum: {} });
    });

    it('QUI-543: flags truncated only when the export reaches the session cap', async () => {
      const session = {
        status: 'closed',
        opened_at: new Date('2026-07-08T15:30:00.000Z'),
        closed_at: null,
        opening_amount: 0,
        expected_closing_amount: 0,
        actual_closing_amount: 0,
        difference: 0,
        register: { name: 'Caja 1' },
        opened_by_user: null,
        closed_by_user: null,
        movements: [],
      };

      prisma.cash_register_sessions.findMany.mockResolvedValue([session]);
      const small = await service.getCashSessionsForExport(QUERY as any);
      expect(small.truncated).toBe(false);
      expect(prisma.cash_register_sessions.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: CASH_SESSIONS_EXPORT_CAP }),
      );

      prisma.cash_register_sessions.findMany.mockResolvedValue(
        Array.from({ length: CASH_SESSIONS_EXPORT_CAP }, () => session),
      );
      const capped = await service.getCashSessionsForExport(QUERY as any);
      expect(capped.truncated).toBe(true);
      expect(capped.sessions).toHaveLength(CASH_SESSIONS_EXPORT_CAP);
    });

    it('QUI-543: returns RAW Date instants (no .toISOString().split formatting)', async () => {
      const openedAt = new Date('2026-07-08T15:30:00.000Z');
      const closedAt = new Date('2026-07-08T23:45:00.000Z');

      prisma.cash_register_sessions.findMany.mockResolvedValue([
        {
          status: 'closed',
          opened_at: openedAt,
          closed_at: closedAt,
          opening_amount: 100.005,
          expected_closing_amount: 500.001,
          actual_closing_amount: 498.766,
          difference: -1.234,
          register: { name: 'Caja 1' },
          opened_by_user: { first_name: 'Ana', last_name: 'Ruiz' },
          closed_by_user: null,
          movements: [
            { type: 'sale', amount: 300.11, payment_method: 'cash' },
            { type: 'cash_out', amount: 20.22, payment_method: 'cash' },
          ],
        },
      ]);

      const { sessions: rows } = await service.getCashSessionsForExport(QUERY as any);

      expect(rows).toHaveLength(1);
      const row = rows[0];

      // Dates are raw Date objects, identical instants (NOT date-only strings).
      expect(row.opened_at).toBeInstanceOf(Date);
      expect(row.opened_at.getTime()).toBe(openedAt.getTime());
      expect(row.closed_at).toBeInstanceOf(Date);
      expect(row.closed_at!.getTime()).toBe(closedAt.getTime());

      // Money is numeric and rounded to 2 decimals.
      expect(row.total_sales).toBe(300.11);
      expect(row.total_expenses).toBe(20.22);
      expect(row.opening_amount).toBe(round2(100.005));
      expect(typeof row.difference).toBe('number');
      expect(row.difference).toBe(round2(row.difference));

      // Nullable string columns are null (never ''), single-typed.
      expect(row.closed_by_name).toBeNull();
      expect(row.register_name).toBe('Caja 1');
    });

    it('QUI-543: «Salidas de caja» (total_expenses) suma cash_out — ya no es siempre 0', async () => {
      prisma.cash_register_sessions.findMany.mockResolvedValue([
        {
          status: 'closed', opened_at: new Date('2026-07-08T15:30:00.000Z'), closed_at: null,
          opening_amount: 0, expected_closing_amount: 0, actual_closing_amount: 0, difference: 0,
          register: { name: 'Caja 1' }, opened_by_user: null, closed_by_user: null,
          movements: [
            { type: 'cash_out', amount: 15000, payment_method: 'cash', source_type: null },
            { type: 'cash_out', amount: 5000, payment_method: 'cash', source_type: 'layaway_cancel_refund' },
            { type: 'cash_in', amount: 9000, payment_method: 'cash', source_type: null },
            { type: 'refund', amount: 7000, payment_method: 'cash', source_type: null },
          ],
        },
      ]);
      const { sessions: [row] } = await service.getCashSessionsForExport(QUERY as any);
      expect(row.total_expenses).toBe(20000);
    });

    it('QUI-543: payment_methods por sesión con la fuente del cierre (excluye anticipos)', async () => {
      prisma.cash_register_sessions.findMany.mockResolvedValue([
        {
          status: 'closed', opened_at: new Date('2026-07-08T15:30:00.000Z'), closed_at: null,
          opening_amount: 0, expected_closing_amount: 0, actual_closing_amount: 0, difference: 0,
          register: { name: 'Caja 1' }, opened_by_user: { first_name: 'Ana', last_name: 'Ruiz' }, closed_by_user: null,
          movements: [
            { type: 'sale', amount: 30000, payment_method: 'card', source_type: null },
            { type: 'sale', amount: 400000, payment_method: 'card', source_type: 'service_deposit' },
            { type: 'sale', amount: 12000, payment_method: 'cash', source_type: null },
            { type: 'sale', amount: 8000, payment_method: 'cash', source_type: null },
          ],
        },
      ]);

      const { sessions: [row], methods } = await service.getCashSessionsForExport(QUERY as any);

      expect(row.payment_methods).toEqual([
        { method: 'cash', label: 'Efectivo', count: 2, total: 20000 },
        { method: 'card', label: 'Tarjeta', count: 1, total: 30000 },
      ]);
      // Hoja 2 «Detalle por método»: una fila por sesión × método.
      expect(methods).toEqual([
        expect.objectContaining({ register_name: 'Caja 1', opened_by_name: 'Ana Ruiz', method: 'Efectivo', method_count: 2, method_total: 20000 }),
        expect.objectContaining({ register_name: 'Caja 1', method: 'Tarjeta', method_count: 1, method_total: 30000 }),
      ]);
      expect(prisma.cash_register_sessions.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            movements: { select: expect.objectContaining({ payment_method: true, source_type: true }) },
          }),
        }),
      );
    });
  });

  describe('getCashSessionsForExport — anticipos de reserva (S14)', () => {
    it('un anticipo de reserva con tarjeta queda fuera de total_sales', async () => {
      (prisma as any).cash_register_movements = {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 }, _count: { id: 0 } }),
      };
      prisma.cash_register_sessions.aggregate.mockResolvedValue({ _sum: {} });
      prisma.cash_register_sessions.findMany.mockResolvedValue([
        {
          status: 'closed', opened_at: new Date('2026-07-08T15:30:00.000Z'), closed_at: null,
          opening_amount: 0, expected_closing_amount: 0, actual_closing_amount: 0, difference: 0,
          register: { name: 'Caja 1' }, opened_by_user: null, closed_by_user: null,
          movements: [
            { type: 'sale', amount: 300, source_type: null },
            { type: 'sale', amount: 400000, source_type: 'service_deposit' },
          ],
        },
      ]);
      const { sessions: [row] } = await service.getCashSessionsForExport(QUERY as any);
      expect(row.total_sales).toBe(300);
      expect(prisma.cash_register_sessions.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            movements: { select: expect.objectContaining({ type: true, amount: true, source_type: true }) },
          }),
        }),
      );
    });
  });

  describe('getCashSessionsReport (QUI-543)', () => {
    const SESSION_OPEN = {
      status: 'open',
      opened_at: new Date('2026-07-08T15:30:00.000Z'),
      closed_at: null,
      opening_amount: 50,
      expected_closing_amount: null,
      actual_closing_amount: null,
      difference: null,
      register: { name: 'Caja 1' },
      opened_by_user: { first_name: 'Ana', last_name: 'Ruiz' },
      closed_by_user: null,
      movements: [
        { type: 'sale', amount: 120.5, payment_method: 'cash' },
        { type: 'sale', amount: 80, payment_method: 'card' },
        { type: 'cash_out', amount: 30, payment_method: 'cash' },
      ],
    };
    const SESSION_CLOSED = {
      status: 'closed',
      opened_at: new Date('2026-07-07T15:30:00.000Z'),
      closed_at: new Date('2026-07-07T23:45:00.000Z'),
      opening_amount: 100,
      expected_closing_amount: 500,
      actual_closing_amount: 498.77,
      difference: -1.23,
      register: { name: 'Caja 2' },
      opened_by_user: { first_name: 'Luis', last_name: 'Paz' },
      closed_by_user: { first_name: 'Ana', last_name: 'Ruiz' },
      movements: [{ type: 'sale', amount: 400, payment_method: 'cash' }],
    };

    let movementsAggregate: jest.Mock;

    beforeEach(() => {
      prisma.cash_register_sessions.count.mockResolvedValue(2);
      prisma.cash_register_sessions.aggregate.mockResolvedValue({
        _sum: {
          opening_amount: 150,
          expected_closing_amount: 500,
          actual_closing_amount: 498.77,
          difference: -1.23,
        },
        _count: { id: 2 },
      });
      // 1ª llamada: ventas (sin anticipos); 2ª: salidas de caja (cash_out).
      movementsAggregate = jest
        .fn()
        .mockImplementation(({ where }) =>
          Promise.resolve(
            where.type === 'sale'
              ? { _sum: { amount: 600.5 }, _count: { id: 3 } }
              : { _sum: { amount: 30 }, _count: { id: 1 } },
          ),
        );
      (prisma as any).cash_register_movements = { aggregate: movementsAggregate };
      prisma.cash_register_sessions.findMany.mockResolvedValue([
        SESSION_OPEN,
        SESSION_CLOSED,
      ]);
    });

    it('exposes the canonical keys the registry expects (names + totals)', async () => {
      const report = await service.getCashSessionsReport(QUERY as any);

      expect(report.meta.pagination.total).toBe(2);
      expect(report.data).toHaveLength(2);

      const [open, closed] = report.data;
      expect(open.register_name).toBe('Caja 1');
      expect(open.opened_by_name).toBe('Ana Ruiz');
      expect(open.closed_by_name).toBeNull();
      expect(open.total_sales).toBe(200.5);
      expect(open.total_expenses).toBe(30);
      expect(open.payment_methods).toEqual([
        { method: 'cash', label: 'Efectivo', count: 1, total: 120.5 },
        { method: 'card', label: 'Tarjeta', count: 1, total: 80 },
      ]);
      expect(closed.register_name).toBe('Caja 2');
      expect(closed.closed_by_name).toBe('Ana Ruiz');
      expect(closed.total_sales).toBe(400);
      // Legacy screen-only keys are gone: the row IS the canonical shape.
      expect(open).not.toHaveProperty('session_id');
      expect(open).not.toHaveProperty('sales_total');
      expect(open).not.toHaveProperty('total_movements');
    });

    it('QUI-543: totales del rango completo (footer) en todas las columnas de dinero', async () => {
      const report = await service.getCashSessionsReport(QUERY as any);

      expect(report.totals).toEqual({
        opening_amount: 150,
        total_sales: 600.5,
        total_expenses: 30,
        expected_closing_amount: 500,
        actual_closing_amount: 498.77,
        difference: -1.23,
        method_count: 3,
        method_total: 600.5,
      });
      // Ventas sin anticipos de reserva (null-safe: un source_type NULL cuenta).
      expect(movementsAggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            type: 'sale',
            OR: [{ source_type: null }, { source_type: { not: 'service_deposit' } }],
          }),
        }),
      );
      expect(movementsAggregate).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ type: 'cash_out' }) }),
      );
    });

    it('screen rows are identical to export rows (pantalla == archivo), hoja 2 y totales incluidos', async () => {
      const report = await service.getCashSessionsReport(QUERY as any);
      const exported = await service.getCashSessionsForExport(QUERY as any);

      expect(report.data).toEqual(exported.sessions);
      expect(report.totals).toEqual(exported.totals);
      // La hoja 2 es el aplanado de `payment_methods` de las filas de pantalla.
      const flattened = report.data.flatMap((s) =>
        s.payment_methods.map((m) => ({ method: m.label, method_count: m.count, method_total: m.total })),
      );
      expect(
        exported.methods.map((m) => ({ method: m.method, method_count: m.method_count, method_total: m.method_total })),
      ).toEqual(flattened);
    });
  });

  describe('getExpensesSummary & getExpensesSummaryForExport (QUI-544)', () => {
    const DATE_OLD = new Date('2026-07-01T10:00:00.000Z');
    const DATE_NEW = new Date('2026-07-08T15:30:00.000Z');
    const DATE_OTHER = new Date('2026-07-05T12:00:00.000Z');

    const MOCK_EXPENSES = [
      {
        amount: 150.5,
        expense_date: DATE_OLD,
        category_id: 1,
        expense_categories: { name: 'Servicios Públicos' },
      },
      {
        amount: 350.25,
        expense_date: DATE_NEW,
        category_id: 1,
        expense_categories: { name: 'Servicios Públicos' },
      },
      {
        amount: 80.0,
        expense_date: DATE_OTHER,
        category_id: 2,
        expense_categories: { name: 'Papelería' },
      },
      {
        amount: 45.0,
        expense_date: DATE_OTHER,
        category_id: null,
        expense_categories: null,
      },
    ];

    it('groups recognized expenses by category, calculating sums, averages and latest dates', async () => {
      prisma.expenses.findMany.mockResolvedValue(MOCK_EXPENSES);

      const result = await service.getExpensesSummary(QUERY as any);

      // Verify Prisma call parameters
      expect(prisma.expenses.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            state: { in: ['approved', 'paid'] },
            expense_date: expect.any(Object),
          }),
          take: 10000,
        }),
      );

      expect(result.total).toBe(3); // 3 categories: Servicios Públicos, Papelería, Sin categoría
      expect(result.page).toBe(1);
      expect(result.limit).toBe(10);
      expect(result.data).toHaveLength(3);

      // Default sort by total_amount desc: Servicios (500.75) > Papelería (80) > Sin categoría (45)
      const [servicios, papeleria, sinCategoria] = result.data;

      expect(servicios.category_name).toBe('Servicios Públicos');
      expect(servicios.expense_count).toBe(2);
      expect(servicios.total_amount).toBe(round2(150.5 + 350.25)); // 500.75
      expect(servicios.avg_expense).toBe(round2((150.5 + 350.25) / 2)); // 250.38
      expect(servicios.last_expense_date).toEqual(DATE_NEW);

      expect(papeleria.category_name).toBe('Papelería');
      expect(papeleria.expense_count).toBe(1);
      expect(papeleria.total_amount).toBe(80.0);
      expect(papeleria.avg_expense).toBe(80.0);
      expect(papeleria.last_expense_date).toEqual(DATE_OTHER);

      expect(sinCategoria.category_name).toBe('Sin categoría');
      expect(sinCategoria.expense_count).toBe(1);
      expect(sinCategoria.total_amount).toBe(45.0);
      expect(sinCategoria.avg_expense).toBe(45.0);
      expect(sinCategoria.last_expense_date).toEqual(DATE_OTHER);
    });

    it('supports pagination in getExpensesSummary', async () => {
      prisma.expenses.findMany.mockResolvedValue(MOCK_EXPENSES);

      const paginatedResult = await service.getExpensesSummary({
        ...QUERY,
        page: 2,
        limit: 1,
      } as any);

      expect(paginatedResult.total).toBe(3);
      expect(paginatedResult.page).toBe(2);
      expect(paginatedResult.limit).toBe(1);
      expect(paginatedResult.data).toHaveLength(1);
      expect(paginatedResult.data[0].category_name).toBe('Papelería');
    });

    it('returns raw unpaginated dataset for getExpensesSummaryForExport', async () => {
      prisma.expenses.findMany.mockResolvedValue(MOCK_EXPENSES);

      const exportRows = await service.getExpensesSummaryForExport(QUERY as any);

      expect(exportRows).toHaveLength(3);
      expect(exportRows[0].category_name).toBe('Servicios Públicos');
      expect(exportRows[0].last_expense_date).toBeInstanceOf(Date);
      expect(exportRows[0].total_amount).toBe(500.75);
      expect(typeof exportRows[0].avg_expense).toBe('number');
    });
  });

  describe('getRefundsSummary & getRefundsList (QUI-631)', () => {
    const sqlText = (q: any): string =>
      Array.isArray(q) ? q.join('') : (q?.strings ?? []).join('');

    /**
     * Wires the refunds summary mocks. `current`/`previous` are the period
     * aggregates; `revenue` the two operating-revenue aggregates (current,
     * previous); `raw` answers each $queryRaw by its SQL shape.
     */
    const setupSummary = (opts: {
      current: { amount: number; subtotal: number; tax: number; shipping: number; count: number; interest?: number };
      previous: { amount: number; count: number; tax?: number; interest?: number };
      revenue: [number, number];
      inconsistent?: number;
      /** Freight tax inside the refunded shipping: [current, previous]. */
      shippingTax?: [number, number];
      /** Tip returned inside the refunds: [current, previous]. */
      tipRefund?: [number, number];
      /** Refunded sales cancelled later (QUI-1311): [current, previous]. */
      cancelledSales?: [number, number];
      /** Money returned that was never a sale (QUI-1311): [current, previous]. */
      unbooked?: [number, number];
      series?: Array<{ period: string; amount: number; count: number }>;
      /** Returns settled without a refund (QUI-1402), already grouped. */
      withoutRefund?: unknown[];
    }) => {
      prisma.refunds.aggregate
        .mockResolvedValueOnce({
          _sum: {
            amount: opts.current.amount,
            subtotal_refund: opts.current.subtotal,
            tax_refund: opts.current.tax,
            shipping_refund: opts.current.shipping,
            interest_refund: opts.current.interest ?? 0,
          },
          _count: { id: opts.current.count },
        })
        .mockResolvedValueOnce({
          _sum: {
            amount: opts.previous.amount,
            tax_refund: opts.previous.tax ?? 0,
            interest_refund: opts.previous.interest ?? 0,
          },
          _count: { id: opts.previous.count },
        });
      prisma.refunds.groupBy = jest.fn().mockResolvedValue([]);
      prisma.order_return_decisions.groupBy = jest.fn().mockResolvedValue(opts.withoutRefund ?? []);
      const revenueAgg = (subtotal: number) => ({
        _sum: {
          subtotal_amount: subtotal,
          discount_amount: 0,
          shipping_cost: 0,
          shipping_tax_amount: 0,
          tax_amount: 0,
        },
      });
      prisma.orders.aggregate
        .mockResolvedValueOnce(revenueAgg(opts.revenue[0]))
        .mockResolvedValueOnce(revenueAgg(opts.revenue[1]));
      const shippingTaxQueue = [...(opts.shippingTax ?? [0, 0])];
      const tipQueue = [...(opts.tipRefund ?? [0, 0])];
      const cancelledSalesQueue = [...(opts.cancelledSales ?? [0, 0])];
      const unbookedQueue = [...(opts.unbooked ?? [0, 0])];
      prisma.$queryRaw.mockImplementation((q: any) => {
        const text = sqlText(q);
        if (text.includes('AS tip_refund')) {
          return Promise.resolve([{ tip_refund: tipQueue.shift() ?? 0 }]);
        }
        if (text.includes('AS unbooked_refund')) {
          return Promise.resolve([{ unbooked_refund: unbookedQueue.shift() ?? 0 }]);
        }
        if (text.includes('AS cancelled_sales')) {
          return Promise.resolve([
            { cancelled_sales: cancelledSalesQueue.shift() ?? 0 },
          ]);
        }
        if (text.includes('shipping_tax_refund')) {
          // Called current first, then previous (Promise.all order).
          return Promise.resolve([
            { shipping_tax_refund: shippingTaxQueue.shift() ?? 0 },
          ]);
        }
        if (text.includes('ABS(')) {
          return Promise.resolve([{ count: BigInt(opts.inconsistent ?? 0) }]);
        }
        if (text.includes('AS period')) {
          return Promise.resolve(opts.series ?? []);
        }
        return Promise.resolve([]); // top products
      });
    };

    it('return_rate and previous_return_rate are null (not 0) without operating revenue', async () => {
      setupSummary({
        current: { amount: 500, subtotal: 500, tax: 0, shipping: 0, count: 1 },
        previous: { amount: 0, count: 0 },
        revenue: [0, 0],
      });

      const result = await service.getRefundsSummary(QUERY as any);

      expect(result.return_rate).toBeNull();
      expect(result.previous_return_rate).toBeNull();
      expect(result.refunds_count).toBe(1);
      expect(result.previous_refunds_count).toBe(0);
      expect(result.previous_total_refunds).toBe(0);
      // No previous refunds → no base for any growth.
      expect(result.average_refund_growth).toBeNull();
      expect(result.refunds_growth).toBeNull();
    });

    it('computes return_rate, previous_return_rate and average_refund_growth with a base', async () => {
      setupSummary({
        current: { amount: 300, subtotal: 300, tax: 0, shipping: 0, count: 2 },
        previous: { amount: 100, count: 1 },
        revenue: [3000, 2000],
      });

      const result = await service.getRefundsSummary(QUERY as any);

      expect(result.return_rate).toBe(10); // 300 / 3000
      expect(result.previous_return_rate).toBe(5); // 100 / 2000
      expect(result.average_refund).toBe(150);
      expect(result.previous_total_refunds).toBe(100);
      expect(result.previous_refunds_count).toBe(1);
      // avg 150 vs 100 → +50 %
      expect(result.average_refund_growth).toBe(50);
      expect(result.refunds_count_growth).toBe(100);
    });

    it('QUI-1402: lo repuesto muestra lo que asumió la tienda y no entra en lo reembolsado', async () => {
      setupSummary({
        current: { amount: 300, subtotal: 300, tax: 0, shipping: 0, count: 2 },
        previous: { amount: 100, count: 1 },
        revenue: [3000, 2000],
        withoutRefund: [
          { decision: 'replace', replacement_status: 'delivered', _sum: { quantity: 3, replacement_cost: 90, returned_cost: 30 } },
          { decision: 'replace', replacement_status: 'pending', _sum: { quantity: 2, replacement_cost: 0, returned_cost: 10 } },
          { decision: 'customer_assumes', replacement_status: null, _sum: { quantity: 1, replacement_cost: 0, returned_cost: 5 } },
        ],
      });

      const result = await service.getRefundsSummary(QUERY as any);

      expect(result.without_refund).toEqual({
        replaced_units: 3, pending_units: 2, customer_units: 1, store_cost: 60,
      });
      expect(result.total_refunds).toBe(300);
      expect(result.return_rate).toBe(10);
    });

    it('QUI-1398: los intereses devueltos suman en el total y el motivo, no en la tasa', async () => {
      setupSummary({
        current: { amount: 1000000, subtotal: 1000000, tax: 0, shipping: 0, count: 1, interest: 40000 },
        previous: { amount: 100000, count: 1, interest: 4000 },
        revenue: [10000000, 2000000],
      });
      prisma.refunds.groupBy = jest.fn().mockResolvedValue([
        { reason: 'Daño', _count: { id: 1 }, _sum: { amount: 1000000, interest_refund: 40000 } },
      ]);

      const result = await service.getRefundsSummary(QUERY as any);

      expect(result.total_refunds).toBe(1040000);
      expect(result.interest_refunds).toBe(40000);
      expect(result.previous_total_refunds).toBe(104000);
      expect(result.by_reason).toEqual([{ reason: 'Daño', count: 1, amount: 1040000 }]);
      expect(result.return_rate).toBe(10); // 1.000.000 / 10.000.000
      expect(result.previous_return_rate).toBe(5); // 100.000 / 2.000.000
      const series = prisma.$queryRaw.mock.calls.find((c) => sqlText(c[0]).includes('AS period'));
      expect(sqlText(series![0])).toContain('SUM(r.amount + r.interest_refund)');
    });

    it('QUI-1311: cancelar una venta ya reembolsada no mueve la tasa ni infla los ingresos', async () => {
      // Venta de 300 reembolsada; antes de cancelarla la base era 3000.
      setupSummary({
        current: { amount: 300, subtotal: 300, tax: 0, shipping: 0, count: 1 },
        previous: { amount: 100, count: 1 },
        revenue: [2700, 1900],
        cancelledSales: [300, 100],
      });

      const result = await service.getRefundsSummary(QUERY as any);

      expect(result.return_rate).toBe(10); // 300 / (2700 + 300)
      expect(result.previous_return_rate).toBe(5); // 100 / (1900 + 100)
      expect(result.revenue_for_period).toBe(2700);
    });

    it('QUI-1311: el dinero que entró sin venta y se devolvió no sube la tasa, pero sí sale en el total', async () => {
      setupSummary({
        current: { amount: 308, subtotal: 308, tax: 0, shipping: 0, count: 2 },
        previous: { amount: 105, count: 2 },
        revenue: [3000, 2000],
        unbooked: [8, 5],
      });

      const result = await service.getRefundsSummary(QUERY as any);

      expect(result.return_rate).toBe(10); // (308 - 8) / 3000
      expect(result.previous_return_rate).toBe(5); // (105 - 5) / 2000
      expect(result.total_refunds).toBe(308);
    });

    it('QUI-631: a store that sells WITHOUT tax keeps the same return rate (base = total)', async () => {
      // tax_refund = 0 and untaxed freight: the pre-tax refund IS the total.
      setupSummary({
        current: { amount: 450, subtotal: 400, tax: 0, shipping: 50, count: 3 },
        previous: { amount: 120, count: 1, tax: 0 },
        revenue: [3000, 2400],
        shippingTax: [0, 0],
      });

      const result = await service.getRefundsSummary(QUERY as any);

      expect(result.return_rate).toBe(15); // 450 / 3000, same as before
      expect(result.previous_return_rate).toBe(5); // 120 / 2400
      expect(result.total_refunds).toBe(450);
      expect(result.tax_refunds).toBe(0);
    });

    it('QUI-631: with VAT the return rate excludes the refunded tax (numerator and denominator pre-tax)', async () => {
      // Refund: subtotal 1000 + VAT 190 + freight 119 (of which 19 is freight
      // VAT) = 1309 gross. Pre-tax refund = 1309 - 190 - 19 = 1100.
      // Revenue (computeOperatingRevenue) is already pre-tax: 11000.
      setupSummary({
        current: { amount: 1309, subtotal: 1000, tax: 190, shipping: 119, count: 1 },
        previous: { amount: 595, count: 1, tax: 95 },
        revenue: [11000, 5000],
        shippingTax: [19, 0],
      });

      const result = await service.getRefundsSummary(QUERY as any);

      // Before QUI-631: 1309 / 11000 = 11.9 % (gross vs net base).
      expect(result.return_rate).toBe(10); // 1100 / 11000
      expect(result.return_rate!).toBeLessThan((1309 / 11000) * 100);
      expect(result.previous_return_rate).toBe(10); // (595 - 95) / 5000
      // The money cards stay gross: only the rate changes base.
      expect(result.total_refunds).toBe(1309);
      expect(result.tax_refunds).toBe(190);
      expect(result.previous_total_refunds).toBe(595);
      // Freight-tax query is store-scoped and over the same refund states.
      const shippingTaxCalls = prisma.$queryRaw.mock.calls.filter((c) =>
        sqlText(c[0]).includes('shipping_tax_refund'),
      );
      expect(shippingTaxCalls).toHaveLength(2);
      for (const c of shippingTaxCalls) {
        expect(sqlText(c[0])).toContain("r.state IN ('completed', 'approved')");
        expect(c.slice(1)).toContain(1);
      }
    });

    it('inconsistent_refunds counts only the rows whose split does not add up, scoped to the store', async () => {
      // Aggregates do not add up (1000 vs 900) but only 1 row is wrong:
      // the old logic flagged all 5 refunds.
      setupSummary({
        current: { amount: 1000, subtotal: 800, tax: 100, shipping: 0, count: 5 },
        previous: { amount: 0, count: 0 },
        revenue: [10000, 0],
        inconsistent: 1,
      });

      const result = await service.getRefundsSummary(QUERY as any);

      expect(result.inconsistent_refunds).toBe(1);
      const inconsistentCall = prisma.$queryRaw.mock.calls.find((c) =>
        sqlText(c[0]).includes('ABS('),
      );
      expect(inconsistentCall).toBeDefined();
      const sql = inconsistentCall![0] as Prisma.Sql;
      expect(sql.sql).toContain('o.store_id = ?');
      expect(sql.sql).toContain('COALESCE(r.subtotal_refund, 0)');
      expect(sql.sql).toContain("r.state IN ('completed', 'approved')");
      expect(sql.values).toEqual(expect.arrayContaining([1]));
    });

    it('QUI-1293: the tip returned with a refund is neither an inconsistent split nor part of the return rate', async () => {
      // Refund of $124.300 = products 113.000 + tip 11.300 (residue = tip).
      setupSummary({
        current: { amount: 124300, subtotal: 113000, tax: 0, shipping: 0, count: 1 },
        previous: { amount: 62150, count: 1, tax: 0 },
        revenue: [1130000, 565000],
        tipRefund: [11300, 5650],
        inconsistent: 0,
      });

      const result = await service.getRefundsSummary(QUERY as any);

      expect(result.return_rate).toBe(10); // (124300 - 11300) / 1130000
      expect(result.previous_return_rate).toBe(10); // (62150 - 5650) / 565000
      // The money cards stay what was actually returned.
      expect(result.total_refunds).toBe(124300);

      const inconsistentSql = prisma.$queryRaw.mock.calls.find((c) =>
        sqlText(c[0]).includes('ABS('),
      )![0] as Prisma.Sql;
      expect(inconsistentSql.sql).toContain('BETWEEN 0 AND COALESCE(o.tip_amount, 0)');
      const tipCalls = prisma.$queryRaw.mock.calls.filter((c) =>
        sqlText(c[0]).includes('AS tip_refund'),
      );
      expect(tipCalls).toHaveLength(2);
      for (const c of tipCalls) {
        expect(sqlText(c[0])).toContain('o.store_id =');
        expect(sqlText(c[0])).toContain('t.residue <= t.tip');
        expect(c.slice(1)).toContain(1);
      }
    });

    it('emits a zero-filled daily series in the store local calendar', async () => {
      setupSummary({
        current: { amount: 200, subtotal: 200, tax: 0, shipping: 0, count: 2 },
        previous: { amount: 0, count: 0 },
        revenue: [1000, 0],
        series: [{ period: '2026-07-09', amount: 200, count: 2 }],
      });

      const result = await service.getRefundsSummary({
        date_from: '2026-07-08',
        date_to: '2026-07-10',
      } as any);

      expect(result.series).toEqual([
        { period: '2026-07-08', amount: 0, count: 0 },
        { period: '2026-07-09', amount: 200, count: 2 },
        { period: '2026-07-10', amount: 0, count: 0 },
      ]);
      const seriesCall = prisma.$queryRaw.mock.calls.find((c) =>
        sqlText(c[0]).includes('AS period'),
      );
      expect((seriesCall![0] as Prisma.Sql).sql).toContain(
        "AT TIME ZONE 'America/Bogota'",
      );
    });

    it('getRefundsList paginates the recognized refunds of the period, newest first', async () => {
      const createdAt = new Date('2026-07-08T18:30:00.000Z');
      prisma.refunds.findMany = jest.fn().mockResolvedValue([
        {
          id: 9,
          created_at: createdAt,
          order_id: 77,
          amount: new Prisma.Decimal('1500.50'),
          reason: 'Producto dañado',
          state: 'completed',
          refund_method: 'cash',
          orders: {
            order_number: 'ORD-77',
            customer_alias: null,
            users: { first_name: 'Ana', last_name: 'Pérez' },
          },
        },
        {
          id: 8,
          created_at: createdAt,
          order_id: 76,
          amount: 200,
          interest_refund: new Prisma.Decimal('8.50'),
          reason: null,
          state: 'approved',
          refund_method: null,
          orders: { order_number: 'ORD-76', customer_alias: null, users: null },
        },
      ]);
      prisma.refunds.count = jest.fn().mockResolvedValue(45);

      const result = await service.getRefundsList({
        ...QUERY,
        page: 2,
        limit: 20,
      } as any);

      const args = (prisma.refunds.findMany as jest.Mock).mock.calls[0][0];
      expect(args.skip).toBe(20);
      expect(args.take).toBe(20);
      expect(args.orderBy[0]).toEqual({ created_at: 'desc' });
      expect(args.where.state).toEqual({ in: ['completed', 'approved'] });
      // Same tz-aware window as the cards: local day 2026-07-08 in Bogotá.
      expect(args.where.created_at.gte.toISOString()).toBe(
        '2026-07-08T05:00:00.000Z',
      );
      expect(args.where.created_at.lte.toISOString()).toBe(
        '2026-07-09T04:59:59.999Z',
      );
      expect((prisma.refunds.count as jest.Mock).mock.calls[0][0]).toEqual({
        where: args.where,
      });

      expect(result.total).toBe(45);
      expect(result.page).toBe(2);
      expect(result.limit).toBe(20);
      expect(result.data[0]).toEqual({
        id: 9,
        created_at: '2026-07-08T18:30:00.000Z',
        order_id: 77,
        order_number: 'ORD-77',
        customer_name: 'Ana Pérez',
        amount: 1500.5,
        reason: 'Producto dañado',
        state: 'completed',
        refund_method: 'cash',
      });
      expect(result.data[1].customer_name).toBeNull();
      expect(result.data[1].amount).toBe(208.5); // con sus intereses (QUI-1398)
    });

    it('getRefundsList caps limit at 100 and defaults to page 1 / limit 20', async () => {
      prisma.refunds.findMany = jest.fn().mockResolvedValue([]);
      prisma.refunds.count = jest.fn().mockResolvedValue(0);

      const capped = await service.getRefundsList({ ...QUERY, limit: 500 } as any);
      expect(capped.limit).toBe(100);
      expect((prisma.refunds.findMany as jest.Mock).mock.calls[0][0].take).toBe(100);

      const defaults = await service.getRefundsList(QUERY as any);
      expect(defaults.page).toBe(1);
      expect(defaults.limit).toBe(20);
      expect((prisma.refunds.findMany as jest.Mock).mock.calls[1][0].skip).toBe(0);
    });

    it('getRefundsList caps page so skip never overflows Int32, and treats limit <= 0 as the default', async () => {
      prisma.refunds.findMany = jest.fn().mockResolvedValue([]);
      prisma.refunds.count = jest.fn().mockResolvedValue(0);
      const findMany = prisma.refunds.findMany as jest.Mock;

      const huge = await service.getRefundsList({
        ...QUERY,
        page: 1_000_000_000,
        limit: 100,
      } as any);
      expect(huge.page).toBe(100_000);
      expect(findMany.mock.calls[0][0].skip).toBe(99_999 * 100);
      expect(findMany.mock.calls[0][0].skip).toBeLessThan(2_147_483_647);

      const zero = await service.getRefundsList({ ...QUERY, limit: 0 } as any);
      const negative = await service.getRefundsList({
        ...QUERY,
        page: -3,
        limit: -10,
      } as any);
      expect(zero.limit).toBe(20);
      expect(negative.limit).toBe(20);
      expect(negative.page).toBe(1);
      expect(findMany.mock.calls[2][0].skip).toBe(0);
      expect(findMany.mock.calls[2][0].take).toBe(20);
    });

    it('both refund endpoints reject a missing store context with STORE_CONTEXT_001 before querying', async () => {
      (RequestContextService.getContext as jest.Mock).mockReturnValue({
        organization_id: 12,
        store_id: undefined,
      });
      prisma.refunds.findMany = jest.fn();
      prisma.refunds.count = jest.fn();
      prisma.refunds.groupBy = jest.fn();

      await expect(service.getRefundsSummary(QUERY as any)).rejects.toMatchObject({
        errorCode: 'STORE_CONTEXT_001',
      });
      await expect(service.getRefundsList(QUERY as any)).rejects.toMatchObject({
        errorCode: 'STORE_CONTEXT_001',
      });
      expect(prisma.refunds.aggregate).not.toHaveBeenCalled();
      expect(prisma.refunds.findMany).not.toHaveBeenCalled();
      expect(prisma.refunds.count).not.toHaveBeenCalled();
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('scopes every raw refunds query (top products included) to the context store', async () => {
      (RequestContextService.getContext as jest.Mock).mockReturnValue({
        organization_id: 12,
        store_id: 42,
      });
      setupSummary({
        current: { amount: 0, subtotal: 0, tax: 0, shipping: 0, count: 0 },
        previous: { amount: 0, count: 0 },
        revenue: [0, 0],
      });

      await service.getRefundsSummary(QUERY as any);

      // Prisma.sql queries arrive as one Sql object; the tagged-template ones
      // (freight tax, QUI-631) as (strings, ...values).
      const calls = prisma.$queryRaw.mock.calls.map((c) =>
        Array.isArray(c[0])
          ? { text: sqlText(c[0]), values: c.slice(1) }
          : { text: (c[0] as Prisma.Sql).sql, values: (c[0] as Prisma.Sql).values },
      );
      const topProducts = calls.find((q) => q.text.includes('refund_items'));
      expect(topProducts).toBeDefined();
      // QUI-1293: + the two tip-returned queries (current, previous).
      // QUI-1311: + the two refunded-then-cancelled sales queries.
      // QUI-1311: + the two never-booked refund queries.
      expect(calls).toHaveLength(11);
      for (const q of calls) {
        expect(q.text).toContain('o.store_id = ');
        expect(q.values).toContain(42);
      }
    });

    it('by_reason merges null, empty and whitespace-only reasons into one "no reason" row', async () => {
      setupSummary({
        current: { amount: 600, subtotal: 600, tax: 0, shipping: 0, count: 6 },
        previous: { amount: 0, count: 0 },
        revenue: [6000, 0],
      });
      prisma.refunds.groupBy = jest.fn().mockResolvedValue([
        { reason: 'Producto dañado', _count: { id: 2 }, _sum: { amount: 200 } },
        { reason: null, _count: { id: 1 }, _sum: { amount: 100 } },
        { reason: '', _count: { id: 1 }, _sum: { amount: 50.5 } },
        { reason: '   ', _count: { id: 1 }, _sum: { amount: 49.5 } },
        { reason: 'Producto dañado ', _count: { id: 1 }, _sum: { amount: 200 } },
      ]);

      const result = await service.getRefundsSummary(QUERY as any);

      expect(result.by_reason).toEqual([
        { reason: 'Producto dañado', count: 3, amount: 400 },
        { reason: null, count: 3, amount: 200 },
      ]);
    });
  });
});
