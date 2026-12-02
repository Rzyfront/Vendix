import { SlotGridComponent } from './slot-grid.component';

/**
 * QUI-1090 F3-2 — in free booking the backend marks slots `unlimited` and sends a nominal
 * `total_available` that never drops: the grid must not paint it as remaining spots.
 */
describe('SlotGridComponent.cuposLabel (QUI-1090 F3-2)', () => {
  const label = (freeBooking: boolean, total_available: number, unlimited?: boolean): string =>
    SlotGridComponent.prototype.cuposLabel.call({ freeBooking: () => freeBooking } as any, {
      date: '2030-01-15',
      start_time: '09:00',
      end_time: '10:00',
      available_providers: [],
      total_available,
      unlimited,
    } as any);

  it('reserva libre: nunca pinta cupos restantes, aunque llegue el valor nominal', () => {
    expect(label(true, 999, true)).toBe('Disponible');
    expect(label(true, 0)).toBe('No disponible');
  });

  it('con profesional: sigue pintando los cupos reales (sin cambios)', () => {
    expect(label(false, 2)).toBe('2 cupos');
    expect(label(false, 1)).toBe('1 cupo');
    expect(label(false, 0)).toBe('Reservado');
  });
});
