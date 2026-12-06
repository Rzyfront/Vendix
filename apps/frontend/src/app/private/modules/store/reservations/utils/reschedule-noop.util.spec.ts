import { isUnchangedReschedule, RescheduleSource } from './reschedule-noop.util';

describe('isUnchangedReschedule (QUI-1100)', () => {
  const booking: RescheduleSource = {
    date: '2030-01-14T00:00:00.000Z',
    start_time: '08:00',
    end_time: '09:00',
    provider_id: 5,
    notes: 'Trae casco',
    service_location_type: 'shop',
  };
  const same = {
    date: '2030-01-14',
    start_time: '08:00',
    end_time: '09:00',
    provider_id: 5,
    notes: 'Trae casco',
    service_location_type: 'shop',
  };

  it('the same day, time, professional, notes and place is not a reschedule', () => {
    expect(isUnchangedReschedule(booking, same)).toBeTrue();
  });

  it('empty notes and a missing place read the same as the saved booking', () => {
    const bare: RescheduleSource = { date: '2030-01-14', start_time: '08:00', end_time: '09:00', provider_id: null };
    expect(
      isUnchangedReschedule(bare, { date: '2030-01-14', start_time: '08:00', end_time: '09:00', provider_id: null, service_location_type: 'shop' }),
    ).toBeTrue();
  });

  it('any real change still reschedules (regression)', () => {
    expect(isUnchangedReschedule(booking, { ...same, date: '2030-01-15' })).toBeFalse();
    expect(isUnchangedReschedule(booking, { ...same, start_time: '10:00', end_time: '11:00' })).toBeFalse();
    expect(isUnchangedReschedule(booking, { ...same, end_time: '09:30' })).toBeFalse();
    expect(isUnchangedReschedule(booking, { ...same, provider_id: 6 })).toBeFalse();
    expect(isUnchangedReschedule(booking, { ...same, notes: 'Sin casco' })).toBeFalse();
    expect(isUnchangedReschedule(booking, { ...same, service_location_type: 'home' })).toBeFalse();
  });

  it('a date-only service compares the day only (its time is derived by the server)', () => {
    expect(isUnchangedReschedule(booking, { ...same, timeless: true, start_time: '06:00', end_time: '06:00' })).toBeTrue();
    expect(isUnchangedReschedule(booking, { ...same, timeless: true, date: '2030-01-16' })).toBeFalse();
  });
});
