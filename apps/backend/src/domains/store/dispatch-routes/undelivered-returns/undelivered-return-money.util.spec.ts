import { planReturnMoney, refundedOfReturns } from './undelivered-return-money.util';

const row = (over: object = {}) => ({
  id: 1,
  total: 40 as number | null,
  has_note: false,
  debt_applied: null as number | null,
  ...over,
});
const order = (over: object = {}) => ({
  is_credit: false,
  grand_total: 100,
  remaining_balance: 0,
  paid: 100,
  refunded: 0,
  ...over,
});

describe('planReturnMoney (QUI-1383)', () => {
  it('pagada: se devuelve todo lo que no se entregó', () => {
    expect(planReturnMoney({ order: order(), rows: [row()] }).get(1)).toEqual({
      debt_reduction: 0,
      refund_due: 40,
    });
  });

  it('cobrada solo lo entregado: no hay nada por devolver', () => {
    expect(planReturnMoney({ order: order({ paid: 60 }), rows: [row()] }).get(1)?.refund_due).toBe(0);
  });

  it('lo ya reembolsado se resta', () => {
    expect(planReturnMoney({ order: order({ refunded: 15 }), rows: [row()] }).get(1)?.refund_due).toBe(25);
    expect(planReturnMoney({ order: order({ refunded: 40 }), rows: [row()] }).get(1)?.refund_due).toBe(0);
  });

  it('a crédito: baja la deuda y solo sobra lo pagado de más', () => {
    const credit = (paid: number) =>
      planReturnMoney({
        order: order({ is_credit: true, paid, remaining_balance: 100 - paid }),
        rows: [row()],
      }).get(1);
    expect(credit(0)).toEqual({ debt_reduction: 40, refund_due: 0 });
    expect(credit(80)).toEqual({ debt_reduction: 20, refund_due: 20 });
    expect(credit(100)).toEqual({ debt_reduction: 0, refund_due: 40 });
  });

  it('a crédito con la nota ya aplicada no vuelve a contar la deuda', () => {
    const money = planReturnMoney({
      order: order({ is_credit: true, paid: 80, remaining_balance: 0 }),
      rows: [row({ has_note: true, debt_applied: 20 })],
    });
    expect(money.get(1)).toEqual({ debt_reduction: 20, refund_due: 20 });
  });

  it('dos notas de la misma orden no devuelven el mismo peso dos veces', () => {
    const money = planReturnMoney({
      order: order({ refunded: 30 }),
      rows: [row({ has_note: true }), row({ id: 2, total: 20, has_note: true })],
    });
    expect(money.get(1)!.refund_due + money.get(2)!.refund_due).toBe(30);
  });

  it('sin valor calculado no inventa cifras', () => {
    expect(planReturnMoney({ order: order(), rows: [row({ total: null })] }).size).toBe(0);
  });
});

describe('refundedOfReturns (QUI-1383)', () => {
  const settled_at = new Date('2026-12-05T15:00:00Z');
  const later = new Date('2026-12-06T15:00:00Z');
  const returned = { settled_at, items: [{ order_item_id: 11, quantity: 2 }] };
  const refund = (quantity: number, refund_amount: number, order_item_id = 11, created_at = later) => ({
    created_at,
    amount: refund_amount,
    refund_items: [{ order_item_id, quantity, refund_amount }],
  });

  it('cuenta hasta las unidades que volvieron', () => {
    expect(refundedOfReturns([refund(2, 200)], [returned])).toBe(200);
    expect(refundedOfReturns([refund(4, 400)], [returned])).toBe(200);
    expect(refundedOfReturns([refund(1, 100), refund(3, 300)], [returned])).toBe(200);
  });

  it('no cuenta otro producto ni un reembolso anterior a la entrega', () => {
    expect(refundedOfReturns([refund(2, 200, 12)], [returned])).toBe(0);
    expect(
      refundedOfReturns([refund(2, 200, 11, new Date('2026-12-01T00:00:00Z'))], [returned]),
    ).toBe(0);
  });

  it('un reembolso sin detalle cuenta completo', () => {
    expect(
      refundedOfReturns([{ created_at: later, amount: 50, refund_items: [] }], [returned]),
    ).toBe(50);
  });
});
