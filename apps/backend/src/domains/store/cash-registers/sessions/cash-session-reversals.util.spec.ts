import type {
  ReversalRow,
  SaleContext,
} from '../../analytics/services/sale-reversals/sale-reversals.types';
import {
  buildCloseReversals,
  CLOSE_REVERSALS_ROWS,
  groupReversals,
  type MoneyOutMovement,
  moneyOut,
  neverEntered,
} from './cash-session-reversals.util';

const t = (hhmm: string) => new Date(`2026-12-10T${hhmm}:00Z`);

const row = (partial: Partial<ReversalRow> = {}): ReversalRow => ({
  key: 'item:1', kind: 'cancellation', scope: 'item', whole_order: false, order_id: 1,
  order_item_id: 1, product_id: 1, product_name: 'Café', quantity: 1, amount: 10800, base: 10000,
  tax: 800, at: t('12:00'), reason: 'Demora', reason_category: 'delay',
  person: { id: 7, name: 'Ana' }, tags: [], stage: 'before_send', delivered_at: null,
  delivered_by: null, food: null, station: null, unexplained: false, explanation: null, cost: null,
  refund_id: null, refund_method: null, refund_paid_by: [], refund_other: 0, refund_cash: 0, refund_unrecorded: 0, minutes_since_payment: null, items: [], ...partial,
});

const sale = (partial: Partial<SaleContext> = {}): SaleContext => ({
  order_id: 1, order_number: 'ORD-1', created_at: t('10:00'), state: 'finished', grand_total: 0,
  customer_name: 'Marta', seller: null, collector: null, paid_at: null, payment_methods: [],
  payments: [], given_back: [], paid_in_cash: false, table_name: 'Mesa 4', session_closings: [], ...partial,
} as SaleContext);
const sales = (partial: Partial<SaleContext> = {}) => new Map([[1, sale(partial)]]);
const paid = (amount: number, at = t('11:00')) => ({ id: 1, at, amount, method: 'Efectivo', is_cash: true });

describe('QUI-1378 · dinero que nunca entró', () => {
  it('una orden cancelada antes de cobrar nunca entró', () => {
    expect(neverEntered([row({ whole_order: true })], sales())).toBe(10800);
  });

  it('una orden cobrada y luego cancelada sí había entrado', () => {
    const context = sales({ payments: [paid(10800)], grand_total: 10800 });
    expect(neverEntered([row({ whole_order: true })], context)).toBe(0);
  });

  it('con un abono, solo lo que faltaba por cobrar', () => {
    expect(neverEntered([row({ whole_order: true })], sales({ payments: [paid(4000)] }))).toBe(6800);
  });

  it('un abono anulado y vuelto a cobrar es el mismo dinero, no el doble', () => {
    const whole = [row({ whole_order: true, amount: 105000 })];
    const voided = (amount: number, at: Date, voided_at: Date) => ({ ...paid(amount, at), voided_at });
    const never = (...payments: SaleContext['payments']) =>
      neverEntered(whole, sales({ payments, grand_total: 105000 }));

    expect(never(voided(40000, t('11:00'), t('11:10')))).toBe(65000);
    expect(never(voided(40000, t('11:00'), t('11:10')), paid(40000, t('11:20')))).toBe(65000);
    // Voided and collected again in the same instant.
    expect(never(voided(40000, t('11:00'), t('11:10')), paid(40000, t('11:10')))).toBe(65000);
    expect(
      never(voided(40000, t('11:00'), t('11:10')), voided(40000, t('11:20'), t('11:30')), paid(40000, t('11:40'))),
    ).toBe(65000);
    // Collected again in full, or both parts held at the same time.
    expect(never(voided(40000, t('11:00'), t('11:10')), paid(105000, t('11:20')))).toBe(0);
    expect(never(voided(40000, t('11:00'), t('11:30')), voided(65000, t('11:10'), t('11:30')))).toBe(0);
  });

  it('quitar un producto antes de cobrar el resto no es dinero que entró', () => {
    const context = sales({ payments: [paid(20000, t('13:00'))], grand_total: 20000 });
    expect(neverEntered([row()], context)).toBe(10800);
  });

  it('un producto cancelado después de cobrar todo sí había entrado', () => {
    const context = sales({ payments: [paid(30800)], grand_total: 20000 });
    expect(neverEntered([row()], context)).toBe(0);
  });

  it('cancelada, reactivada y cancelada otra vez sin volver a cobrar: la segunda nunca entró', () => {
    const again = row({ whole_order: true });
    const collector = { id: 7, name: 'Ana' };
    const first = { at: t('11:10'), amount: 10800 };
    const context = sales({ payments: [paid(10800)], given_back: [first], collector });
    expect(neverEntered([again], context)).toBe(10800);
    expect(groupReversals([again], context)[0].collector_name).toBeNull();
    // Its own refund, written with the cancellation, does not count.
    const once = sales({ payments: [paid(10800)], given_back: [{ at: t('12:00'), amount: 10800 }], collector });
    expect(neverEntered([again], once)).toBe(0);
    expect(groupReversals([again], once)[0].collector_name).toBe('Ana');
    // Collected again before the second one.
    const twice = sales({ payments: [paid(10800), paid(10800, t('11:30'))], given_back: [first], collector });
    expect(neverEntered([again], twice)).toBe(0);
  });
});

describe('QUI-1378 · listado', () => {
  it('una cancelación parcial suma solo sus productos, no el total de la orden', () => {
    const [group, ...rest] = groupReversals(
      [row(), row({ key: 'item:2', product_name: 'Torta', quantity: 2, amount: 5000.1, tax: 0.1 })],
      sales({ grand_total: 90000 }),
    );
    expect(rest).toHaveLength(0);
    expect(group).toMatchObject({
      order_number: 'ORD-1', customer_name: 'Marta', table_name: 'Mesa 4',
      amount: 15800.1, tax: 800.1, reasons: ['Demora'], people: ['Ana'], collector_name: null,
    });
    expect(group.items.map((i) => [i.name, i.quantity, i.amount])).toEqual([
      ['Café', 1, 10800], ['Torta', 2, 5000.1],
    ]);
  });

  it('dos devoluciones de la misma orden son dos líneas, con su medio y lo que pasó con cada producto', () => {
    const item = {
      order_item_id: 5, product_id: 1, product_name: 'Jugo', quantity: 2, amount: 9000, tax: 500,
      stage: 'delivered' as const, delivered_at: t('12:30'), station: 'Barra', inventory_action: 'write_off',
    };
    const refund = (id: number) =>
      row({ key: `refund:${id}`, kind: 'refund', refund_id: id, refund_method: 'Efectivo', items: [item] });
    const groups = groupReversals([refund(1), refund(2)], sales());
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ refund_methods: ['Efectivo'] });
    expect(groups[0].items[0]).toMatchObject({
      quantity: 2, state_label: 'Se entregó', station: 'Barra', outcome_label: 'Se dio de baja',
    });
  });

  it('«Medio de pago original» dice cuál fue cuando se sabe', () => {
    const refund = (refund_paid_by: string[]) =>
      row({ key: 'refund:1', kind: 'refund', refund_method: 'Medio de pago original', refund_paid_by });
    expect(groupReversals([refund(['Nequi'])], sales())[0].refund_methods).toEqual(['Nequi']);
    expect(groupReversals([refund(['Efectivo', 'Tarjeta'])], sales())[0].refund_methods).toEqual(['Efectivo', 'Tarjeta']);
    expect(groupReversals([refund([])], sales())[0].refund_methods).toEqual(['Medio de pago original']);
  });

  it('lo pendiente muestra también el destino que quedó guardado', () => {
    const [{ items }] = groupReversals([row({ stage: 'delivered', food: 'lost', unexplained: true })], sales());
    expect(items[0]).toMatchObject({ outcome_label: 'Se perdió', unexplained: true });
  });

  it('sin registro de la entrega no se inventa un estado', () => {
    const [{ items }] = groupReversals([row({ stage: null })], sales());
    expect(items[0]).toMatchObject({ state_label: null, delivery_state: null, outcome_label: null });
  });
});

describe('QUI-1378 · dinero que salió por las órdenes del listado', () => {
  const move = (partial: Partial<MoneyOutMovement>): MoneyOutMovement => ({
    order_id: 1, reference: null, amount: 50000, is_cash: true, ...partial,
  });
  const refund = (partial: Partial<ReversalRow> = {}) =>
    row({ key: 'refund:9', kind: 'refund', refund_id: 9, amount: 10000, ...partial });
  const cancelled = row({ whole_order: true, amount: 50000 });

  it('un cobro anulado y vuelto a cobrar no es de ninguna orden del listado', () => {
    const voided = move({ order_id: 2, reference: 'payment_cancelled' });
    const orphan = move({ order_id: 2, reference: 'payment_cancelled:sale:4' });
    const paid_back = move({ reference: 'refund:9', amount: 10000 });
    expect(moneyOut([voided, orphan, paid_back], [], [refund()])).toEqual({ cash_out: 10000, other_out: 0 });
    // Not even when a product of that sale is in the list.
    expect(moneyOut([voided], [row({ order_id: 2 })], [])).toEqual({ cash_out: 0, other_out: 0 });
  });

  it('anular el cobro y luego cancelar la orden sí es su dinero', () => {
    expect(moneyOut([move({ reference: 'payment_cancelled' })], [cancelled], []).cash_out).toBe(50000);
  });

  it('cancelar una venta cobrada en efectivo cuenta una sola salida', () => {
    const paid = refund({ amount: 50000 });
    expect(moneyOut([move({ reference: 'order_cancelled' })], [cancelled], [paid])).toEqual({
      cash_out: 50000, other_out: 0,
    });
  });

  it('una devolución por transferencia se ve aunque la tienda no registre ese movimiento', () => {
    const transfer = refund({ amount: 100000, refund_other: 100000 });
    expect(moneyOut([], [], [transfer])).toEqual({ cash_out: 0, other_out: 100000 });
    const recorded = move({ reference: 'refund:9', amount: 100000, is_cash: false });
    expect(moneyOut([recorded], [], [transfer])).toEqual({ cash_out: 0, other_out: 100000 });
  });

  it('una venta pagada con dos medios se reparte', () => {
    const mixed = refund({ amount: 100000.1, refund_other: 70000 });
    const cash = move({ reference: 'refund:9', amount: 30000.1 });
    expect(moneyOut([cash], [], [mixed])).toEqual({ cash_out: 30000.1, other_out: 70000 });
  });

  it('efectivo devuelto que salió de otra caja no se llama «otros medios»', () => {
    expect(moneyOut([], [], [refund()])).toEqual({ cash_out: 0, other_out: 0 });
  });

  it('una cancelación antigua, guardada sin su orden, sigue contando', () => {
    const legacy = move({ order_id: null, reference: 'Cancelación orden ORD-1' });
    expect(moneyOut([legacy], [cancelled], []).cash_out).toBe(50000);
  });
});

describe('QUI-1378 · bloque del cierre', () => {
  it('sin nada cancelado ni devuelto dice 0', () => {
    const block = buildCloseReversals({ rows: [], sales: new Map() }, [], true)!;
    expect(block).toMatchObject({
      cancellations: { count: 0, total: 0, tax: 0 }, refunds: { count: 0, total: 0, tax: 0 },
      in_both: 0, unassigned: 0, rows: [], more: 0,
    });
    expect(Object.values(block.money).every((value) => value === 0)).toBe(true);
    expect(block).not.toHaveProperty('uncertain');
  });

  it('un 0 que no se puede asegurar se dice, y la sección sale siempre', () => {
    const both = ['cancellation' as const, 'refund' as const];
    expect(buildCloseReversals({ rows: [], sales: new Map(), uncertain: both }, [], true).uncertain).toEqual(both);
    // Only one in doubt: the other 0 is still said.
    const uncertain = ['refund' as const];
    expect(buildCloseReversals({ rows: [], sales: new Map(), uncertain }, [], true)).toMatchObject({
      cancellations: { count: 0 }, uncertain,
    });
    expect(buildCloseReversals({ rows: [row()], sales: sales(), uncertain }, [], true)).toMatchObject({
      cancellations: { count: 1 }, uncertain,
    });
  });

  it('una cancelación sin caja identificada avisa, aunque no haya nada más', () => {
    expect(buildCloseReversals({ rows: [], sales: new Map(), unassigned: 2 }, [], true)).toMatchObject({
      unassigned: 2, cancellations: { count: 0, total: 0 }, rows: [],
    });
  });

  it('lo que falta devolver sale aunque su orden ya no esté cancelada', () => {
    expect(buildCloseReversals({ rows: [], sales: new Map(), to_return: 100000 }, [], true)).toMatchObject({
      refunds: { count: 0, total: 0 }, money: { other_out: 0, to_return: 100000 },
    });
  });

  it('un abono en efectivo devuelto sin movimiento de caja se dice aparte', () => {
    const refund = row({ key: 'refund:1', kind: 'refund', refund_id: 1, amount: 40000, refund_cash: 40000, refund_unrecorded: 40000 });
    expect(buildCloseReversals({ rows: [refund], sales: sales() }, [], true)!.money).toEqual({
      cash_out: 0, other_out: 0, never_entered: 0, unrecorded_cash: 40000, to_return: 0, cash_due: 0,
    });
  });

  it('cuenta órdenes, separa grupos y dice qué salió', () => {
    const block = buildCloseReversals(
      {
        rows: [row(), row({ key: 'item:2' }), row({ key: 'refund:1', kind: 'refund', amount: 3500, tax: 100, refund_id: 1 })],
        sales: sales(),
      },
      [{ order_id: 1, reference: 'refund:1', amount: 3500, is_cash: true }],
      true,
    )!;
    expect(block.cancellations).toEqual({ count: 1, total: 21600, tax: 1600 });
    expect(block.refunds).toEqual({ count: 1, total: 3500, tax: 100 });
    expect(block.money).toEqual({ cash_out: 3500, other_out: 0, never_entered: 21600, unrecorded_cash: 0, to_return: 0, cash_due: 0 });
  });

  it('corta con «y N más» sin perder el total, y lo que falta explicar va primero', () => {
    const rows = Array.from({ length: 300 }, (_, i) =>
      row({ key: `item:${i}`, order_id: i + 1, amount: 1000, tax: 0 }),
    );
    rows[299] = { ...rows[299], stage: 'delivered', reason: 'x', unexplained: true };
    const block = buildCloseReversals({ rows, sales: new Map() }, [], true)!;
    expect(block.rows).toHaveLength(CLOSE_REVERSALS_ROWS);
    expect(block.more).toBe(300 - CLOSE_REVERSALS_ROWS);
    expect(block.cancellations).toMatchObject({ count: 300, total: 300000 });
    expect(block.rows[0]).toMatchObject({ order_id: 300, unexplained: 1 });
    expect(block.unexplained).toEqual({ count: 1, total: 1000 });
  });

  it('avisa cuántas órdenes cobradas y canceladas salen en los dos grupos', () => {
    const block = (whole_order: boolean) =>
      buildCloseReversals(
        { rows: [row({ whole_order }), row({ key: 'refund:1', kind: 'refund' })], sales: sales() }, [], true,
      )!;
    expect(block(true).in_both).toBe(1);
    // One product cancelled and another one refunded: nothing is repeated.
    expect(block(false).in_both).toBe(0);
    // Refunded in full and then cancelled: the cancellation is worth $0.
    const refunded_first = buildCloseReversals(
      { rows: [row({ whole_order: true, amount: 0 }), row({ key: 'refund:1', kind: 'refund' })], sales: sales() }, [], true,
    )!;
    expect(refunded_first.in_both).toBe(0);
  });

  it('un motivo larguísimo se recorta', () => {
    const block = buildCloseReversals({ rows: [row({ reason: 'muy '.repeat(80) })], sales: sales() }, [], true)!;
    expect(block.rows[0].reason!.length).toBeLessThanOrEqual(60);
    expect(block.rows[0].reason).toMatch(/…$/);
  });
});
