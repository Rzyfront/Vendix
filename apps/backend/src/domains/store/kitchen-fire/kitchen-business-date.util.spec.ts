import { resolveKitchenBusinessDate } from './kitchen-business-date.util';

describe('resolveKitchenBusinessDate', () => {
  // 2026-11-11 06:30Z = 01:30 en Bogotá.
  const NIGHT = new Date('2026-11-11T06:30:00Z');

  it('corte por defecto 3 AM en America/Bogota: la 01:30 cuenta para el día anterior', () => {
    expect(resolveKitchenBusinessDate({}, NIGHT)).toBe('2026-11-10');
    expect(resolveKitchenBusinessDate(null, NIGHT)).toBe('2026-11-10');
    expect(resolveKitchenBusinessDate({}, new Date('2026-11-11T08:00:00Z'))).toBe('2026-11-11');
  });

  it('usa operations.ticket_closing_hour', () => {
    expect(resolveKitchenBusinessDate({ operations: { ticket_closing_hour: 1 } }, NIGHT)).toBe('2026-11-11');
  });

  it('usa el fallback legado restaurant_ops.business_day_cutoff_hour', () => {
    expect(resolveKitchenBusinessDate({ restaurant_ops: { business_day_cutoff_hour: 1 } }, NIGHT)).toBe('2026-11-11');
  });

  it('ticket_closing_hour gana sobre el legado', () => {
    expect(
      resolveKitchenBusinessDate(
        { operations: { ticket_closing_hour: 3 }, restaurant_ops: { business_day_cutoff_hour: 0 } },
        NIGHT,
      ),
    ).toBe('2026-11-10');
  });

  it('respeta la zona horaria de la tienda', () => {
    expect(resolveKitchenBusinessDate({ general: { timezone: 'Europe/Madrid' } }, NIGHT)).toBe('2026-11-11');
  });

  it('QUI-761 r4 P3-3: acota la hora de corte a 0-23 y no lanza RangeError con valores extremos', () => {
    // 1e12 h daba una Date inválida → «Invalid time value». Acotado a 23: la 01:30 es del día anterior.
    expect(() => resolveKitchenBusinessDate({ operations: { ticket_closing_hour: 1e12 } }, NIGHT)).not.toThrow();
    expect(resolveKitchenBusinessDate({ operations: { ticket_closing_hour: 1e12 } }, NIGHT)).toBe('2026-11-10');
    expect(resolveKitchenBusinessDate({ operations: { ticket_closing_hour: 23 } }, NIGHT)).toBe('2026-11-10');
    // Negativo extremo → 0: la 01:30 ya es del día en curso.
    expect(resolveKitchenBusinessDate({ operations: { ticket_closing_hour: -1e12 } }, NIGHT)).toBe('2026-11-11');
    expect(resolveKitchenBusinessDate({ operations: { ticket_closing_hour: 0 } }, NIGHT)).toBe('2026-11-11');
  });
});
