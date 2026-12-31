import {
  type CommercialMoment,
  frequencyTurn,
  googleTurn,
  momentTurn,
  NOTICE_KINDS,
  type NoticeKind,
  noticeText,
  soundsOn,
} from './notice-rules';

const TZ = 'America/Bogota';
/** Hora de Bogotá. */
const at = (day: string, time: string) => new Date(`${day}T${time}:00-05:00`);
const FRIDAY = '2027-07-09';
const SATURDAY = '2027-07-10';
const SUNDAY = '2027-07-11';
const MONDAY = '2027-07-12';
/** Martes festivo. */
const HOLIDAY = '2027-07-20';

const moment = (kind: NoticeKind, now: Date, over = {}) =>
  momentTurn({ kind, created_at: now, ends_at: null, timezone: TZ, now, ...over });

describe('Avisos de la tarjeta: horario (QUI-1492 §11)', () => {
  it('«Premio listo» sale al momento, también domingo o de noche', () => {
    for (const now of [at(SUNDAY, '10:00'), at(FRIDAY, '23:30'), at(HOLIDAY, '03:00')]) {
      expect(moment('reward_ready', now)).toEqual({ go: true });
    }
  });

  it('«Premio listo» que se atrasó más de dos horas espera el horario', () => {
    expect(moment('reward_ready', at(SATURDAY, '02:00'), { created_at: at(FRIDAY, '20:00') })).toEqual({
      go: false, wait_until: at(SATURDAY, '08:00'),
    });
  });

  it.each([
    ['domingo', at(SUNDAY, '10:00'), at(MONDAY, '07:00')],
    ['festivo', at(HOLIDAY, '10:00'), at('2027-07-21', '07:00')],
    ['sábado a las 3 p. m.', at(SATURDAY, '15:00'), at(MONDAY, '07:00')],
    ['sábado a las 2:59 p. m., sin tiempo para enviarlo', at(SATURDAY, '14:59'), at(MONDAY, '07:00')],
    ['viernes a las 7 p. m.', at(FRIDAY, '19:00'), at(SATURDAY, '08:00')],
    ['viernes a las 5 a. m.', at(FRIDAY, '05:00'), at(FRIDAY, '07:00')],
  ])('uno comercial en %s espera', (_, now, wait_until) => {
    for (const kind of NOTICE_KINDS.filter((k) => k !== 'reward_ready')) {
      expect(moment(kind, now)).toEqual({ go: false, wait_until });
    }
  });

  it('manda la hora de la sede, no la de Colombia', () => {
    const now = new Date('2027-07-09T23:30:00Z');
    expect(moment('one_left', now)).toEqual({ go: true });
    expect(moment('one_left', now, { timezone: 'America/Sao_Paulo' })).toMatchObject({ go: false });
  });

  it('se omite si termina antes del próximo horario, o si ya terminó', () => {
    const now = at(SATURDAY, '16:00');
    expect(moment('benefit', now, { ends_at: at(SUNDAY, '22:00') })).toEqual({ go: false, skip: 'ended' });
    expect(moment('benefit', at(FRIDAY, '10:00'), { ends_at: at(FRIDAY, '09:00') })).toEqual({ go: false, skip: 'ended' });
    expect(moment('benefit', now, { ends_at: at(MONDAY, '22:00') })).toMatchObject({ wait_until: at(MONDAY, '07:00') });
  });

  it('uno viejo no sale', () => {
    expect(moment('away', at('2027-07-22', '10:00'), { created_at: at(FRIDAY, '10:00') })).toEqual({
      go: false, skip: 'too_late',
    });
  });
});

describe('Avisos de la tarjeta: límites', () => {
  const turn = (now: Date, prior: Array<[Date, string]>, over: Partial<CommercialMoment> = {}) =>
    frequencyTurn({
      kind: 'one_left', created_at: now, ends_at: null, timezone: TZ, now, channel: 'google', per_week: 2,
      prior: prior.map(([contacted_at, channel]) => ({ contacted_at, channel })), ...over,
    });
  const WEDNESDAY = '2027-07-07';
  const THURSDAY = '2027-07-08';

  it('uno al día: el segundo espera a mañana', () => {
    expect(turn(at(WEDNESDAY, '15:00'), [[at(WEDNESDAY, '08:00'), 'google']])).toEqual({
      go: false, wait_until: at(THURSDAY, '07:00'),
    });
    expect(turn(at(SATURDAY, '12:00'), [[at(SATURDAY, '08:30'), 'google']])).toEqual({
      go: false, wait_until: at(MONDAY, '07:00'),
    });
  });

  it('dos por semana: el tercero espera al lunes', () => {
    const two: Array<[Date, string]> = [[at(WEDNESDAY, '08:00'), 'google'], [at(THURSDAY, '08:00'), 'google']];
    expect(turn(at(FRIDAY, '10:00'), two)).toEqual({ go: false, wait_until: at(MONDAY, '07:00') });
    expect(turn(at(MONDAY, '10:00'), two)).toEqual({ go: true });
    expect(turn(at(THURSDAY, '10:00'), two)).toEqual({ go: false, wait_until: at(MONDAY, '07:00') });
  });

  it('un solo canal en la semana', () => {
    expect(turn(at(FRIDAY, '10:00'), [[at(WEDNESDAY, '08:00'), 'email']])).toEqual({
      go: false, wait_until: at(MONDAY, '07:00'),
    });
  });

  it('la tienda los puede bajar, nunca subir', () => {
    const one: Array<[Date, string]> = [[at(WEDNESDAY, '08:00'), 'google']];
    expect(turn(at(FRIDAY, '10:00'), one, { per_week: 1 })).toMatchObject({ go: false });
    expect(turn(at(FRIDAY, '10:00'), [], { per_week: 0 })).toEqual({ go: false, skip: 'store_limit' });
    expect(turn(at(FRIDAY, '10:00'), [...one, [at(THURSDAY, '08:00'), 'google']], { per_week: 9 })).toMatchObject({ go: false });
  });

  it('Google: dos en 24 horas y uno más solo para «Premio listo»', () => {
    const now = at(FRIDAY, '12:00');
    const sent = [at(FRIDAY, '08:00'), at(THURSDAY, '18:00')];
    expect(googleTurn('reward_expiring', sent, null, now)).toEqual({
      go: false, wait_until: new Date(at(FRIDAY, '18:00').getTime() + 1_000),
    });
    expect(googleTurn('reward_ready', sent, null, now)).toEqual({ go: true });
    expect(googleTurn('reward_ready', [...sent, at(FRIDAY, '09:00')], null, now)).toMatchObject({ go: false });
    expect(googleTurn('one_left', [at(THURSDAY, '11:00'), at(FRIDAY, '08:00')], null, now)).toEqual({ go: true });
  });
});

describe('Avisos de la tarjeta: medios y textos', () => {
  it('en iPhone solo suenan premio listo y premio por vencer', () => {
    expect(NOTICE_KINDS.filter((kind) => soundsOn('apple', kind))).toEqual(['reward_ready', 'reward_expiring']);
    expect(NOTICE_KINDS.every((kind) => soundsOn('google', kind))).toBe(true);
  });

  it('dice lo que la persona necesita', () => {
    const base = { store: 'Café Sol', reward: 'Capuchino gratis', until: '28 de enero', stamps: 4, required: 8, message: null, credited: false };
    expect(noticeText({ ...base, kind: 'reward_ready' })).toEqual({
      title: 'Tu premio está listo', body: 'Capuchino gratis en Café Sol. Muestra tu tarjeta en la caja hasta el 28 de enero.',
    });
    expect(noticeText({ ...base, kind: 'reward_ready', reward: '$ 5.000 de saldo a favor', credited: true }).body).toBe(
      'Ya tienes $ 5.000 de saldo a favor en Café Sol.',
    );
    expect(noticeText({ ...base, kind: 'reward_expiring' }).title).toBe('Tu premio vence el 28 de enero');
    expect(noticeText({ ...base, kind: 'one_left' }).body).toBe('Uno más en Café Sol y ganas: Capuchino gratis.');
    expect(noticeText({ ...base, kind: 'away' }).body).toBe('Llevas 4 de 8 sellos para ganar: Capuchino gratis.');
    expect(noticeText({ ...base, kind: 'benefit', message: 'Doble sello el lunes' }).body).toBe('Doble sello el lunes');
  });
});
