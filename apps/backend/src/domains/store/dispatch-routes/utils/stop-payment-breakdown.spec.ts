import { breakdownLines, stopPaymentLines } from './stop-payment-breakdown';

describe('recaudo combinado de una parada (QUI-1376)', () => {
  it('reparte el recaudo por medio, efectivo primero, sin ceros', () => {
    expect(breakdownLines({ card: 0, transfer: 295, cash: 300 })).toEqual([
      { method: 'cash', amount: 300 },
      { method: 'transfer', amount: 295 },
    ]);
    expect(breakdownLines(null)).toEqual([]);
  });

  it('con un solo medio usa el de la parada', () => {
    expect(
      stopPaymentLines({ payment_method: 'transfer', collected_amount: '595.00' }),
    ).toEqual([{ method: 'transfer', amount: 595 }]);
    expect(stopPaymentLines({ payment_method: null, collected_amount: 10 })).toEqual([
      { method: null, amount: 10 },
    ]);
    expect(stopPaymentLines({ payment_method: 'cash', collected_amount: 0 })).toEqual([]);
  });

  it('el desglose manda sobre el medio de la parada', () => {
    expect(
      stopPaymentLines({
        payment_method: 'mixed',
        collected_amount: 595,
        payment_breakdown: { cash: 300, card: 295 },
      }),
    ).toEqual([
      { method: 'cash', amount: 300 },
      { method: 'card', amount: 295 },
    ]);
  });
});
