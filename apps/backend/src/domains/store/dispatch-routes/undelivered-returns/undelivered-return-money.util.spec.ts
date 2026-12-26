import {
  planReturnMoney,
  refundableAfterNotes,
  refundsByReturn,
  type RefundOfOrder,
  type RefundableReturn,
} from './undelivered-return-money.util';
import { chosenMoneyBack } from '../utils/route-returned-units.util';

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
    expect(planReturnMoney({ order: order(), rows: [row({ refunded: 15 })] }).get(1)?.refund_due).toBe(25);
    expect(planReturnMoney({ order: order(), rows: [row({ refunded: 40 })] }).get(1)?.refund_due).toBe(0);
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

  it('a crédito: lo ya reembolsado no baja también la deuda', () => {
    const credit = (refunded: number) =>
      planReturnMoney({
        order: order({ is_credit: true, paid: 60, remaining_balance: 40 }),
        rows: [row({ refunded })],
      }).get(1);
    expect(credit(40)).toEqual({ debt_reduction: 0, refund_due: 0 });
    expect(credit(20)).toEqual({ debt_reduction: 20, refund_due: 0 });
  });

  it('dos notas de la misma orden no devuelven el mismo peso dos veces', () => {
    const money = planReturnMoney({
      order: order(),
      rows: [row({ has_note: true, refunded: 30 }), row({ id: 2, total: 20, has_note: true })],
    });
    expect(money.get(1)!.refund_due + money.get(2)!.refund_due).toBe(30);
  });

  it('sin valor calculado no inventa cifras', () => {
    expect(planReturnMoney({ order: order(), rows: [row({ total: null })] }).size).toBe(0);
  });
});

const settled_at = new Date('2026-12-05T15:00:00Z');
const later = new Date('2026-12-06T15:00:00Z');
const returned = (over: Partial<RefundableReturn> = {}): RefundableReturn => ({
  id: 50,
  settled_at,
  note_id: null,
  total: 200,
  debt_applied: null,
  items: [{ order_item_id: 11, quantity: 2 }],
  ...over,
});
const refund = (
  quantity: number,
  refund_amount: number,
  over: Partial<RefundOfOrder> = {},
  order_item_id = 11,
): RefundOfOrder => ({
  id: 1,
  created_at: later,
  amount: refund_amount,
  refund_items: [{ order_item_id, quantity, refund_amount }],
  ...over,
});
const of = (refunds: RefundOfOrder[], returns = [returned()], id = 50) =>
  refundsByReturn(refunds, returns).get(id);

describe('refundsByReturn (QUI-1383)', () => {
  it('cuenta hasta las unidades que volvieron', () => {
    expect(of([refund(2, 200)])).toEqual({ amount: 200, is_whole: true });
    expect(of([refund(4, 400)])?.amount).toBe(200);
    expect(of([refund(1, 100)])).toEqual({ amount: 100, is_whole: false });
    expect(of([refund(1, 100), refund(3, 300)])?.amount).toBe(200);
  });

  it('no cuenta otro producto ni un reembolso anterior a la entrega', () => {
    expect(of([refund(2, 200, {}, 12)])?.amount).toBe(0);
    expect(of([refund(2, 200, { created_at: new Date('2026-12-01T00:00:00Z') })])?.amount).toBe(0);
  });

  it('un reembolso sin detalle cuenta completo; uno solo de propina, nada', () => {
    expect(of([refund(0, 50, { refund_items: [] })])?.amount).toBe(50);
    expect(
      of([refund(0, 50, { refund_items: [], subtotal_refund: 0, tax_refund: 0 })])?.amount,
    ).toBe(0);
  });

  it('QUI-1397: dinero sin producto por el que se eligió no es de lo que volvió', () => {
    const chosen = (order_effect: string | null, over: Partial<RefundOfOrder> = {}) =>
      refund(0, 50, { refund_items: [], order_effect, ...over });
    expect(of([chosen(null)])?.amount).toBe(50);
    expect(of([chosen('owed')])?.amount).toBe(0);
    expect(of([chosen('discount')])?.amount).toBe(0);
    // La nota de la entrega documenta ese descuento: no baja la deuda otra vez.
    const own = { invoices: [{ id: 7 }] };
    expect(of([chosen('discount', own)], [returned({ note_id: 7 })])?.amount).toBe(50);
    expect(of([chosen('owed', own)], [returned({ note_id: 7 })])?.amount).toBe(0);
    expect(chosenMoneyBack([chosen(null), chosen('owed'), chosen('discount'), refund(1, 100)])).toBe(100);
  });

  it('un mismo reembolso no cuenta en dos devoluciones', () => {
    const both = [returned({ debt_applied: 0, note_id: 7 }), returned({ id: 51 })];
    expect(of([refund(2, 200)], both, 50)?.amount).toBe(200);
    expect(of([refund(2, 200)], both, 51)?.amount).toBe(0);
  });

  it('con nota crédito propia, su dinero no es de esta devolución', () => {
    expect(of([refund(1, 100, { invoices: [{ id: 99 }] })])).toEqual({ amount: 0, is_whole: false });
    expect(of([refund(2, 200, { invoices: [{ id: 99 }] })])?.is_whole).toBe(true);
    expect(of([refund(2, 200, { invoices: [{ id: 7 }] })], [returned({ note_id: 7 })])?.amount).toBe(200);
  });

  it('QUI-1376: vale cuántas dijo la persona que habían vuelto con la ruta', () => {
    const said = (route_returned_quantity: number | null) =>
      of([
        refund(2, 200, {
          refund_items: [
            { order_item_id: 11, quantity: 2, route_returned_quantity, refund_amount: 200 },
          ],
        }),
      ]);
    expect(said(0)).toEqual({ amount: 0, is_whole: false });
    expect(said(1)).toEqual({ amount: 100, is_whole: false });
    expect(said(null)).toEqual({ amount: 200, is_whole: true });
  });

  it('respeta lo que la persona dijo al hacer la nota', () => {
    const said = (is_included: boolean) =>
      of(
        [refund(2, 200, { credit_note_answers: [{ credit_note_id: 7, is_included }] })],
        [returned({ note_id: 7 })],
      )?.amount;
    expect(said(true)).toBe(200);
    expect(said(false)).toBe(0);
  });
});

describe('refundableAfterNotes (QUI-1383)', () => {
  const noted = [returned({ note_id: 7, debt_applied: 160 })];
  const line = (quantity: number) => [{ order_item_id: 11, quantity, amount: quantity * 100 }];

  it('solo sale lo que la nota no bajó de la deuda', () => {
    expect(refundableAfterNotes([], noted, line(2))).toEqual([40]);
    expect(refundableAfterNotes([], noted, line(1))).toEqual([40]);
    // La tercera sí se había entregado: vale completa.
    expect(refundableAfterNotes([], noted, line(3))).toEqual([140]);
  });

  it('QUI-1376: lo que tenía el cliente vale completo', () => {
    const said = (route_returned_quantity: number) =>
      refundableAfterNotes([], noted, [{ ...line(2)[0], route_returned_quantity }]);
    expect(said(0)).toEqual([200]);
    expect(said(1)).toEqual([140]);
    expect(said(2)).toEqual([40]);
  });

  it('lo ya reembolsado no se ofrece otra vez y lo demás conserva su precio', () => {
    expect(refundableAfterNotes([refund(2, 40)], noted, line(1))).toEqual([100]);
    expect(refundableAfterNotes([refund(1, 40)], noted, line(1))).toEqual([0]);
    expect(
      refundableAfterNotes([], noted, [{ order_item_id: 12, quantity: 1, amount: 80 }]),
    ).toEqual([80]);
  });

  it('tras un reembolso que mezcla, a la otra devolución le toca su precio', () => {
    const rows = [...noted, returned({ id: 51, items: [{ order_item_id: 11, quantity: 1 }], total: 100 })];
    expect(of([refund(3, 140)], rows, 50)?.amount).toBe(40);
    expect(of([refund(3, 140)], rows, 51)?.amount).toBe(100);
  });
});
