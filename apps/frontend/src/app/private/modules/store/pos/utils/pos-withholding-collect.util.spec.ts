import {
  applyPosWithholding,
  resolvePosChargeRoute,
  resolvePosSaleWithholding,
  resolvePosWithholdingToCollect,
} from './pos-withholding-collect.util';

describe('resolvePosChargeRoute (QUI-576 P1-1)', () => {
  const base = {
    checkoutIntent: 'pickup',
    editingOrderId: null,
    linkedOrderId: null,
    immediateSerials: false,
    walletMultiInExistingOrder: false,
    editingDigitalTip: false,
  };

  it('venta nueva sin orden vinculada: POST /store/payments/pos', () => {
    expect(resolvePosChargeRoute(base)).toBe('pos_payments');
  });

  it('envío/domicilio siempre va a /store/payments/pos, aun con borrador reabierto', () => {
    expect(
      resolvePosChargeRoute({ ...base, checkoutIntent: 'delivery', editingOrderId: 12 }),
    ).toBe('pos_payments');
    expect(
      resolvePosChargeRoute({ ...base, checkoutIntent: 'delivery', linkedOrderId: 9 }),
    ).toBe('pos_payments');
  });

  it('borrador reabierto: flow/pay, salvo seriales inmediatos o Wallet multimétodo', () => {
    expect(resolvePosChargeRoute({ ...base, editingOrderId: 12 })).toBe('flow_pay');
    expect(
      resolvePosChargeRoute({ ...base, editingOrderId: 12, immediateSerials: true }),
    ).toBe('pos_payments');
    expect(
      resolvePosChargeRoute({ ...base, editingOrderId: 12, walletMultiInExistingOrder: true }),
    ).toBe('pos_payments');
    expect(
      resolvePosChargeRoute({ ...base, editingOrderId: 12, editingDigitalTip: true }),
    ).toBe('existing_digital_tip');
  });

  it('carrito adoptado (linkedOrderId): chargeAdoptedOrder, salvo transacción POS forzada', () => {
    expect(resolvePosChargeRoute({ ...base, linkedOrderId: 9 })).toBe('adopted_order');
    expect(
      resolvePosChargeRoute({ ...base, linkedOrderId: 9, immediateSerials: true }),
    ).toBe('pos_payments');
  });
});

describe('resolvePosWithholdingToCollect (QUI-576)', () => {
  const base = {
    withholding: 2689.09,
    usesPosPaymentsEndpoint: true,
    mode: 'contado',
    multiEnabled: false,
    method: { type: 'cash' },
  };

  it('venta nueva de contado en efectivo/tarjeta/transferencia: descuenta la retención', () => {
    for (const type of ['cash', 'card', 'bank_transfer']) {
      expect(
        resolvePosWithholdingToCollect({ ...base, method: { type } }),
      ).toBe(2689.09);
    }
  });

  it('sin método elegido todavía: muestra el neto', () => {
    expect(resolvePosWithholdingToCollect({ ...base, method: null })).toBe(2689.09);
  });

  it('multimétodo de 2+ tramos: descuenta aunque un tramo sea Wallet', () => {
    expect(
      resolvePosWithholdingToCollect({
        ...base,
        multiEnabled: true,
        method: { type: 'wallet' },
        multiLegs: [{ methodType: 'cash' }, { methodType: 'wallet' }],
      }),
    ).toBe(2689.09);
  });

  it('multimétodo de 1 tramo: se envía como escalar y aplica la regla de su método (P1-2)', () => {
    expect(
      resolvePosWithholdingToCollect({
        ...base,
        multiEnabled: true,
        multiLegs: [{ methodType: 'wallet' }],
      }),
    ).toBe(0);
    expect(
      resolvePosWithholdingToCollect({
        ...base,
        multiEnabled: true,
        method: { type: 'wallet' },
        multiLegs: [{ methodType: 'cash' }],
      }),
    ).toBe(2689.09);
  });

  it('pasarela, wallet y contra entrega cobran el total', () => {
    for (const method of [
      { type: 'wompi' },
      { type: 'wallet' },
      { type: 'cash_on_delivery' },
      { type: 'cash', processingMode: 'ON_DELIVERY' },
    ]) {
      expect(resolvePosWithholdingToCollect({ ...base, method })).toBe(0);
    }
  });

  it('crédito, cobro fuera de /store/payments/pos o sin retención: 0', () => {
    expect(resolvePosWithholdingToCollect({ ...base, mode: 'credito' })).toBe(0);
    expect(
      resolvePosWithholdingToCollect({ ...base, usesPosPaymentsEndpoint: false }),
    ).toBe(0);
    expect(resolvePosWithholdingToCollect({ ...base, withholding: 0 })).toBe(0);
  });
});

describe('applyPosWithholding (QUI-576)', () => {
  it('neto = bruto − retención, al centavo', () => {
    expect(applyPosWithholding(100000, 2689.09)).toBe(97310.91);
  });

  it('sin retención o retención imposible: el bruto', () => {
    expect(applyPosWithholding(100000, 0)).toBe(100000);
    expect(applyPosWithholding(100, 100)).toBe(100);
  });
});

describe('resolvePosSaleWithholding (QUI-576 certificado, P1-1)', () => {
  const collectBase = {
    withholding: 2500,
    usesPosPaymentsEndpoint: true,
    mode: 'contado',
    multiEnabled: false,
    multiLegs: null,
    method: { type: 'cash', processingMode: 'DIRECT' },
  };

  it('venta a crédito: cobra el bruto, pero la venta sí lleva la retención (aviso + certificado)', () => {
    expect(resolvePosWithholdingToCollect({ ...collectBase, mode: 'credito' })).toBe(0);
    expect(resolvePosSaleWithholding({ withholding: 2500, isDraft: false })).toBe(2500);
  });

  it('contra entrega: cobra el bruto, pero la venta sí lleva la retención', () => {
    expect(
      resolvePosWithholdingToCollect({
        ...collectBase,
        method: { type: 'cash_on_delivery', processingMode: 'ON_DELIVERY' },
      }),
    ).toBe(0);
    expect(resolvePosSaleWithholding({ withholding: 2500, isDraft: false })).toBe(2500);
  });

  it('método no directo (Wompi): cobra el bruto, pero la venta sí lleva la retención', () => {
    expect(
      resolvePosWithholdingToCollect({ ...collectBase, method: { type: 'wompi' } }),
    ).toBe(0);
    expect(resolvePosSaleWithholding({ withholding: 2500, isDraft: false })).toBe(2500);
  });

  it('contado directo: la misma cifra que el neto a descontar', () => {
    expect(resolvePosWithholdingToCollect(collectBase)).toBe(2500);
    expect(resolvePosSaleWithholding({ withholding: 2500, isDraft: false })).toBe(2500);
  });

  it('borrador (is_draft) o sin retención en el preview: 0', () => {
    expect(resolvePosSaleWithholding({ withholding: 2500, isDraft: true })).toBe(0);
    expect(resolvePosSaleWithholding({ withholding: 0, isDraft: false })).toBe(0);
    expect(resolvePosSaleWithholding({ withholding: null, isDraft: false })).toBe(0);
    expect(resolvePosSaleWithholding({ withholding: -5, isDraft: false })).toBe(0);
  });
});
