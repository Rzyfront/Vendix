import { paymentPageUrl, safeReturnPath } from './return-path.util';

describe('return-path.util (QUI-1063)', () => {
  it('acepta la ruta del estado de la reserva de hotel', () => {
    expect(safeReturnPath('/hotel/reserva/123')).toBe('/hotel/reserva/123');
    expect(safeReturnPath('  /hotel/reserva/9  ')).toBe('/hotel/reserva/9');
  });

  it('rechaza URLs absolutas, protocolo relativo, barras invertidas y esquemas', () => {
    for (const value of [
      'https://evil.com/hotel/reserva/1',
      '//evil.com/hotel/reserva/1',
      '/\\evil.com',
      '\\\\evil.com',
      'javascript:alert(1)',
      'hotel/reserva/1',
    ]) {
      expect(safeReturnPath(value)).withContext(value).toBeNull();
    }
  });

  it('rechaza rutas fuera de la lista blanca o con algo extra', () => {
    for (const value of [
      '/admin',
      '/hotel/reserva/',
      '/hotel/reserva/abc',
      '/hotel/reserva/1/../../admin',
      '/hotel/reserva/1?x=1',
      '/hotel/reserva/1#x',
      '/hotel/reserva/12345678901',
    ]) {
      expect(safeReturnPath(value)).withContext(value).toBeNull();
    }
    expect(safeReturnPath(null)).toBeNull();
    expect(safeReturnPath(undefined)).toBeNull();
  });

  it('arma el enlace de la página de pago con el regreso solo si es válido', () => {
    expect(paymentPageUrl('/pagar/tok', '/hotel/reserva/40')).toBe('/pagar/tok?volver=%2Fhotel%2Freserva%2F40');
    expect(paymentPageUrl('/pagar/tok', '//evil.com')).toBe('/pagar/tok');
    expect(paymentPageUrl('/pagar/tok', null)).toBe('/pagar/tok');
  });
});
