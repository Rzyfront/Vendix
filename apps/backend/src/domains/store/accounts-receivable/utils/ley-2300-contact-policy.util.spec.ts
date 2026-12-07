import {
  evaluateContactFrequency,
  evaluateContactWindow,
  isLegalContactDay,
  startOfLocalWeek,
} from './ley-2300-contact-policy.util';

const TZ = 'America/Bogota'; // UTC-5, sin horario de verano

/** Instante UTC de una hora local de Bogotá. */
function bogota(iso: string): Date {
  return new Date(`${iso}-05:00`);
}

describe('Ley 2300 · horario de contacto', () => {
  it('permite de lunes a viernes de 7:00 a. m. a 7:00 p. m.', () => {
    // Martes 1 de diciembre de 2026
    expect(evaluateContactWindow(bogota('2026-12-01T07:00:00'), TZ).allowed).toBe(true);
    expect(evaluateContactWindow(bogota('2026-12-01T18:59:00'), TZ).allowed).toBe(true);
  });

  it('bloquea antes de las 7:00 a. m. y desde las 7:00 p. m. entre semana', () => {
    const early = evaluateContactWindow(bogota('2026-12-01T06:59:00'), TZ);
    expect(early.allowed).toBe(false);
    expect(early.reason).toBe('before_hours');
    // El siguiente horario es el mismo día a las 7:00 a. m.
    expect(early.next_allowed_at.toISOString()).toBe(bogota('2026-12-01T07:00:00').toISOString());

    const late = evaluateContactWindow(bogota('2026-12-01T19:00:00'), TZ);
    expect(late.allowed).toBe(false);
    expect(late.reason).toBe('after_hours');
    expect(late.next_allowed_at.toISOString()).toBe(bogota('2026-12-02T07:00:00').toISOString());
  });

  it('los sábados solo permite de 8:00 a. m. a 3:00 p. m.', () => {
    // Sábado 5 de diciembre de 2026
    expect(evaluateContactWindow(bogota('2026-12-05T07:30:00'), TZ).allowed).toBe(false);
    expect(evaluateContactWindow(bogota('2026-12-05T08:00:00'), TZ).allowed).toBe(true);
    expect(evaluateContactWindow(bogota('2026-12-05T14:59:00'), TZ).allowed).toBe(true);
    const after = evaluateContactWindow(bogota('2026-12-05T15:00:00'), TZ);
    expect(after.allowed).toBe(false);
    // Domingo no: el siguiente horario es el lunes a las 7:00 a. m.
    expect(after.next_allowed_at.toISOString()).toBe(bogota('2026-12-07T07:00:00').toISOString());
  });

  it('bloquea domingos y festivos', () => {
    const sunday = evaluateContactWindow(bogota('2026-12-06T10:00:00'), TZ);
    expect(sunday.allowed).toBe(false);
    expect(sunday.reason).toBe('sunday');

    // 8 de diciembre de 2026 (martes): Inmaculada Concepción
    const holiday = evaluateContactWindow(bogota('2026-12-08T10:00:00'), TZ);
    expect(holiday.allowed).toBe(false);
    expect(holiday.reason).toBe('holiday');
    expect(holiday.next_allowed_at.toISOString()).toBe(bogota('2026-12-09T07:00:00').toISOString());
  });

  it('identifica los días hábiles para contactar', () => {
    expect(isLegalContactDay(2026, 12, 5)).toBe(true); // sábado
    expect(isLegalContactDay(2026, 12, 6)).toBe(false); // domingo
    expect(isLegalContactDay(2026, 12, 8)).toBe(false); // festivo
  });
});

describe('Ley 2300 · frecuencia de contacto', () => {
  const now = bogota('2026-12-03T10:00:00'); // jueves

  it('permite el primer contacto de la semana', () => {
    expect(evaluateContactFrequency([], now, TZ, 'phone_call')).toEqual({
      allowed: true,
      reason: null,
    });
  });

  it('bloquea un segundo contacto el mismo día', () => {
    const result = evaluateContactFrequency(
      [{ contacted_at: bogota('2026-12-03T08:00:00'), channel: 'phone_call' }],
      now,
      TZ,
      'phone_call',
    );
    expect(result).toEqual({ allowed: false, reason: 'already_contacted_today' });
  });

  it('bloquea otro canal en la misma semana y permite el mismo canal otro día', () => {
    const contacts = [{ contacted_at: bogota('2026-12-01T09:00:00'), channel: 'phone_call' }];
    expect(evaluateContactFrequency(contacts, now, TZ, 'whatsapp')).toEqual({
      allowed: false,
      reason: 'other_channel_this_week',
    });
    expect(evaluateContactFrequency(contacts, now, TZ, 'phone_call').allowed).toBe(true);
  });

  it('ignora los contactos de la semana anterior', () => {
    const contacts = [{ contacted_at: bogota('2026-11-29T09:00:00'), channel: 'whatsapp' }];
    expect(evaluateContactFrequency(contacts, now, TZ, 'phone_call').allowed).toBe(true);
  });

  it('la semana local empieza el lunes a medianoche', () => {
    expect(startOfLocalWeek(now, TZ).toISOString()).toBe(bogota('2026-11-30T00:00:00').toISOString());
  });
});
