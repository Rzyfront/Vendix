import { isBookableDay } from './booking-calendar.component';

/** QUI-1090 C — which days the public calendar lets the customer pick. */
describe('isBookableDay (calendario público)', () => {
  const today = '2030-01-10';

  it('reserva libre: un día con reservas nunca se bloquea; solo el horario de la tienda lo cierra', () => {
    expect(isBookableDay({ has_slots: true, slots_count: 9 }, '2030-01-15', today, true)).toBeTrue();
    // Día que el resumen no informó (error o respuesta vieja): queda abierto.
    expect(isBookableDay(undefined, '2030-01-15', today, true)).toBeTrue();
    // Tienda cerrada ese día.
    expect(isBookableDay({ has_slots: false, slots_count: 0 }, '2030-01-15', today, true)).toBeFalse();
    // Nunca días pasados.
    expect(isBookableDay({ has_slots: true, slots_count: 9 }, '2030-01-09', today, true)).toBeFalse();
  });

  it('con profesional: sigue mandando la disponibilidad real (sin cambios)', () => {
    expect(isBookableDay({ has_slots: true, slots_count: 2 }, '2030-01-15', today, false)).toBeTrue();
    expect(isBookableDay({ has_slots: false, slots_count: 0 }, '2030-01-15', today, false)).toBeFalse();
    expect(isBookableDay(undefined, '2030-01-15', today, false)).toBeFalse();
  });
});
