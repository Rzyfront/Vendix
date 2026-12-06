import {
  CASH_METHOD_LABELS,
  cashMethodLabel,
  computeSalesByMethod,
} from './sales-by-method.util';

describe('computeSalesByMethod (QUI-543)', () => {
  it('cuenta solo ventas, excluye anticipos de reserva y agrupa por método', () => {
    const result = computeSalesByMethod([
      { type: 'sale', amount: 30000, payment_method: 'card' },
      { type: 'sale', amount: 400000, payment_method: 'card', source_type: 'service_deposit' },
      { type: 'sale', amount: 5000, payment_method: 'cash' },
      { type: 'refund', amount: 1000, payment_method: 'cash' },
      { type: 'cash_out', amount: 2000, payment_method: 'cash' },
      { type: 'cash_in', amount: 3000, payment_method: 'cash' },
    ]);

    expect(result).toEqual([
      { method: 'cash', count: 1, total: 5000 },
      { method: 'card', count: 1, total: 30000 },
    ]);
  });

  it('sin método cae en unknown y ordena cash primero y el resto alfabético', () => {
    const result = computeSalesByMethod([
      { type: 'sale', amount: 10, payment_method: 'transfer' },
      { type: 'sale', amount: 20, payment_method: null },
      { type: 'sale', amount: 30, payment_method: 'card' },
      { type: 'sale', amount: 40, payment_method: 'cash' },
    ]);

    expect(result.map((r) => r.method)).toEqual([
      'cash',
      'card',
      'transfer',
      'unknown',
    ]);
  });

  it('suma en Decimal exacto', () => {
    const [cash] = computeSalesByMethod([
      { type: 'sale', amount: 0.1, payment_method: 'cash' },
      { type: 'sale', amount: 0.2, payment_method: 'cash' },
    ]);
    expect(cash.total).toBe(0.3);
    expect(cash.count).toBe(2);
  });

  it('etiqueta legible en español y el código tal cual si no hay etiqueta', () => {
    expect(cashMethodLabel('cash')).toBe('Efectivo');
    expect(cashMethodLabel('unknown')).toBe('Sin especificar');
    expect(cashMethodLabel('nequi')).toBe('nequi');
    expect(CASH_METHOD_LABELS.card).toBe('Tarjeta');
  });
});
