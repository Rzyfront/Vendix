import {
  arrivalTimeLabel,
  bookingTimes,
  dayServiceFallbackTimes,
  formatArrivalTime,
  isDateOnlyBookingService,
  isDaySpanService,
  isHybridBooking,
  isProviderOptional,
  usesServiceSlots,
} from './service-duration.util';

describe('service-duration.util (QUI-1090 F8/F9)', () => {
  it('detecta servicios por días por unidad o por minutos >= 1440', () => {
    expect(isDaySpanService({ service_duration_unit: 'day', service_duration_minutes: 1440 })).toBe(true);
    // Unidad «día» sin duración no es un servicio de días (misma regla del backend).
    expect(isDaySpanService({ service_duration_unit: 'day' })).toBe(false);
    expect(isDaySpanService({ service_duration_unit: 'hour', service_duration_minutes: 1440 })).toBe(true);
    expect(isDaySpanService({ service_duration_minutes: 2880 })).toBe(true);
  });

  it('no trata como días los servicios por horas o sin datos', () => {
    expect(isDaySpanService({ service_duration_unit: 'hour', service_duration_minutes: 180 })).toBe(false);
    expect(isDaySpanService({ service_duration_minutes: 1439 })).toBe(false);
    expect(isDaySpanService({})).toBe(false);
    expect(isDaySpanService(null)).toBe(false);
    expect(isDaySpanService(undefined)).toBe(false);
  });

  it('formatea la hora de llegada solo si es HH:mm válida', () => {
    expect(arrivalTimeLabel({ service_arrival_time: '08:30' })).toBe('08:30');
    expect(arrivalTimeLabel({ service_arrival_time: '8:30' })).toBeNull();
    expect(arrivalTimeLabel({ service_arrival_time: '' })).toBeNull();
    expect(arrivalTimeLabel({ service_arrival_time: null })).toBeNull();
    expect(arrivalTimeLabel(null)).toBeNull();
  });

  it('el prestador es opcional en reserva libre y en híbrido (Ticket B)', () => {
    expect(isProviderOptional('free_booking')).toBe(true);
    expect(isProviderOptional('hybrid')).toBe(true);
    expect(isProviderOptional('provider_required')).toBe(false);
    expect(isProviderOptional(undefined)).toBe(false);
    expect(isHybridBooking('hybrid')).toBe(true);
    expect(isHybridBooking('free_booking')).toBe(false);
  });

  it('Ticket B: ofrece solo horas libres en híbrido o en libre con cupos; libre sin cupos no cambia', () => {
    expect(usesServiceSlots({ booking_mode: 'hybrid', booking_slot_capacity: null })).toBe(true);
    expect(usesServiceSlots({ booking_mode: 'free_booking', booking_slot_capacity: 1 })).toBe(true);
    expect(usesServiceSlots({ booking_mode: 'free_booking', booking_slot_capacity: null })).toBe(false);
    expect(usesServiceSlots({ booking_mode: 'free_booking' })).toBe(false);
    expect(usesServiceSlots({ booking_mode: 'provider_required', booking_slot_capacity: 2 })).toBe(false);
    expect(usesServiceSlots(null)).toBe(false);
  });

  it('trata como días un paquete con días aunque la duración venga en horas (QUI-1090 D, P2-2)', () => {
    const pkg = { service_pricing_type: 'package' };
    expect(isDaySpanService({ ...pkg, service_duration_minutes: 120, plan_duration_days: 2 })).toBe(true);
    expect(isDaySpanService({ ...pkg, plan_duration_days: 3 })).toBe(true);
    // P2-2: un paquete de 1 día (480 min) también es «por días», como en el backend.
    expect(isDaySpanService({ ...pkg, service_duration_minutes: 480, plan_duration_days: 1 })).toBe(true);
    // Un servicio que dejó de ser paquete no se reserva por días aunque conserve los días.
    expect(isDaySpanService({ service_pricing_type: 'per_session', service_duration_minutes: 120, plan_duration_days: 2 })).toBe(false);
    expect(isDaySpanService({ service_duration_minutes: 60, plan_duration_days: null })).toBe(false);
  });

  it('P1-1/P1-2: se reserva por fecha solo en reserva libre y sin estación', () => {
    const twoDays = { service_duration_minutes: 2880, service_duration_unit: 'day' };
    expect(isDateOnlyBookingService({ ...twoDays, booking_mode: 'free_booking', requires_station: false })).toBe(true);
    expect(isDateOnlyBookingService({ ...twoDays, booking_mode: 'provider_required', requires_station: false })).toBe(false);
    expect(isDateOnlyBookingService({ ...twoDays, booking_mode: 'free_booking', requires_station: true })).toBe(false);
    expect(isDateOnlyBookingService({ service_duration_minutes: 60, booking_mode: 'free_booking' })).toBe(false);
  });

  it('muestra la hora de llegada en formato de 12 horas («6:00 a. m.»)', () => {
    expect(formatArrivalTime({ service_arrival_time: '06:00' })).toBe('6:00 a. m.');
    expect(formatArrivalTime({ service_arrival_time: '00:30' })).toBe('12:30 a. m.');
    expect(formatArrivalTime({ service_arrival_time: '12:00' })).toBe('12:00 p. m.');
    expect(formatArrivalTime({ service_arrival_time: '18:45' })).toBe('6:45 p. m.');
    expect(formatArrivalTime({ service_arrival_time: '' })).toBeNull();
    expect(formatArrivalTime(null)).toBeNull();
  });

  it('las horas de respaldo de un servicio de días salen de la hora de llegada o del día completo', () => {
    expect(dayServiceFallbackTimes({ service_arrival_time: '06:00' })).toEqual({ start_time: '06:00', end_time: '23:59' });
    expect(dayServiceFallbackTimes({ service_arrival_time: null })).toEqual({ start_time: '00:00', end_time: '23:59' });
    expect(dayServiceFallbackTimes(undefined)).toEqual({ start_time: '00:00', end_time: '23:59' });
  });

  it('QUI-1090 F3-1: el payload de la tienda en línea va sin hora cuando no hay franja', () => {
    expect(bookingTimes(undefined, undefined)).toEqual({});
    expect(bookingTimes(null, '10:00')).toEqual({});
    expect(bookingTimes('09:00', '10:00')).toEqual({ start_time: '09:00', end_time: '10:00' });
  });
});
