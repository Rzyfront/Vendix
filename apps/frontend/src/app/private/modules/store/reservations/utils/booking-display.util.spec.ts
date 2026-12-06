import { bookingMultiDaySpan, providerConflictWarning } from './booking-display.util';

/**
 * QUI-1123 pulido — as a store admin in Reservations, when I open a 2-day tour I read
 * when it starts, the day it returns and how many days it lasts, not «1440 min».
 */
describe('bookingMultiDaySpan (QUI-1123 pulido)', () => {
  it('a 2-day tour reads with its return day: «10 dic 9:00 a. m. → 12 dic 9:00 a. m. · 2 días»', () => {
    const span = bookingMultiDaySpan({ date: '2026-12-10', end_date: '2026-12-12T00:00:00.000Z', start_time: '09:00', end_time: '09:00' });
    expect(span).toEqual({
      range: '10 dic 9:00 a. m. → 12 dic 9:00 a. m.',
      duration: '2 días',
      end: '12 dic 9:00 a. m.',
    });
  });

  it('a 1-day service reads «1 día»; a day and a half reads «1 día y 12 h»', () => {
    expect(bookingMultiDaySpan({ date: '2026-12-10', end_date: '2026-12-11', start_time: '15:30', end_time: '15:30' })?.duration).toBe('1 día');
    expect(bookingMultiDaySpan({ date: '2026-12-10', end_date: '2026-12-11', start_time: '09:00', end_time: '21:00' })?.duration).toBe('1 día y 12 h');
  });

  it('crosses the year with the right month: 30 dic → 1 ene', () => {
    expect(bookingMultiDaySpan({ date: '2026-12-30', end_date: '2027-01-01', start_time: '14:00', end_time: '14:00' })?.range).toBe(
      '30 dic 2:00 p. m. → 1 ene 2:00 p. m.',
    );
  });

  it('no regression: a booking under 24 h (also overnight) or without end_date keeps today\'s display (null)', () => {
    expect(bookingMultiDaySpan({ date: '2026-12-10', end_date: null, start_time: '10:00', end_time: '11:00' })).toBeNull();
    expect(bookingMultiDaySpan({ date: '2026-12-10', end_date: '2026-12-11', start_time: '22:00', end_time: '03:00' })).toBeNull();
    expect(bookingMultiDaySpan({ date: '2026-12-10', start_time: '09:00', end_time: '09:00' })).toBeNull();
    expect(bookingMultiDaySpan(null)).toBeNull();
  });
});

describe('providerConflictWarning (QUI-1123 pulido)', () => {
  const c = (row: Record<string, unknown>) => ({ date: '2026-12-11', end_date: null, start_time: '10:00', end_time: '11:00', ...row });

  it('one appointment the same day: «Juan ya tiene una cita de 10:00 a. m. a 11:00 a. m.; se guardará igual.»', () => {
    expect(providerConflictWarning({ provider_name: 'Juan', conflicts: [c({})] }, '2026-12-11')).toBe(
      'Juan ya tiene una cita de 10:00 a. m. a 11:00 a. m.; se guardará igual.',
    );
  });

  it('an appointment on another day of a 2-day tour says its day; a multi-day one its range', () => {
    expect(providerConflictWarning({ provider_name: 'Juan', conflicts: [c({ customer_name: 'Ana Ruiz' })] }, '2026-12-10')).toBe(
      'Juan ya tiene una cita el 11 dic de 10:00 a. m. a 11:00 a. m. con Ana Ruiz; se guardará igual.',
    );
    expect(
      providerConflictWarning({ provider_name: 'Juan', conflicts: [c({ date: '2026-12-10', end_date: '2026-12-12', start_time: '09:00', end_time: '09:00' })] }, '2026-12-11'),
    ).toBe('Juan ya tiene una cita del 10 dic 9:00 a. m. al 12 dic 9:00 a. m.; se guardará igual.');
  });

  it('several appointments are listed; without a name says «El profesional»', () => {
    expect(providerConflictWarning({ provider_name: null, conflicts: [c({}), c({ start_time: '12:00', end_time: '13:00' })] }, '2026-12-11')).toBe(
      'El profesional ya tiene 2 citas en ese horario: de 10:00 a. m. a 11:00 a. m.; de 12:00 p. m. a 1:00 p. m.; se guardará igual.',
    );
  });

  it('no collision (or no answer): no warning', () => {
    expect(providerConflictWarning({ provider_name: 'Juan', conflicts: [] }, '2026-12-11')).toBeNull();
    expect(providerConflictWarning(null, '2026-12-11')).toBeNull();
  });
});
