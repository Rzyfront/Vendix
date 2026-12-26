import {
  buildWithholdingDisplayLines,
  onlineAbonoNextStep,
  onlineAbonoUnapplied,
  pendingOnlineSurplus,
  paymentSettledAmount,
  paymentWithheldAmount,
  paidTowardSale,
  summarizeOrderSettlement,
  sumPendingOnlineAbonos,
  sumSettledPayments,
} from './order-settlement.util';

/**
 * QUI-576 / M1 — espejo de `payment-settled-amount.util.ts` (backend): lo que
 * un pago SALDÓ de la orden es `amount + withheld_amount`. La retención la
 * practicó el cliente agente retenedor; no es deuda suya.
 */
describe('order-settlement.util — retención practicada por el cliente (M1)', () => {
  it('sin retención devuelve lo mismo que antes (Σ amount)', () => {
    const payments = [
      { state: 'succeeded', amount: 60000 },
      { state: 'captured', amount: '40000.00' },
      { state: 'pending', amount: 99999 },
    ];
    expect(summarizeOrderSettlement(payments)).toEqual({
      received: 100000,
      withheld: 0,
      settled: 100000,
    });
    expect(sumSettledPayments(payments)).toBe(100000);
    expect(paymentWithheldAmount({ amount: 5 })).toBe(0);
    expect(paymentSettledAmount({ amount: 5 })).toBe(5);
  });

  it('con retención saldada: neto + retención = total, saldo 0', () => {
    const grandTotal = 100000;
    const payments = [
      { state: 'succeeded', amount: '97500.00', withheld_amount: '2500.00' },
    ];
    const summary = summarizeOrderSettlement(payments);
    expect(summary).toEqual({ received: 97500, withheld: 2500, settled: 100000 });
    expect(grandTotal - summary.settled).toBe(0);
  });

  it('con retención parcial: el saldo es lo que falta tras neto + retención', () => {
    const payments = [
      { state: 'succeeded', amount: 47500, withheld_amount: 2500 },
    ];
    expect(100000 - sumSettledPayments(payments)).toBe(50000);
  });

  it('filtra por estados y cae a la copia histórica en gateway_response.metadata', () => {
    const legacy = {
      state: 'succeeded',
      amount: 97500,
      gateway_response: { metadata: { withholding_amount: 2500 } },
    };
    expect(paymentWithheldAmount(legacy)).toBe(2500);
    // La columna, aunque sea 0, manda sobre la copia histórica.
    expect(paymentWithheldAmount({ ...legacy, withheld_amount: '0.00' })).toBe(0);
    expect(
      sumSettledPayments(
        [legacy, { state: 'refunded', amount: 1000, withheld_amount: 10 }],
        new Set(['succeeded']),
      ),
    ).toBe(100000);
    // Valores inválidos o negativos no suman.
    expect(paymentWithheldAmount({ withheld_amount: 'abc' })).toBe(0);
    expect(paymentWithheldAmount({ withheld_amount: -5 })).toBe(0);
  });

  describe('buildWithholdingDisplayLines', () => {
    it('sin retención no hay líneas', () => {
      expect(buildWithholdingDisplayLines(0, [])).toEqual([]);
    });

    it('una línea por tipo cuando las filas tipadas cuadran con lo retenido', () => {
      expect(
        buildWithholdingDisplayLines(3000, [
          { withholding_type: 'retefuente', withholding_amount: '2500.00' },
          { withholding_type: 'reteica', withholding_amount: '500.00' },
        ]),
      ).toEqual([
        { label: 'Retención en la fuente', amount: 2500 },
        { label: 'ReteICA', amount: 500 },
      ]);
    });

    it('línea genérica si no hay tipo, hay filas sin tipo o no cuadran', () => {
      const generic = [{ label: 'Retención practicada por el cliente', amount: 2500 }];
      expect(buildWithholdingDisplayLines(2500, undefined)).toEqual(generic);
      expect(
        buildWithholdingDisplayLines(2500, [
          { withholding_type: null, withholding_amount: 2500 },
        ]),
      ).toEqual(generic);
      expect(
        buildWithholdingDisplayLines(2500, [
          { withholding_type: 'reteiva', withholding_amount: 1000 },
        ]),
      ).toEqual(generic);
    });
  });
});

describe('order-settlement.util — abono en línea por confirmar (QUI-1287)', () => {
  const leg = (state: string, amount: number, credit = true) => ({
    state,
    amount,
    gateway_response: credit ? { credit_payment_leg: true } : {},
  });

  it('aparta solo los abonos en línea que siguen sin confirmar', () => {
    const payments = [
      leg('pending', 50000),
      leg('succeeded', 20000),
      leg('failed', 10000),
      leg('pending', 7000, false),
    ];
    expect(sumPendingOnlineAbonos(payments)).toBe(50000);
    expect(sumSettledPayments(payments)).toBe(20000);
  });

  it('expone la página del banco y el QR para terminar el pago', () => {
    const extra = { async_payment_url: 'https://banco.example/pse', qr_image: 'PHN2Zz4=' };
    const step = onlineAbonoNextStep({
      state: 'pending',
      gateway_response: {
        credit_payment_leg: true,
        provider_response: { payment_method: { extra } },
      },
    } as never);
    expect(step).toEqual({
      url: 'https://banco.example/pse',
      qrImage: 'data:image/svg+xml;base64,PHN2Zz4=',
      preparing: false,
    });
    expect(onlineAbonoNextStep(null)).toEqual({ url: null, qrImage: null, preparing: false });
  });

  it('PSE recién creado: no ofrece la dirección de retorno como página del banco', () => {
    const step = onlineAbonoNextStep({
      state: 'pending',
      gateway_response: {
        credit_payment_leg: true,
        nextAction: { type: 'redirect', url: 'https://tienda.example/orden/5' },
        provider_response: {
          payment_method_type: 'PSE',
          redirect_url: 'https://tienda.example/orden/5',
          payment_method: { type: 'PSE', extra: {} },
        },
      },
    } as never);
    expect(step).toEqual({ url: null, qrImage: null, preparing: true });
  });

  it('muestra cuánto de un pago aprobado quedó por conciliar', () => {
    const paid = (extra: Record<string, unknown>) => ({
      state: 'succeeded',
      amount: 30000,
      gateway_response: { credit_payment_leg: true, ...extra },
    });
    expect(onlineAbonoUnapplied(paid({ applied_amount: 30000 }))).toBe(0);
    expect(
      onlineAbonoUnapplied(paid({ reconciliation_required: true, applied_amount: 10000 })),
    ).toBe(20000);
  });

  it('un pago devuelto no queda por conciliar; al cancelar la venta el sobrante sigue visible', () => {
    const payment = (state: string) => ({
      state,
      amount: 60000,
      gateway_response: {
        credit_payment_leg: true,
        reconciliation_required: true,
        applied_amount: 50000,
      },
    });
    expect(onlineAbonoUnapplied(payment('captured'))).toBe(10000);
    expect(onlineAbonoUnapplied(payment('partially_refunded'))).toBe(10000);
    expect(onlineAbonoUnapplied(payment('cancelled'))).toBe(10000);
    expect(onlineAbonoUnapplied(payment('refunded'))).toBe(0);
  });

  it('mesa a crédito pagada de más en línea: el sobrante es saldo a favor; en contado no', () => {
    const payment = (response: object) => ({
      state: 'succeeded',
      amount: 60000,
      gateway_response: { reconciliation_required: true, overpaid_amount: 10000, ...response },
    });
    expect(onlineAbonoUnapplied(payment({ applied_amount: 50000 }))).toBe(10000);
    expect(onlineAbonoUnapplied(payment({}))).toBe(0);
  });

  it('QUI-1360: lo que ya se devolvió o se abonó deja de estar por conciliar', () => {
    const payment = (extra: object) => ({
      state: 'succeeded',
      amount: 30000,
      gateway_response: { reconciliation_required: true, ...extra },
    });
    const done = (amount: number) => ({ applied_amount: 10000, surplus_resolutions: [{ kind: 'returned', amount }] });
    expect(pendingOnlineSurplus(payment({ applied_amount: 10000 }), true, [])).toBe(20000);
    expect(pendingOnlineSurplus(payment(done(8000)), true, [])).toBe(12000);
    expect(pendingOnlineSurplus(payment(done(20000)), true, [])).toBe(0);
    // Pago tardío de mesa guardado antes: a crédito todo sigue pendiente.
    const late = payment({ reconciliation_reason: 'approved_after_local_cancellation' });
    expect(pendingOnlineSurplus(late, true, [])).toBe(30000);
    expect(pendingOnlineSurplus(late, false, [])).toBe(0);
    expect(pendingOnlineSurplus({ ...late, state: 'refunded' }, true, [])).toBe(0);
  });

  it('QUI-1360: si el pago volvió completo al cliente, no queda nada por conciliar', () => {
    const payment = {
      id: 77, state: 'succeeded', amount: 30000,
      gateway_response: { reconciliation_required: true, applied_amount: 10000 },
    };
    const refund = (extra: object) => [
      { state: 'completed', payment_id: 77, amount: '30000', refund_method: 'original_payment', refund_items: [], ...extra },
    ];
    const pending = (extra: object) => pendingOnlineSurplus(payment, true, refund(extra));
    expect(pending({})).toBe(0);
    expect(pending({ refund_method: 'gateway' })).toBe(0);
    expect(pending({ refund_method: 'cash' })).toBe(0);
    expect(pending({ refund_method: 'cash', amount: '10000' })).toBe(20000);
    expect(pending({ refund_method: 'cash', refund_items: [{ refund_amount: 30000 }] })).toBe(20000);
    expect(pending({ payment_id: 78 })).toBe(20000);
    expect(pending({ state: 'processing' })).toBe(20000);
  });
});

describe('order-settlement.util — un cobro devuelto sin quitar productos ya no paga la venta', () => {
  const charge = (id: number, amount: number, state = 'succeeded') => ({ id, state, amount });
  const back = (amount: number, extra = {}) => ({ state: 'completed', amount, payment_id: 1, refund_items: [], ...extra });
  const paid = (payments: unknown[], refunds: unknown[], tip_amount = 0) =>
    paidTowardSale({ payments, refunds, tip_amount } as never);

  it('30.000 + 30.000 con uno devuelto: pagan 30.000', () => {
    expect(paid([charge(1, 30000), charge(2, 30000)], [back(30000)])).toBe(30000);
  });

  it('QUI-1397 — lo que quedó como descuento ya salió del total y no se cuenta dos veces', () => {
    const discount = back(20000, { order_effect: 'discount', order_discount_amount: 20000 });
    // Pedido de 100.000 que baja a 80.000: los 100.000 cobrados pagan 80.000 y no debe nada.
    expect(paid([charge(1, 100000)], [discount])).toBe(80000);
    expect(paid([charge(1, 100000)], [discount, back(10000, { order_effect: 'owed' })])).toBe(70000);
  });

  it('no descuenta envío, productos entregados ni un cobro ya anulado', () => {
    const line = (cancelled_at: string | null) => ({ refund_items: [{ refund_amount: 40000, order_items: { cancelled_at } }] });
    expect(paid([charge(1, 100000)], [back(10000, { subtotal_refund: 0, shipping_refund: 10000 })])).toBe(100000);
    expect(paid([charge(1, 100000)], [back(40000, line(null))])).toBe(100000);
    expect(paid([charge(1, 140000)], [back(40000, line('2026-12-01'))])).toBe(100000);
    expect(paid([charge(1, 100000, 'cancelled'), charge(2, 100000)], [back(100000)])).toBe(100000);
  });
});
