import { paymentRequestPurposeLabel } from './payment-request.interface';

describe('paymentRequestPurposeLabel', () => {
  it('QUI-1063: una reserva de hotel en línea se ve con un concepto entendible, no con su tag', () => {
    expect(paymentRequestPurposeLabel('lodging_hold:40')).toBe('Reserva de hotel en línea');
  });

  it('conserva el cobro para reservar, el anticipo y un concepto desconocido', () => {
    expect(paymentRequestPurposeLabel('service_rental:12')).toBe('Cobro para reservar · Reserva #12');
    expect(paymentRequestPurposeLabel('service_deposit')).toBe('Anticipo de reserva');
    expect(paymentRequestPurposeLabel('otro')).toBe('otro');
    expect(paymentRequestPurposeLabel('lodging_hold:')).toBe('lodging_hold:');
  });
});
