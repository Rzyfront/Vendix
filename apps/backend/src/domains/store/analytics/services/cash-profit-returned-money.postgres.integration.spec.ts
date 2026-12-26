import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { FinancialAnalyticsService } from './financial-analytics.service';

/**
 * QUI-1397 — como dueño, quiero que «Ganancias» cuente una sola vez el costo y el IVA de
 * una venta aunque el cliente pague, reciba dinero de vuelta y vuelva a pagar en días
 * distintos, para que la suma de los días sea lo que de verdad gané.
 *
 * Venta de $100.000 con IVA incluido de $15.966,39 y costo de $50.000.
 */
describeDestructiveE2E('«Ganancias» con dinero devuelto, contra Postgres real (QUI-1397)', () => {
  jest.setTimeout(60_000);
  const TAX = 15_966.39;
  /** IVA de la venta después de rebajarla a $80.000. */
  const TAX_AFTER_DISCOUNT = 12_773.11;
  const DAYS = ['2026-03-10', '2026-03-11', '2026-03-12'];
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  const service = new FinancialAnalyticsService(
    prisma,
    { get: async () => undefined, set: async () => undefined } as never,
  );
  let methodId: number;
  let organizationId: number;
  let sequence = 0;

  interface Move { day: number; amount: number; withheld?: number }
  interface Sale {
    payments: Move[];
    refunds?: Array<Move & { effect: 'owed' | 'discount' | null }>;
    total?: number;
    tax?: number;
    state?: 'finished' | 'refunded' | 'cancelled';
  }
  // Mediodía en Bogotá.
  const at = (day: number) => new Date(`${DAYS[day]}T17:00:00.000Z`);

  /** Cada venta va en su propia tienda: lo que se lee es solo de ella. */
  async function sell(sale: Sale) {
    const tag = `gan-${run}-${++sequence}`;
    const store = await db.stores.create({
      data: { name: tag, slug: tag, organization_id: organizationId },
    });
    const method = await db.store_payment_methods.create({
      data: { store_id: store.id, system_payment_method_id: methodId },
    });
    const total = sale.total ?? 100_000;
    const tax = sale.tax ?? TAX;
    await db.orders.create({
      data: {
        store_id: store.id, order_number: tag, state: sale.state ?? 'finished', currency: 'COP',
        subtotal_amount: total - tax, tax_amount: tax, grand_total: total, created_at: at(0),
        order_items: {
          create: [{
            product_name: 'Silla', quantity: 1, unit_price: total - tax, total_price: total - tax,
            cost_price: 50_000,
            order_item_taxes: {
              create: [{ tax_name: 'IVA', tax_rate: 0.19, tax_amount: tax, tax_type: 'iva' }],
            },
          }],
        },
        payments: {
          create: sale.payments.map((payment) => ({
            amount: payment.amount, withheld_amount: payment.withheld ?? 0, state: 'succeeded' as const,
            paid_at: at(payment.day), store_payment_method_id: method.id,
          })),
        },
        refunds: {
          create: (sale.refunds ?? []).map((refund) => ({
            amount: refund.amount, state: 'completed' as const, refund_method: 'cash',
            processed_at: at(refund.day), order_effect: refund.effect,
            order_discount_amount: refund.effect === 'discount' ? refund.amount : null,
          })),
        },
      },
    });
    const read = (from: number, to: number) =>
      RequestContextService.runIsolated(
        {
          store_id: store.id, organization_id: organizationId, is_super_admin: false, is_owner: true,
          permissions: [],
        } as never,
        async () => {
          const { cash } = await service.getProfitLossSummary({
            date_from: DAYS[from], date_to: DAYS[to],
          } as never);
          return {
            cogs: cash.cost_of_goods_sold, tax: cash.passthrough_tax,
            profit: cash.net_profit, orders: cash.order_count,
          };
        },
      );
    const days = [await read(0, 0), await read(1, 1), await read(2, 2)];
    const sum = (key: 'cogs' | 'tax' | 'profit') => days.reduce((acc, day) => acc + day[key], 0);
    return {
      days,
      byDay: { cogs: sum('cogs'), tax: sum('tax'), profit: sum('profit') },
      together: await read(0, 2),
    };
  }

  /** Sumar los días dice lo mismo que mirar el período completo. */
  const expectBoth = (
    result: Awaited<ReturnType<typeof sell>>,
    expected: { cogs: number; tax: number; profit: number },
  ) => {
    for (const key of ['cogs', 'tax', 'profit'] as const) {
      expect(Math.abs(result.byDay[key] - expected[key])).toBeLessThanOrEqual(0.02);
      expect(Math.abs(result.together[key] - expected[key])).toBeLessThanOrEqual(0.02);
    }
  };

  beforeAll(async () => {
    assertDisposableDatabase();
    const tag = `gan-${run}`;
    organizationId = (
      await db.organizations.create({ data: { name: tag, slug: tag, email: `${tag}@example.com` } })
    ).id;
    methodId = (
      await db.system_payment_methods.create({
        data: { name: tag, display_name: 'Efectivo', type: 'cash', provider: 'internal' },
      })
    ).id;
  });
  afterAll(() => prisma.$disconnect());

  const WHOLE = { cogs: 50_000, tax: TAX, profit: 34_033.61 };

  it('se devuelve y «lo sigue debiendo»; lo paga al otro día', async () => {
    const sale = await sell({
      payments: [{ day: 0, amount: 100_000 }, { day: 1, amount: 20_000 }],
      refunds: [{ day: 0, amount: 20_000, effect: 'owed' }],
    });
    expect(sale.days[0].cogs).toBeCloseTo(40_000, 1);
    expect(sale.days[1].cogs).toBeCloseTo(10_000, 1);
    expectBoth(sale, WHOLE);
  });

  it('se devuelve en un día sin pagos y se paga después: ese día baja y luego sube lo mismo', async () => {
    const sale = await sell({
      payments: [{ day: 0, amount: 100_000 }, { day: 2, amount: 20_000 }],
      refunds: [{ day: 1, amount: 20_000, effect: 'owed' }],
    });
    // Lo ya mostrado el primer día no cambia.
    expect(sale.days[0]).toMatchObject({ cogs: 50_000, profit: 34_033.61, orders: 1 });
    expect(sale.days[1]).toMatchObject({ cogs: -10_000, orders: 0 });
    expect(sale.days[1].profit + sale.days[2].profit).toBeCloseTo(0, 1);
    expectBoth(sale, WHOLE);
  });

  it('si nunca lo paga, falta solo la parte que debe', async () => {
    const sale = await sell({
      payments: [{ day: 0, amount: 100_000 }],
      refunds: [{ day: 1, amount: 20_000, effect: 'owed' }],
    });
    expectBoth(sale, { cogs: 40_000, tax: TAX * 0.8, profit: 27_226.89 });
  });

  it('dos pagos en días distintos y una parte queda como descuento', async () => {
    const sale = await sell({
      total: 80_000, tax: TAX_AFTER_DISCOUNT,
      payments: [{ day: 0, amount: 50_000 }, { day: 1, amount: 50_000 }],
      refunds: [{ day: 1, amount: 20_000, effect: 'discount' }],
    });
    expect(sale.days[0].cogs).toBeCloseTo(25_000, 1);
    expect(sale.days[1].cogs).toBeCloseTo(25_000, 1);
    expectBoth(sale, { cogs: 50_000, tax: TAX_AFTER_DISCOUNT, profit: 17_226.89 });
  });

  it('se perdona el 100 %: el cliente se quedó con el producto y su costo sigue contando', async () => {
    const sale = await sell({
      total: 0, tax: 0,
      payments: [{ day: 0, amount: 100_000 }],
      refunds: [{ day: 1, amount: 100_000, effect: 'discount' }],
    });
    expectBoth(sale, { cogs: 50_000, tax: 0, profit: -50_000 });
  });

  it('una integración que no elige tampoco pasa del 100 %', async () => {
    const sale = await sell({
      payments: [{ day: 0, amount: 100_000 }, { day: 1, amount: 20_000 }],
      refunds: [{ day: 0, amount: 20_000, effect: null }],
    });
    expectBoth(sale, WHOLE);
  });

  it('si después se devuelve toda la venta, lo que debía ya no se debe', async () => {
    const sale = await sell({
      state: 'refunded',
      payments: [{ day: 0, amount: 100_000 }],
      refunds: [{ day: 1, amount: 20_000, effect: 'owed' }],
    });
    expect(sale.byDay.cogs).toBeCloseTo(50_000, 1);
  });

  it('sin devoluciones todo sigue igual: abonos y retención', async () => {
    const parts = await sell({ payments: [{ day: 0, amount: 30_000 }, { day: 2, amount: 70_000 }] });
    expect(parts.days.map((day) => day.cogs)).toEqual([15_000, 0, 35_000]);
    expectBoth(parts, WHOLE);
    const withheld = await sell({ payments: [{ day: 0, amount: 97_500, withheld: 2_500 }] });
    expect(withheld.days[0]).toMatchObject({ cogs: 50_000, profit: 34_033.61 });
  });
});
