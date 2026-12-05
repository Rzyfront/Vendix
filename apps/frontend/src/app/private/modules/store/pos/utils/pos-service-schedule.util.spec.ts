import { posProductNeedsSchedule } from './pos-service-schedule.util';

describe('posProductNeedsSchedule (QUI-1156)', () => {
  it('un servicio no agendable (sin «Requiere reserva previa») va directo al carrito, sin agenda', () => {
    expect(posProductNeedsSchedule({ product_type: 'service', requires_booking: false })).toBeFalse();
  });

  it('un servicio sin el campo de reserva (dato antiguo) tampoco abre la agenda', () => {
    expect(posProductNeedsSchedule({ product_type: 'service' })).toBeFalse();
  });

  it('un servicio agendable sigue abriendo la agenda como hoy', () => {
    expect(posProductNeedsSchedule({ product_type: 'service', requires_booking: true })).toBeTrue();
  });

  it('un servicio con estación se agenda siempre: sin agenda no se puede cobrar', () => {
    expect(
      posProductNeedsSchedule({ product_type: 'service', requires_booking: false, requires_station: true }),
    ).toBeTrue();
  });

  it('un producto físico se agrega como siempre', () => {
    expect(posProductNeedsSchedule({ product_type: 'physical' })).toBeFalse();
    expect(posProductNeedsSchedule(null)).toBeFalse();
  });
});
