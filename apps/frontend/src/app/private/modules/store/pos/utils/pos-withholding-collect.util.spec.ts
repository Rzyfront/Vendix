import {
  applyPosWithholding,
  resolvePosWithholdingToCollect,
} from './pos-withholding-collect.util';

describe('resolvePosWithholdingToCollect (QUI-576)', () => {
  const base = {
    withholding: 2689.09,
    editingOrderId: null,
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

  it('multimétodo de contado: descuenta aunque el método escalar sea Wallet', () => {
    expect(
      resolvePosWithholdingToCollect({
        ...base,
        multiEnabled: true,
        method: { type: 'wallet' },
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

  it('crédito, orden existente o sin retención: 0', () => {
    expect(resolvePosWithholdingToCollect({ ...base, mode: 'credito' })).toBe(0);
    expect(resolvePosWithholdingToCollect({ ...base, editingOrderId: 12 })).toBe(0);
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
