import type { Prisma } from '@prisma/client';
import {
  addReturnedChargeToBalance, assertWithinCreditBalance, creditBalanceDue, creditOrderBalanceDue, creditPaidAmount, moneyLeftInPaymentsCents, syncOrderBalanceFromPayments, withCreditReceivable,
} from './order-balance-sync.util';

/** QUI-1360 — el saldo de una venta a crédito cuenta los abonos de Cuentas por cobrar. */
function ledger(input: {
  order: Record<string, unknown>;
  payments?: Array<Record<string, unknown>>;
  abonos?: number[];
  installments?: number[];
  receivables?: Array<{ paid_amount: number; balance: number }>;
}) {
  const db = {
    order: { id: 1, grand_total: 100000, store_id: 4, payment_form: '2', ...input.order } as Record<string, any>,
    installments: (input.installments ?? []).map((remaining_balance, i) => ({
      id: i + 1, installment_number: i + 1, amount_paid: 0, remaining_balance, state: 'pending',
    })) as Array<Record<string, any>>,
  };
  const mocks = {
    orders: {
      findUnique: jest.fn(async () => ({ ...db.order })),
      update: jest.fn(async ({ data }: any) => Object.assign(db.order, data)),
    },
    payments: { findMany: jest.fn(async () => input.payments ?? []) },
    accounts_receivable: { findMany: jest.fn(async () => input.receivables ?? []) },
    ar_payments: { findMany: jest.fn(async () => (input.abonos ?? []).map((amount) => ({ amount }))) },
    order_installments: {
      findMany: jest.fn(async ({ where }: any) =>
        db.installments.filter((row) => where.state.in.includes(row.state)).map((row) => ({ ...row }))),
      update: jest.fn(async ({ where, data }: any) =>
        Object.assign(db.installments.find((row) => row.id === where.id)!, data)),
    },
  };
  return { db, mocks, sync: () => syncOrderBalanceFromPayments(mocks as unknown as Prisma.TransactionClient, 1) };
}
const paid = (amount: number, extra = {}) => ({ state: 'succeeded', amount, withheld_amount: 0, ...extra });
/** Wompi lo aprobó después de anular su cobro: recibido, sin aplicar a la venta. */
const late = (amount: number, response = {}) => paid(amount, {
  paid_at: new Date(),
  gateway_response: { reconciliation_required: true, reconciliation_reason: 'approved_after_local_cancellation', ...response },
});
const cuotas = (h: ReturnType<typeof ledger>) =>
  h.db.installments.map((row) => [row.amount_paid, row.remaining_balance, row.state]);

describe('syncOrderBalanceFromPayments (QUI-1360)', () => {
  it('abono de 40.000 en Cartera y pago de 30.000 en la mesa: la orden queda debiendo 30.000', async () => {
    const h = ledger({
      order: { total_paid: 40000, remaining_balance: 60000 }, payments: [paid(30000)], abonos: [40000],
      installments: [10000, 50000],
    });
    expect(await h.sync()).toBe(70000);
    expect(h.db.order).toMatchObject({ total_paid: 70000, remaining_balance: 30000 });
    expect(cuotas(h)).toEqual([[10000, 0, 'paid'], [20000, 30000, 'partial']]);
    expect(h.mocks.ar_payments.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        payment_id: null,
        accounts_receivable: { store_id: 4, source_type: { in: ['credit_sale', 'order'] }, source_id: 1 },
        // Los abonos devueltos al cancelar la venta no cuentan.
        OR: [{ refunds: { is: null } }, { refunds: { is: { state: { in: ['failed', 'cancelled'] } } } }],
      }),
    }));

    // Repetirlo no vuelve a abonar nada.
    const before = cuotas(h);
    await h.sync();
    expect(h.db.order).toMatchObject({ total_paid: 70000, remaining_balance: 30000 });
    expect(cuotas(h)).toEqual(before);
  });

  it('la deuda es la vigente (intereses y cuotas condonadas), no el total de la venta', async () => {
    const h = ledger({ order: { total_paid: 0, remaining_balance: 110000 }, payments: [paid(10000)] });
    await h.sync();
    expect(h.db.order).toMatchObject({ total_paid: 10000, remaining_balance: 100000 });
  });

  it('la cuota inicial no descuenta de las cuotas', async () => {
    const h = ledger({
      order: { total_paid: 0, remaining_balance: 100000 }, payments: [paid(20000)], installments: [40000, 40000],
    });
    await h.sync();
    expect(h.db.order.remaining_balance).toBe(80000);
    expect(cuotas(h)).toEqual([[0, 40000, 'pending'], [0, 40000, 'pending']]);
  });

  it('lo que sobró de un abono en línea y quedó por conciliar no baja la deuda', async () => {
    const h = ledger({
      order: { total_paid: 0, remaining_balance: 100000 },
      payments: [paid(30000, {
        paid_at: new Date(),
        gateway_response: { credit_payment_leg: true, reconciliation_required: true, applied_amount: 10000 },
      })],
    });
    await h.sync();
    expect(h.db.order).toMatchObject({ total_paid: 10000, remaining_balance: 90000 });
  });

  it('un pago en línea aprobado tarde no cuenta hasta que se aplica, y entonces una sola vez', async () => {
    // $100.000; Wompi aprueba $60.000 de un cobro anulado y luego se confirma una transferencia de $40.000.
    const h = ledger({
      order: { total_paid: 0, remaining_balance: 100000 }, payments: [late(60000), paid(40000)], installments: [50000, 50000],
    });
    await h.sync();
    expect(h.db.order).toMatchObject({ total_paid: 40000, remaining_balance: 60000 });
    expect(cuotas(h)).toEqual([[40000, 10000, 'partial'], [0, 50000, 'pending']]);

    h.mocks.payments.findMany.mockResolvedValue([late(60000, { applied_amount: 60000 }), paid(40000)]);
    await h.sync();
    await h.sync();
    expect(h.db.order).toMatchObject({ total_paid: 100000, remaining_balance: 0 });
    expect(cuotas(h)).toEqual([[50000, 0, 'paid'], [50000, 0, 'paid']]);
  });

  it('de contado, el pago aprobado tarde sigue contando como hasta ahora', async () => {
    const h = ledger({ order: { payment_form: '1', total_paid: 0, remaining_balance: 100000 }, payments: [late(60000)] });
    await h.sync();
    expect(h.db.order).toMatchObject({ total_paid: 60000, remaining_balance: 40000 });
  });

  it('una venta de contado sigue igual: total menos pagos, sin mirar la cartera', async () => {
    const h = ledger({
      order: { payment_form: '1', total_paid: 0, remaining_balance: 0 }, payments: [paid(48000, { withheld_amount: 2000 })],
    });
    await h.sync();
    expect(h.db.order).toMatchObject({ total_paid: 50000, remaining_balance: 50000 });
    expect(h.mocks.ar_payments.findMany).not.toHaveBeenCalled();
    expect(h.mocks.order_installments.findMany).not.toHaveBeenCalled();
  });
});

describe('creditBalanceDue (QUI-1360)', () => {
  it.each([
    ['cuenta el abono de Cartera', { total_paid: 40000, remaining_balance: 60000 }, [], 60000],
    ['un pago ya escrito no resta dos veces', { total_paid: 70000, remaining_balance: 30000 }, [paid(30000)], 30000],
    ['un pago que la orden aún no refleja sí resta', { total_paid: 0, remaining_balance: 100000 }, [paid(30000)], 70000],
    ['un pago por confirmar no resta', { total_paid: 0, remaining_balance: 100000 }, [{ ...paid(30000), state: 'pending' }], 100000],
    ['un pago aprobado tarde no resta', { total_paid: 0, remaining_balance: 100000 }, [late(60000)], 100000],
    ['un pago aprobado tarde y ya aplicado no resta dos veces', { total_paid: 60000, remaining_balance: 40000 }, [late(60000, { applied_amount: 60000 })], 40000],
    ['un pago tardío que reabrió la venta sí resta', { total_paid: 0, remaining_balance: 100000 }, [late(60000, { reconciliation_required: false })], 40000],
  ])('%s', (_case, order, payments, due) => {
    expect(creditBalanceDue(order, payments)).toBe(due);
  });
});

describe('assertWithinCreditBalance (QUI-1360)', () => {
  const order = { payment_form: '2', grand_total: 100000, total_paid: 0, remaining_balance: 100000, receivable: null };
  it('Pagos recibe una transferencia por todo el saldo aunque haya un pago tardío sin aplicar', () => {
    expect(() => assertWithinCreditBalance(order, [late(60000)], 100000)).not.toThrow();
    expect(() => assertWithinCreditBalance(order, [late(60000)], 100001)).toThrow();
  });
});

describe('saldo cero real y venta sin saldo guardado (QUI-1361)', () => {
  const zero = { id: 1, store_id: 4, payment_form: '2', grand_total: 119000, total_paid: 0, remaining_balance: 0 };
  const load = async (receivables: Array<{ paid_amount: number; balance: number }>, order: typeof zero = zero) => {
    const findMany = jest.fn(async () => receivables);
    const loaded = await withCreditReceivable(
      { accounts_receivable: { findMany } } as unknown as Prisma.TransactionClient, order,
    );
    return { loaded, findMany };
  };

  it.each([
    ['pagada, devuelta al cancelar y reactivada: no debe nada', [{ paid_amount: 119000, balance: 0 }], 0],
    ['sin cuenta en Cartera: todavía no hay saldo guardado, debe el total', [], 119000],
    ['con cuenta abierta en Cartera: debe lo que dice Cartera', [{ paid_amount: 40000, balance: 79000 }], 79000],
  ])('%s', async (_case, receivables, due) => {
    const { loaded, findMany } = await load(receivables);
    expect(creditOrderBalanceDue(loaded, [])).toBe(due);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { store_id: 4, source_type: { in: ['credit_sale', 'order'] }, source_id: 1 },
    }));
  });

  it('una transferencia pedida sobre un saldo cero real se rechaza', async () => {
    const { loaded } = await load([{ paid_amount: 119000, balance: 0 }]);
    expect(() => assertWithinCreditBalance(loaded, [], 119000)).toThrow(/ya está pagada/);
  });

  it('con saldo en la orden, o de contado, no consulta Cartera', async () => {
    expect((await load([], { ...zero, remaining_balance: 79000 })).findMany).not.toHaveBeenCalled();
    expect((await load([], { ...zero, payment_form: '1' })).findMany).not.toHaveBeenCalled();
  });

  it('un pago que no se aplicó no revive el total de la venta', async () => {
    const h = ledger({
      order: { total_paid: 0, remaining_balance: 0 },
      payments: [paid(100000, { gateway_response: { reconciliation_required: true, applied_amount: 0 } })],
      receivables: [{ paid_amount: 100000, balance: 0 }],
    });
    await h.sync();
    expect(h.db.order).toMatchObject({ total_paid: 0, remaining_balance: 0 });
  });

  it('con el saldo solo en Cartera, el pago lo baja una vez', async () => {
    const h = ledger({
      order: { total_paid: 0, remaining_balance: 0 }, payments: [paid(30000)], abonos: [40000],
      receivables: [{ paid_amount: 40000, balance: 60000 }],
    });
    await h.sync();
    expect(h.db.order).toMatchObject({ total_paid: 70000, remaining_balance: 30000 });
  });
});

describe('creditPaidAmount (QUI-1383)', () => {
  it('suma pagos, abonos de Cartera y la retención del recaudo de ruta', async () => {
    const route = { payment_type: 'dispatch_route' };
    const findMany = jest.fn(async ({ where }: any) =>
      where.payment_id === null
        ? [{ amount: 100 }]
        : [
            { payment_id: 7, amount: 215 },
            { payment_id: 8, amount: 50 },
          ],
    );
    const payments = [
      { id: 7, ...paid(200), gateway_response: route },
      { id: 8, ...paid(50), gateway_response: route },
      { id: 9, ...paid(30) },
      { id: 10, ...paid(500), state: 'cancelled', gateway_response: route },
    ];
    expect(
      await creditPaidAmount({ ar_payments: { findMany } } as never, { id: 1, store_id: 4, payments } as never),
    ).toBe(395);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ payment_id: { in: [7, 8] } }) }),
    );
  });
});

describe('Un cobro de contado devuelto sin quitar productos', () => {
  const returned = {
    id: 9, state: 'completed', amount: 30000, payment_id: 1, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [],
  };
  const sale = (extra: Record<string, unknown> = {}) => ({
    id: 1, state: 'delivered', payment_form: '1', grand_total: 100000, tip_amount: 0,
    total_paid: 100000, remaining_balance: 0, refunds: [returned],
    payments: [paid(30000, { id: 1 }), paid(70000, { id: 2 })], ...extra,
  }) as any;
  const add = async (order: any) => {
    const update = jest.fn();
    await addReturnedChargeToBalance({ orders: { update } } as any, order, 9);
    return update.mock.calls[0]?.[0].data;
  };

  it('el saldo guardado sube por lo devuelto', async () => {
    expect(await add(sale())).toMatchObject({ total_paid: 70000, remaining_balance: 30000 });
  });

  it('lo que la ruta condonó sigue condonado', async () => {
    // Total 130.000 con 30.000 sin entregar: solo se vuelve a deber lo devuelto.
    expect(await add(sale({ grand_total: 130000 }))).toMatchObject({ total_paid: 70000, remaining_balance: 30000 });
  });

  it.each([
    ['a crédito', { payment_form: '2' }],
    ['con la cuenta dividida', { active_financial_split_id: 4 }],
    ['cancelada', { state: 'cancelled' }],
    ['solo el envío', { refunds: [{ ...returned, shipping_refund: 30000 }] }],
    ['solo la propina', { tip_amount: 30000 }],
  ])('%s no cambia', async (_name, extra) => {
    expect(await add(sale(extra))).toBeUndefined();
  });

  it('recalcular desde los pagos da lo mismo', async () => {
    const h = ledger({ order: sale(), payments: sale().payments });
    expect(await h.sync()).toBe(70000);
    expect(h.db.order).toMatchObject({ total_paid: 70000, remaining_balance: 30000 });
  });
});

describe('moneyLeftInPaymentsCents', () => {
  it('los intereses devueltos ya no están en la tienda (QUI-1398)', () => {
    const refund = { payment_id: 1, state: 'completed', amount: 1000, interest_refund: 100 };
    const left = (state: string, amount: number) =>
      moneyLeftInPaymentsCents({ payments: [{ id: 1, state, amount }], refunds: [refund] });
    expect(left('succeeded', 1100)).toBe(0);
    expect(left('refunded', 1100)).toBe(0);
    expect(left('partially_refunded', 1150)).toBe(50_00);
  });
});
