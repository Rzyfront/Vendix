import {
  computeOrderPendingBalance,
  orderBalanceDue,
  pendingBalanceOrderWhere,
} from './pending-balance.util';

describe('QUI-1314 — saldo por cobrar de una orden', () => {
  const paid = (amount: number, state = 'succeeded') => ({ state, amount, withheld_amount: 0 });

  it('POS o mesa sin cobrar (remaining_balance en 0 por defecto): debe el total', () => {
    expect(
      computeOrderPendingBalance({ state: 'draft', grand_total: 45_000, remaining_balance: 0, payment_form: '1', payments: [] }),
    ).toBe(45_000);
  });

  it('pagada en parte: debe el saldo; pagada del todo: no debe', () => {
    expect(
      computeOrderPendingBalance({ state: 'finished', grand_total: 80_000, remaining_balance: 30_000, payment_form: '1', payments: [paid(50_000)] }),
    ).toBe(30_000);
    expect(
      computeOrderPendingBalance({ state: 'finished', grand_total: 80_000, remaining_balance: 0, payment_form: '1', payments: [paid(80_000)] }),
    ).toBe(0);
  });

  it('un pago pendiente o fallido no cuenta como cobrado', () => {
    expect(
      computeOrderPendingBalance({ state: 'pending_payment', grand_total: 60_000, remaining_balance: 60_000, payment_form: '1', payments: [paid(60_000, 'pending')] }),
    ).toBe(60_000);
  });

  it('venta a crédito con saldo: debe lo que dice remaining_balance', () => {
    expect(
      computeOrderPendingBalance({ state: 'finished', grand_total: 100_000, remaining_balance: 70_000, payment_form: '2', payments: [paid(30_000)] }),
    ).toBe(70_000);
  });

  it('anulada o de $0 (cupón del 100 %): no debe', () => {
    expect(
      computeOrderPendingBalance({ state: 'cancelled', grand_total: 20_000, remaining_balance: 20_000, payment_form: '1', payments: [] }),
    ).toBe(0);
    expect(
      computeOrderPendingBalance({ state: 'refunded', grand_total: 20_000, remaining_balance: 0, payment_form: '1', payments: [] }),
    ).toBe(0);
    expect(
      computeOrderPendingBalance({ state: 'draft', grand_total: 0, remaining_balance: 0, payment_form: '1', payments: [] }),
    ).toBe(0);
  });

  it('el filtro excluye anuladas y une saldo > 0 con «total sin ningún pago saldado» (no crédito)', () => {
    expect(pendingBalanceOrderWhere()).toEqual({
      OR: [
        {
          state: { notIn: ['cancelled', 'refunded'] },
          OR: [
            { remaining_balance: { gt: 0 } },
            {
              grand_total: { gt: 0 },
              OR: [{ payment_form: { not: '2' } }, { payment_form: null }],
              payments: {
                none: { state: { in: ['succeeded', 'captured', 'partially_refunded', 'refunded'] } },
              },
            },
          ],
        },
        // QUI-1398 — devuelta, pero se decidió que siga debiendo los intereses.
        {
          state: 'refunded',
          payment_form: '2',
          remaining_balance: { gt: 0 },
          refunds: {
            some: { interest_kept_owed: { gt: 0 }, state: { notIn: ['failed', 'cancelled'] } },
          },
        },
      ],
    });
  });

  it('QUI-1398 — venta a crédito devuelta: debe los intereses que se decidió que siga debiendo', () => {
    const returned = (refund: object, over: object = {}) => ({
      state: 'refunded', grand_total: 1_000_000, remaining_balance: '60000.00', payment_form: '2',
      payments: [], refunds: [{ state: 'completed', amount: 1_000_000, ...refund }], ...over,
    });
    const both = (order: ReturnType<typeof returned>) => [
      computeOrderPendingBalance(order), orderBalanceDue(order),
    ];
    expect(both(returned({ interest_kept_owed: '60000.00' }))).toEqual([60_000, 60_000]);
    // Ya los pagó en Cartera, se los quitaron, o la devolución no se completó.
    expect(both(returned({ interest_kept_owed: 60_000 }, { remaining_balance: 0 }))).toEqual([0, 0]);
    expect(both(returned({ interest_kept_owed: 0 }))).toEqual([0, 0]);
    expect(both(returned({ interest_kept_owed: 60_000, state: 'failed' }))).toEqual([0, 0]);
    // Cancelarla sí anula la deuda.
    expect(both(returned({ interest_kept_owed: 60_000 }, { state: 'cancelled' }))).toEqual([0, 0]);
  });
});

describe('QUI-1371 — saldo de la orden como lo muestra su detalle', () => {
  const base = { state: 'created', grand_total: 45_000, remaining_balance: 0, payment_form: '1', payments: [] };
  const paid = (amount: number) => ({ state: 'succeeded', amount, withheld_amount: 0 });

  it.each([
    ['nueva sin cobrar, columna en 0: el total', {}, 45_000],
    ['contraentrega a la que le quitaron productos: el total actual', { remaining_balance: 60_000 }, 45_000],
    ['contraentrega cancelada: nada', { state: 'cancelled', remaining_balance: 45_000 }, 0],
    ['con un abono: lo que falta', { remaining_balance: 25_000, payments: [paid(20_000)] }, 25_000],
    ['pagada: nada', { payments: [paid(45_000)] }, 0],
    ['crédito: la cuenta por cobrar', { payment_form: '2', remaining_balance: 30_000 }, 30_000],
  ])('%s', (_name, over, due) => {
    expect(orderBalanceDue({ ...base, ...over })).toBe(due);
  });
});
