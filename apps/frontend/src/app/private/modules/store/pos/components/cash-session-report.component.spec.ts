import { cashMovementDetail, cashReportHasDiscounts } from './cash-session-report.component';

describe('cashMovementDetail', () => {
  it('recorta, omite vacíos y repetidos', () => {
    expect(cashMovementDetail(['a', ' a ', null, 'b'])).toBe('a · b');
  });

  it('devuelve cadena vacía si no hay partes útiles', () => {
    expect(cashMovementDetail([null, undefined, '  '])).toBe('');
  });

  it('conserva el orden de primera aparición', () => {
    expect(cashMovementDetail(['X', 'Taxi', 'X'])).toBe('X · Taxi');
  });
});

describe('cashReportHasDiscounts (QUI-1288)', () => {
  const none = { orders_with_discount: 0, total: 0, promotions: [], coupons: [], other: { count: 0, total: 0 } };

  it('sin órdenes con descuento ni monto: «Sin descuentos»', () => {
    expect(cashReportHasDiscounts(none)).toBeFalse();
    expect(cashReportHasDiscounts(undefined)).toBeFalse();
  });

  it('con descuentos se muestra el bloque', () => {
    expect(cashReportHasDiscounts({ ...none, orders_with_discount: 1, total: 500 })).toBeTrue();
    expect(cashReportHasDiscounts({ ...none, other: { count: 1, total: 300 } })).toBeTrue();
  });
});
