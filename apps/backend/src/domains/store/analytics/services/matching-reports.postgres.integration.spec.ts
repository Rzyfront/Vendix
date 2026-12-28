import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { cashCancellationNotes } from '../../orders/shared/emptied-order.util';
import { SURPLUS_ABONO_REFERENCE } from '../../payments/utils/credit-payment-legs.util';
import { FinancialAnalyticsService } from './financial-analytics.service';
import { PaymentsAnalyticsService } from './payments-analytics.service';

/**
 * QUI-1418 — como dueño, quiero ver la misma ganancia y los mismos impuestos en el
 * Panel, el Estado de Resultados y el Resumen de Impuestos, para confiar en los números.
 *
 * Cada venta es de $119.000: $100.000 más $19.000 de IVA, con costo de $60.000.
 */
describeDestructiveE2E('Panel, Estado de Resultados e impuestos dicen lo mismo (QUI-1418)', () => {
  jest.setTimeout(60_000);
  const DAYS = ['2026-03-10', '2026-03-11'];
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  const service = new FinancialAnalyticsService(
    prisma,
    { get: async () => undefined, set: async () => undefined } as never,
  );
  const paymentsReport = new PaymentsAnalyticsService(prisma);
  let methodId: number;
  let organizationId: number;
  let customerId: number;
  let sequence = 0;
  // Mediodía en Bogotá.
  const at = (day: number) => new Date(`${DAYS[day]}T17:00:00.000Z`);

  interface Sale {
    state: 'finished' | 'refunded' | 'cancelled';
    payments: Array<{ day: number; amount: number; state: 'succeeded' | 'refunded' | 'partially_refunded' | 'cancelled' }>;
    /** Abonos de Cartera. `pos`: refleja el primer pago; `surplus`: pagado con saldo a favor. */
    abonos?: Array<{ day: number; amount: number; from?: 'pos' | 'surplus' }>;
    refund?: {
      day: number; amount: number; tax: number; shipping?: number;
      /** Intereses que salieron aparte de `amount` (QUI-1398). */
      interest?: number;
      /** Unidades que vuelven al inventario (de 2). */
      units?: number;
      /** `payment`: enlazada al pago. `notes`: varios pagos en efectivo. `abono`: cancelación del
       * primer abono de Cartera. `none`: devolución de una venta sin pagos propios. */
      link: 'payment' | 'notes' | 'abono' | 'none';
      state?: 'completed' | 'processing';
    };
    /** Envío con su IVA incluido. */
    freight?: { cost: number; tax: number };
    tax_type?: 'iva' | 'inc';
  }

  /** Cada venta va en su propia tienda: lo que se lee es solo de ella. */
  async function sell(sale: Sale) {
    const tag = `cuadre-${run}-${++sequence}`;
    const store = await db.stores.create({
      data: { name: tag, slug: tag, organization_id: organizationId },
    });
    await db.accounting_entities.create({
      data: {
        organization_id: organizationId, store_id: store.id, scope: 'STORE', fiscal_scope: 'STORE',
        name: tag, legal_name: tag, is_active: true,
      },
    });
    const method = await db.store_payment_methods.create({
      data: { store_id: store.id, system_payment_method_id: methodId },
    });
    const type = sale.tax_type ?? 'iva';
    const order = await db.orders.create({
      data: {
        store_id: store.id, order_number: tag, state: sale.state, currency: 'COP',
        subtotal_amount: 100_000, tax_amount: 19_000, created_at: at(0),
        shipping_cost: sale.freight?.cost ?? 0,
        shipping_tax_amount: sale.freight?.tax ?? 0,
        shipping_tax_type: sale.freight ? 'iva' : null,
        grand_total: 119_000 + (sale.freight?.cost ?? 0),
        order_items: {
          create: [{
            product_name: 'Silla', quantity: 2, unit_price: 50_000, total_price: 100_000,
            cost_price: 30_000,
            order_item_taxes: {
              create: [{ tax_name: type, tax_rate: 0.19, tax_amount: 19_000, tax_type: type }],
            },
          }],
        },
        payments: {
          create: sale.payments.map((payment) => ({
            amount: payment.amount, state: payment.state, paid_at: at(payment.day),
            store_payment_method_id: method.id,
          })),
        },
      },
      include: { payments: { orderBy: { id: 'asc' } }, order_items: true },
    });

    let abonoId: number | null = null;
    if (sale.abonos) {
      const paid = sale.abonos.reduce((sum, abono) => sum + abono.amount, 0);
      const receivable = await db.accounts_receivable.create({
        data: {
          organization_id: organizationId, store_id: store.id, customer_id: customerId,
          source_type: 'credit_sale',
          source_id: order.id, original_amount: 119_000, paid_amount: paid,
          balance: sale.state === 'cancelled' ? 0 : 119_000 - paid,
          issue_date: at(0), due_date: at(1),
          status: sale.state === 'cancelled' ? 'cancelled' : paid === 119_000 ? 'paid' : 'partial',
          ar_payments: {
            create: sale.abonos.map((abono) => ({
              amount: abono.amount, payment_date: at(abono.day),
              payment_id: abono.from === 'pos' ? order.payments[0].id : null,
              reference: abono.from === 'surplus' ? `${SURPLUS_ABONO_REFERENCE}999` : null,
            })),
          },
        },
        include: { ar_payments: { orderBy: { id: 'asc' } } },
      });
      abonoId = receivable.ar_payments[0].id;
    }
    if (sale.refund) {
      const { refund } = sale;
      await db.refunds.create({
        data: {
          order_id: order.id,
          payment_id: refund.link === 'payment' ? order.payments[0].id : null,
          ar_payment_id: refund.link === 'abono' ? abonoId : null,
          notes: refund.link === 'notes'
            ? cashCancellationNotes(order.payments.map((payment) => payment.id))
            : null,
          amount: refund.amount, tax_refund: refund.tax, shipping_refund: refund.shipping ?? 0,
          subtotal_refund: refund.amount - refund.tax - (refund.shipping ?? 0),
          interest_refund: refund.interest ?? 0,
          state: refund.state ?? 'completed', refund_method: 'cash',
          requested_at: at(refund.day),
          processed_at: refund.state === 'processing' ? null : at(refund.day), created_at: at(refund.day),
          refund_items: refund.units
            ? {
                create: [{
                  order_item_id: order.order_items[0].id, quantity: refund.units,
                  refund_amount: refund.amount, tax_amount: refund.tax, inventory_action: 'restock',
                }],
              }
            : undefined,
        },
      });
    }

    return (from: number, to: number) =>
      RequestContextService.runIsolated(
        {
          store_id: store.id, organization_id: organizationId, is_super_admin: false, is_owner: true,
          permissions: [],
        } as never,
        async () => {
          const query = { date_from: DAYS[from], date_to: DAYS[to] } as never;
          const { cash, bottom_line } = await service.getProfitLossSummary(query);
          const tax = await service.getTaxSummary(query);
          const payments = await paymentsReport.getSummary(query);
          const taxFile = await service.getTaxSummaryForExport(query);
          const financialFile = await service.getFinancialSummaryForExport(query);
          const taxRow = (type: string) => taxFile.find((row) => row.row_type === type)?.tax_collected;
          const metric = (name: string) => financialFile.find((row) => row.metric === name)?.value;
          // Los dos Excel dicen los mismos impuestos que la pantalla, en todos los casos.
          expect([taxRow('total'), taxRow('refunded'), taxRow('net')]).toEqual([
            tax.total_tax_collected, tax.total_tax_refunded, tax.net_tax,
          ]);
          expect([metric('tax_collected'), metric('tax_refunds')]).toEqual([
            tax.total_tax_collected, tax.total_tax_refunded,
          ]);
          return {
            paymentsNet: payments.net_collected,
            panel: cash.net_profit, balance: cash.balance, accumulated: cash.balance_accumulated,
            income: cash.income, refunds: cash.refunds, statement: bottom_line.net_profit,
            collected: tax.total_tax_collected, returned: tax.total_tax_refunded, net: tax.net_tax,
            vat: tax.net_vat_position, inc: tax.inc_generado,
          };
        },
      );
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    const tag = `cuadre-${run}`;
    organizationId = (
      await db.organizations.create({
        data: {
          name: tag, slug: tag, email: `${tag}@example.com`,
          fiscal_scope: 'STORE', operating_scope: 'STORE',
        },
      })
    ).id;
    customerId = (
      await db.users.create({
        data: {
          username: tag, email: `${tag}@example.com`, password: 'x', first_name: 'Ana',
          last_name: 'Ríos', organization_id: organizationId,
        },
      })
    ).id;
    methodId = (
      await db.system_payment_methods.create({
        data: { name: tag, display_name: 'Efectivo', type: 'cash', provider: 'internal' },
      })
    ).id;
  });
  afterAll(() => prisma.$disconnect());

  it('de contado: todo dice lo mismo', async () => {
    const read = await sell({
      state: 'finished', payments: [{ day: 0, amount: 119_000, state: 'succeeded' }],
    });
    expect(await read(0, 1)).toMatchObject({
      panel: 40_000, statement: 40_000, balance: 119_000,
      collected: 19_000, returned: 0, net: 19_000, vat: 19_000,
    });
  });

  it('a crédito: el Panel cuenta lo cobrado, como hoy', async () => {
    const unpaid = await sell({ state: 'finished', payments: [] });
    expect(await unpaid(0, 1)).toMatchObject({ panel: 0, statement: 40_000, balance: 0, net: 19_000 });
    const half = await sell({
      state: 'finished', payments: [{ day: 0, amount: 59_500, state: 'succeeded' }],
    });
    expect(await half(0, 1)).toMatchObject({
      panel: 20_000, statement: 40_000, balance: 59_500, net: 19_000,
    });
  });

  it('a crédito con abono y cancelada el mismo día: no gana ni pierde', async () => {
    const read = await sell({
      state: 'cancelled',
      payments: [{ day: 0, amount: 40_000, state: 'cancelled' }],
      refund: { day: 0, amount: 40_000, tax: 6_386.55, link: 'payment' },
    });
    expect(await read(0, 1)).toEqual({
      paymentsNet: 0, panel: 0, balance: 0, accumulated: 0, income: 40_000, refunds: 40_000, statement: 0,
      collected: 0, returned: 0, net: 0, vat: 0, inc: 0,
    });
  });

  it('el abono entra un día y se devuelve otro: cada movimiento queda en su día', async () => {
    const read = await sell({
      state: 'cancelled',
      payments: [{ day: 0, amount: 40_000, state: 'cancelled' }],
      refund: { day: 1, amount: 40_000, tax: 6_386.55, link: 'payment' },
    });
    expect(await read(0, 0)).toMatchObject({
      panel: 33_613.45, balance: 40_000, accumulated: 40_000, statement: 0,
    });
    expect(await read(1, 1)).toMatchObject({
      panel: -33_613.45, balance: -40_000, accumulated: 0, statement: 0,
    });
    expect(await read(0, 1)).toMatchObject({ panel: 0, balance: 0, accumulated: 0, statement: 0 });
  });

  it('los intereses que se devuelven con el abono tampoco restan', async () => {
    const read = await sell({
      state: 'cancelled',
      payments: [{ day: 0, amount: 42_000, state: 'cancelled' }],
      refund: { day: 1, amount: 40_000, interest: 2_000, tax: 6_386.55, link: 'payment' },
    });
    expect(await read(0, 0)).toMatchObject({ income: 42_000, balance: 42_000 });
    expect(await read(0, 1)).toMatchObject({
      income: 42_000, refunds: 42_000, panel: 0, balance: 0, accumulated: 0, statement: 0,
    });
  });

  it('dos abonos en efectivo de días distintos, devueltos juntos', async () => {
    const read = await sell({
      state: 'cancelled',
      payments: [
        { day: 0, amount: 30_000, state: 'cancelled' },
        { day: 1, amount: 10_000, state: 'cancelled' },
      ],
      refund: { day: 1, amount: 40_000, tax: 6_386.55, link: 'notes' },
    });
    expect(await read(0, 0)).toMatchObject({ balance: 30_000, income: 30_000 });
    expect(await read(1, 1)).toMatchObject({ balance: -30_000, income: 10_000 });
    expect(await read(0, 1)).toMatchObject({ panel: 0, balance: 0, accumulated: 0, statement: 0 });
  });

  it('cobrada por Cartera: cuenta igual que de contado, el día de cada abono', async () => {
    const read = await sell({
      state: 'finished', payments: [],
      abonos: [{ day: 0, amount: 59_500 }, { day: 1, amount: 59_500 }],
    });
    expect(await read(0, 0)).toMatchObject({ panel: 20_000, income: 59_500, balance: 59_500 });
    expect(await read(1, 1)).toMatchObject({ panel: 20_000, income: 59_500, accumulated: 119_000 });
    expect(await read(0, 1)).toMatchObject({
      panel: 40_000, statement: 40_000, balance: 119_000, accumulated: 119_000,
    });
  });

  it('cobrada por Cartera y devuelta: no gana ni pierde', async () => {
    const read = await sell({
      state: 'refunded', payments: [], abonos: [{ day: 0, amount: 119_000 }],
      refund: { day: 1, amount: 119_000, tax: 19_000, units: 2, link: 'none' },
    });
    expect(await read(0, 0)).toMatchObject({ panel: 40_000, balance: 119_000 });
    expect(await read(1, 1)).toMatchObject({ panel: -40_000, balance: -119_000, accumulated: 0 });
    expect(await read(0, 1)).toMatchObject({
      panel: 0, statement: 0, balance: 0, accumulated: 0, income: 119_000, refunds: 119_000,
      collected: 19_000, returned: 19_000, net: 0, vat: 0,
    });
  });

  it('cobrada por Cartera y devuelta a medias: igual que el Estado de Resultados', async () => {
    const read = await sell({
      state: 'finished', payments: [], abonos: [{ day: 0, amount: 119_000 }],
      refund: { day: 0, amount: 59_500, tax: 9_500, units: 1, link: 'none' },
    });
    expect(await read(0, 1)).toMatchObject({ panel: 20_000, statement: 20_000, balance: 59_500 });
  });

  it('mitad en el POS y mitad en Cartera: el pago reflejado en Cartera no suma dos veces', async () => {
    const abonos: Sale['abonos'] = [
      { day: 0, amount: 59_500, from: 'pos' }, { day: 0, amount: 59_500 },
    ];
    const paid = await sell({
      state: 'finished', payments: [{ day: 0, amount: 59_500, state: 'succeeded' }], abonos,
    });
    expect(await paid(0, 1)).toMatchObject({
      income: 119_000, panel: 40_000, statement: 40_000, accumulated: 119_000,
    });
    const returned = await sell({
      state: 'refunded', payments: [{ day: 0, amount: 59_500, state: 'refunded' }], abonos,
      refund: { day: 0, amount: 119_000, tax: 19_000, units: 2, link: 'payment' },
    });
    expect(await returned(0, 1)).toMatchObject({ panel: 0, statement: 0, balance: 0, accumulated: 0 });
  });

  it('con abono de Cartera y cancelada: entra y sale lo mismo, sin costo', async () => {
    const read = await sell({
      state: 'cancelled', payments: [], abonos: [{ day: 0, amount: 40_000 }],
      refund: { day: 1, amount: 40_000, tax: 6_386.55, link: 'abono' },
    });
    expect(await read(0, 0)).toMatchObject({ panel: 33_613.45, balance: 40_000 });
    expect(await read(0, 1)).toMatchObject({
      panel: 0, balance: 0, accumulated: 0, statement: 0, income: 40_000, refunds: 40_000,
    });
    const waiting = await sell({
      state: 'cancelled', payments: [], abonos: [{ day: 0, amount: 40_000 }],
      refund: { day: 0, amount: 40_000, tax: 6_386.55, link: 'abono', state: 'processing' },
    });
    expect(await waiting(0, 1)).toMatchObject({ panel: 0, balance: 0, accumulated: 0 });
  });

  it('un abono pagado con saldo a favor no es dinero nuevo', async () => {
    const read = await sell({
      state: 'finished', payments: [], abonos: [{ day: 0, amount: 40_000, from: 'surplus' }],
    });
    expect(await read(0, 1)).toMatchObject({ income: 0, panel: 0, balance: 0, accumulated: 0 });
  });

  it('un pago anulado sin devolución sigue sin contar', async () => {
    const read = await sell({
      state: 'cancelled', payments: [{ day: 0, amount: 119_000, state: 'cancelled' }],
    });
    expect(await read(0, 1)).toMatchObject({ panel: 0, balance: 0, income: 0, statement: 0 });
  });

  it('devolución total, también con envío gravado: los impuestos quedan en cero', async () => {
    const read = await sell({
      state: 'refunded', freight: { cost: 11_900, tax: 1_900 },
      payments: [{ day: 0, amount: 130_900, state: 'refunded' }],
      refund: { day: 0, amount: 130_900, tax: 19_000, shipping: 11_900, units: 2, link: 'payment' },
    });
    expect(await read(0, 1)).toMatchObject({
      panel: 0, statement: 0, balance: 0, collected: 20_900, returned: 20_900, net: 0, vat: 0,
    });
  });

  it('devolución parcial: se descuenta el IVA de lo devuelto', async () => {
    const read = await sell({
      state: 'finished',
      payments: [{ day: 0, amount: 119_000, state: 'partially_refunded' }],
      refund: { day: 0, amount: 59_500, tax: 9_500, units: 1, link: 'payment' },
    });
    expect(await read(0, 1)).toMatchObject({
      panel: 20_000, statement: 20_000, balance: 59_500,
      collected: 19_000, returned: 9_500, net: 9_500, vat: 9_500,
    });
  });

  it('impoconsumo: baja el neto y no toca el estimado de IVA', async () => {
    const read = await sell({
      state: 'finished', tax_type: 'inc',
      payments: [{ day: 0, amount: 119_000, state: 'partially_refunded' }],
      refund: { day: 0, amount: 59_500, tax: 9_500, units: 1, link: 'payment' },
    });
    expect(await read(0, 1)).toMatchObject({ inc: 19_000, returned: 9_500, net: 9_500, vat: 0 });
  });
});
