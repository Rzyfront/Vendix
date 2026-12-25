import {
  cardDueAfterReturns,
  declaredCashFromReceived,
  nextOrderBalance,
  quickCloseToken,
  QuickCloseRow,
  refundOfReturned,
  returnedUnitsByLine,
  summarizeQuickClose,
  undeliveredLineCents,
} from './quick-close.util';

const row = (over: Partial<QuickCloseRow> = {}): QuickCloseRow => ({
  stop_id: 1,
  stop_sequence: 1,
  source: 'quick',
  action: 'deliver',
  dispatch_note_id: 1,
  dispatch_number: 'RM-1',
  order_number: 'OV-1',
  customer_name: 'Cliente',
  grand_total: 10_000,
  delivered_amount: 10_000,
  undelivered_amount: 0,
  already_paid: 0,
  collected_amount: 10_000,
  max_collected: 10_000,
  withholding_amount: 0,
  payment_method: 'cash',
  is_prepaid: false,
  is_installments: false,
  needs_withholding: false,
  card_due_amount: 0,
  refund_due: 0,
  credit_undiscounted: 0,
  card_undiscounted: 0,
  items: [
    {
      id: 1,
      name: 'Arroz',
      sku: null,
      dispatched_quantity: 5,
      undelivered_quantity: 0,
      delivered_quantity: 5,
      total: 10_000,
      undelivered_amount: 0,
    },
  ],
  error: null,
  ...over,
});

describe('Cierre rápido: reglas de cálculo (QUI-1376)', () => {
  it('valora lo que volvió en centavos, sin importar el orden de la cuenta', () => {
    const line = { dispatched_quantity: 3, total_price: 100 };
    expect(undeliveredLineCents(line, 1)).toBe(3_333);
    expect(undeliveredLineCents(line, 2)).toBe(6_667);
    expect(undeliveredLineCents(line, 3)).toBe(10_000);
    expect(undeliveredLineCents(line, 0)).toBe(0);
  });

  it('deriva el total de una línea antigua sin total guardado', () => {
    expect(
      undeliveredLineCents(
        { dispatched_quantity: 2, unit_price: 1_000, discount_amount: 200, tax_amount: 342 },
        1,
      ),
    ).toBe(107_100);
  });

  it('el saldo de la orden baja parada a parada y nunca queda negativo', () => {
    const settle = { written_off: 2_500, collected: 5_000, withholding: 500 };
    // Lo retenido también salda la orden, sea de contado o a crédito.
    expect(nextOrderBalance(20_000, settle)).toBe(12_000);
    expect(nextOrderBalance(20_000, { ...settle, withholding: 0 })).toBe(12_500);
    expect(nextOrderBalance(1_000, settle)).toBe(0);
  });

  it('lo que volvió paga primero lo que se debe; solo el resto se devuelve', () => {
    const back = (returned: number, written_off = 0) => ({ returned, written_off });
    // Ya pagada; con abono; sin pagar.
    expect(refundOfReturned([back(50)], 0)).toEqual([50]);
    expect(refundOfReturned([back(50)], 30)).toEqual([20]);
    expect(refundOfReturned([back(50)], 100)).toEqual([0]);
    // Parcial registrada antes: lo ya descontado del saldo no se devuelve.
    expect(refundOfReturned([back(50, 20)], 0)).toEqual([30]);
    // Dos remisiones de la orden: nunca suma más de lo pagado de más.
    expect(refundOfReturned([back(100), back(33.33)], 0.03)).toEqual([100, 33.3]);
    expect(refundOfReturned([], 0)).toEqual([]);
  });

  it('con datáfono se cobra solo lo entregado y dice cuánto sobra en el pago pendiente', () => {
    const line = (due: number, returned = 0, refund = 0) => ({ due, returned, refund });
    // Vuelven 2 de 5; no vuelve nada.
    expect(cardDueAfterReturns([line(100, 40)], 100)).toEqual([
      { due: 60, undiscounted: 40, covered: 0 },
    ]);
    expect(cardDueAfterReturns([line(100)], 100)).toEqual([
      { due: 100, undiscounted: 0, covered: 0 },
    ]);
    // Abono de 30: lo que volvió primero baja lo que falta; 10 se devuelven.
    expect(cardDueAfterReturns([line(70, 80, 10)], 70)).toEqual([
      { due: 0, undiscounted: 70, covered: 0 },
    ]);
    // Dos remisiones con abono de 30: rechazada la primera, la otra debe 10.
    expect(cardDueAfterReturns([line(0, 60), line(40)], 70)).toEqual([
      { due: 0, undiscounted: 60, covered: 0 },
      { due: 10, undiscounted: 0, covered: 30 },
    ]);
  });

  it('solo cuenta como recaudo lo entregado y no pagado antes, por medio de pago', () => {
    const summary = summarizeQuickClose([
      row(),
      row({ payment_method: 'transfer', collected_amount: 7_000.5 }),
      row({ is_prepaid: true, payment_method: 'prepaid', already_paid: 10_000, collected_amount: 0 }),
      row({ action: 'release', collected_amount: 10_000 }),
      row({ action: 'reject', collected_amount: 10_000 }),
    ]);
    expect(summary).toMatchObject({
      stops_count: 5,
      delivered_count: 3,
      removed_count: 2,
      items_delivered: 15,
      // Solo la rechazada: la que queda para otra ruta no vuelve a bodega.
      items_returned: 5,
      delivered_amount: 30_000,
      already_paid: 10_000,
      expected_total: 17_000.5,
      expected_cash: 10_000,
      by_method: [
        { method: 'cash', amount: 10_000, stops: 1 },
        { method: 'transfer', amount: 7_000.5, stops: 1 },
      ],
    });
  });

  it('una parada cobrada en partes suma cada parte a su medio', () => {
    const summary = summarizeQuickClose([
      row(),
      row({
        source: 'registered',
        payment_method: 'mixed',
        payment_breakdown: { cash: 4_000, transfer: 6_000 },
      }),
    ]);
    expect(summary).toMatchObject({
      expected_total: 20_000,
      expected_cash: 14_000,
      by_method: [
        { method: 'cash', amount: 14_000, stops: 2 },
        { method: 'transfer', amount: 6_000, stops: 1 },
      ],
    });
  });

  it('la diferencia es de efectivo, y no puede superar el efectivo esperado', () => {
    const summary = { expected_total: 100_000, expected_cash: 30_000 };
    expect(declaredCashFromReceived(100_000, summary)).toEqual({ declared_cash: 30_000, difference: 0 });
    expect(declaredCashFromReceived(95_000, summary)).toEqual({ declared_cash: 25_000, difference: -5_000 });
    expect(declaredCashFromReceived(101_000, summary)).toEqual({ declared_cash: 31_000, difference: 1_000 });
    expect(declaredCashFromReceived(60_000, summary)).toBeNull();
  });

  it('cualquier cambio en la tabla o en la ruta cambia la huella', () => {
    const route = { id: 1, status: 'dispatched' };
    const token = quickCloseToken(route, [row()]);
    expect(quickCloseToken(route, [row()])).toBe(token);
    expect(quickCloseToken(route, [row({ collected_amount: 9_999 })])).not.toBe(token);
    expect(quickCloseToken({ ...route, status: 'in_transit' }, [row()])).not.toBe(token);
  });

  it('reparte lo ya devuelto entre las líneas del mismo producto, variante y precio', () => {
    const line = (id: number, units: number, over = {}) => ({
      id,
      product_id: 1,
      product_variant_id: null,
      unit_price: 1_000,
      dispatched_quantity: units,
      ...over,
    });
    const { id: _, ...returned } = line(0, 3);
    const back = returnedUnitsByLine(
      [line(1, 2, { unit_price: 900 }), line(2, 2), line(3, 5), line(4, 5, { product_variant_id: 8 })],
      [returned, { ...returned, product_variant_id: 8, dispatched_quantity: 1 }],
    );
    expect([...back]).toEqual([
      [2, 2],
      [3, 1],
      [4, 1],
    ]);
  });
});
