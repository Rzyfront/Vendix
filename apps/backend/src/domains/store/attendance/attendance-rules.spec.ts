import {
  autoCloseAt,
  checkPosition,
  defaultRules,
  distanceText,
  isExcluded,
  judge,
  lateMinutes,
  mustMark,
  planWorkday,
  resolveState,
  scheduleProblems,
  unscoredNote,
  unscoredTodayNote,
  workDateAt,
  WorkdayRules,
} from './attendance-rules';

const BOGOTA = 'America/Bogota';

function rules(
  start: string,
  mark_from: string,
  mark_until: string,
  renewal_time = '04:00',
): WorkdayRules {
  const base = defaultRules();
  return {
    ...base,
    renewal_time,
    schedule: base.schedule.map((day) => ({
      ...day,
      start,
      mark_from,
      mark_until,
    })),
  };
}

describe('jornada', () => {
  const night = rules('18:00', '17:00', '22:00');

  it('las 3 a. m. siguen siendo la jornada que empezó a las 6 p. m.', () => {
    const at = (iso: string) => workDateAt(new Date(iso), night, BOGOTA);
    expect(at('2027-05-03T18:00:00-05:00')).toBe('2027-05-03');
    expect(at('2027-05-04T03:00:00-05:00')).toBe('2027-05-03');
    expect(at('2027-05-04T03:59:59-05:00')).toBe('2027-05-03');
    expect(at('2027-05-04T04:00:00-05:00')).toBe('2027-05-04');
  });

  it('una entrada antes de la renovación lleva la fecha de la entrada', () => {
    const dawn = rules('02:00', '01:00', '03:00', '22:00');
    const plan = planWorkday('2027-05-04', dawn, BOGOTA);
    expect(plan.starts_at).toEqual(new Date('2027-05-03T22:00:00-05:00'));
    expect(plan.expected_start_at).toEqual(
      new Date('2027-05-04T02:00:00-05:00'),
    );
    expect(
      workDateAt(new Date('2027-05-03T23:00:00-05:00'), dawn, BOGOTA),
    ).toBe('2027-05-04');
  });

  it('con cambio de hora, la jornada sigue en la hora local', () => {
    // Nueva York adelanta el reloj el 14 de marzo de 2027.
    const plan = planWorkday(
      '2027-03-13',
      rules('18:00', '17:00', '22:00'),
      'America/New_York',
    );
    expect(plan.starts_at).toEqual(new Date('2027-03-13T04:00:00-05:00'));
    expect(plan.ends_at).toEqual(new Date('2027-03-14T04:00:00-04:00'));
  });

  it('el domingo no se trabaja en el horario inicial', () => {
    expect(planWorkday('2027-05-02', defaultRules(), BOGOTA)).toMatchObject({
      is_workday: false,
      expected_start_at: null,
    });
  });

  it('rechaza una renovación entre las horas de entrada y ventanas imposibles', () => {
    expect(scheduleProblems(defaultRules())).toEqual([]);
    expect(scheduleProblems(night)).toEqual([]);
    const mixed = rules('18:00', '17:00', '22:00');
    mixed.schedule[0] = {
      ...mixed.schedule[0],
      start: '02:00',
      mark_from: '01:00',
      mark_until: '03:00',
    };
    expect(scheduleProblems(mixed)).toHaveLength(1);
    expect(scheduleProblems(rules('08:00', '09:00', '20:00'))[0]).toContain(
      'Lunes',
    );
  });
});

describe('tarde y salida automática', () => {
  const start = new Date('2027-05-03T08:00:00-05:00');
  const plus = (minutes: number, seconds = 0) =>
    new Date(start.getTime() + minutes * 60_000 + seconds * 1_000);

  it('dentro de la tolerancia es a tiempo; pasada, cuenta desde la entrada', () => {
    expect(lateMinutes(plus(-5), start, 10)).toBe(0);
    expect(lateMinutes(plus(10, 59), start, 10)).toBe(0);
    expect(lateMinutes(plus(11), start, 10)).toBe(11);
    expect(lateMinutes(plus(60), null, 10)).toBe(0);
  });

  it('cierra a las horas configuradas o al terminar la jornada, lo primero', () => {
    const ends_at = new Date('2027-05-04T04:00:00-05:00');
    expect(autoCloseAt(start, { ends_at, auto_close_hours: 16 })).toEqual(
      plus(16 * 60),
    );
    expect(
      autoCloseAt(plus(6 * 60), { ends_at, auto_close_hours: 16 }),
    ).toEqual(ends_at);
  });
});

describe('ubicación', () => {
  const place = { latitude: 4.65, longitude: -74.05, radius_m: 100 };
  const now = new Date('2027-05-03T13:00:00Z');
  /** Punto a `meters` al norte. */
  const north = (meters: number, accuracy_m: number, more = {}) =>
    checkPosition(
      {
        latitude: 4.65 + meters / 111_194.93,
        longitude: -74.05,
        accuracy_m,
        ...more,
      },
      place,
      now,
    );

  it('dentro, fuera e imprecisa', () => {
    expect(north(35, 20)).toMatchObject({
      verdict: 'in_range',
      distance_m: 35,
    });
    expect(north(110, 20).verdict).toBe('out_of_range');
    expect(north(150, 80).verdict).toBe('low_accuracy');
    expect(north(5_000, 80).verdict).toBe('out_of_range');
    expect(north(35, 101).verdict).toBe('low_accuracy');
    expect(north(35, 20, { age_ms: 121_000 }).verdict).toBe('low_accuracy');
  });

  it('sin coordenadas o sin precisión no hay marca', () => {
    expect(checkPosition({}, place, now).verdict).toBe('location_required');
    expect(
      checkPosition({ latitude: 4.65, longitude: -74.05 }, place, now).verdict,
    ).toBe('location_required');
  });

  it('anota señales sospechosas sin bloquear', () => {
    expect(
      north(0, 0, { is_mock: true, client_time: '2027-05-03T10:00:00Z' }),
    ).toMatchObject({
      verdict: 'in_range',
      risk_flags: [
        'mock_reported',
        'zero_accuracy',
        'exact_center',
        'clock_skew',
      ],
    });
    expect(north(35, 20).risk_flags).toEqual([]);
  });

  it('escribe la distancia como la lee una persona', () => {
    expect(distanceText(35)).toBe('35 m');
    expect(distanceText(1_240)).toBe('1,2 km');
  });
});

describe('quién marca', () => {
  const cashier = { id: 1, roles: [{ id: 10, name: 'cashier' }] };
  const owner = {
    id: 2,
    roles: [
      { id: 20, name: 'owner' },
      { id: 10, name: 'cashier' },
    ],
  };
  const day = '2027-05-03';
  const targets = { role_ids: [10], user_ids: [] };

  it('por rol o persona; el dueño solo si se agrega', () => {
    expect(mustMark(cashier, targets, day, [])).toBe(true);
    expect(mustMark(cashier, { role_ids: [], user_ids: [1] }, day, [])).toBe(
      true,
    );
    expect(mustMark(cashier, { role_ids: [11], user_ids: [] }, day, [])).toBe(
      false,
    );
    expect(mustMark(owner, targets, day, [])).toBe(false);
    expect(mustMark(owner, { role_ids: [20], user_ids: [] }, day, [])).toBe(
      true,
    );
    expect(mustMark(owner, { role_ids: [], user_ids: [2] }, day, [])).toBe(
      true,
    );
  });

  it('la exclusión gana, solo en sus fechas y con ambos extremos incluidos', () => {
    const range = {
      user_id: 1,
      starts_on: new Date('2027-05-03T00:00:00Z'),
      ends_on: new Date('2027-05-04T00:00:00Z'),
    };
    expect(isExcluded(1, '2027-05-02', [range])).toBe(false);
    expect(isExcluded(1, '2027-05-03', [range])).toBe(true);
    expect(isExcluded(1, '2027-05-04', [range])).toBe(true);
    expect(isExcluded(1, '2027-05-05', [range])).toBe(false);
    expect(isExcluded(2, '2027-05-03', [range])).toBe(false);
    const always = { user_id: 1, starts_on: null, ends_on: null };
    expect(
      mustMark(cashier, { role_ids: [10], user_ids: [1] }, day, [always]),
    ).toBe(false);
  });
});

describe('¿llegó a tiempo?', () => {
  const at = (time: string) => new Date(`2027-05-03T${time}:00-05:00`);
  const workday = {
    is_workday: true,
    is_partial: false,
    expected_start_at: at('08:00'),
    roster_at: at('08:00'),
    roster_user_ids: [2],
    starts_at: at('04:00'),
    ends_at: new Date('2027-05-04T04:00:00-05:00'),
  };
  type Input = Parameters<typeof judge>[0];
  const result = (over: Partial<Input> = {}) =>
    judge({
      record: {
        user_id: 1,
        check_in_at: at('13:34'),
        expected_start_at: null,
        late_minutes: 0,
      },
      workday,
      excluded: false,
      person_created_at: at('07:00'),
      enabled_at: at('07:00'),
      ...over,
    });
  const scored = (time: string) =>
    result({
      record: {
        user_id: 1,
        check_in_at: at(time),
        expected_start_at: at('08:00'),
        late_minutes: lateMinutes(at(time), at('08:00'), 10),
      },
    });

  it('solo una entrada comparada con su hora es a tiempo o tarde', () => {
    expect(scored('07:55').status).toBe('on_time');
    expect(scored('08:10').status).toBe('on_time');
    expect(scored('08:11')).toMatchObject({ status: 'late', late_minutes: 11 });
    expect(scored('13:30')).toMatchObject({
      status: 'late',
      late_minutes: 330,
    });
  });

  it('cada entrada sin calificar trae su motivo, nunca «a tiempo»', () => {
    const partial = { ...workday, is_partial: true };
    const cases: [Partial<Input>, string][] = [
      [{ excluded: true }, 'excluded'],
      [
        {
          workday: { ...workday, is_workday: false, expected_start_at: null },
        },
        'not_workday',
      ],
      [{ workday: partial, enabled_at: at('13:33') }, 'activated_late'],
      [{ workday: partial }, 'partial_day'],
      // Se volvió a encender otro día: ese encendido no explica este.
      [
        {
          workday: partial,
          enabled_at: new Date('2027-05-10T13:33:00-05:00'),
        },
        'partial_day',
      ],
      // Se volvió a encender después de la marca.
      [{ workday: partial, enabled_at: at('15:00') }, 'partial_day'],
      // Marcó antes de que se corrigiera la hora de entrada.
      [{ workday: { ...workday, roster_user_ids: [1] } }, 'partial_day'],
      [{ person_created_at: at('09:00') }, 'new_person'],
      [{}, 'not_listed'],
    ];
    for (const [over, unscored_reason] of cases) {
      const judged = result(over);
      expect(judged).toEqual({
        status: 'unscored',
        late_minutes: 0,
        unscored_reason,
      });
      for (const note of [unscoredNote, unscoredTodayNote]) {
        const text = note(judged.unscored_reason, at('13:33'), BOGOTA);
        expect(text).toMatch(/no cuenta: .+\.$/i);
        expect(text).not.toContain('..');
      }
    }
  });

  it('dice a qué hora se activó, en la hora de la tienda', () => {
    const plain = (text: string | null) => text?.replace(/\s/g, ' ');
    expect(
      plain(unscoredTodayNote('activated_late', at('13:33'), BOGOTA)),
    ).toBe(
      'Hoy no cuenta: la asistencia se activó a la 1:33 p. m. Desde mañana se registra si llegas a tiempo o tarde.',
    );
    expect(
      plain(unscoredNote('activated_late', at('13:33'), 'Europe/Madrid')),
    ).toBe('No cuenta: la asistencia se activó a las 8:33 p. m.');
    expect(unscoredNote(null, null, BOGOTA)).toBeNull();
  });
});

describe('¿debo marcar?', () => {
  const workday = planWorkday('2027-05-03', defaultRules(), BOGOTA);
  const state = (
    time: string,
    more: Partial<Parameters<typeof resolveState>[0]> = {},
  ) =>
    resolveState({
      now: new Date(`2027-05-03T${time}:00-05:00`),
      must_mark: true,
      workday,
      record: null,
      ...more,
    });

  it('sigue la ventana de entrada', () => {
    expect(state('05:59')).toMatchObject({
      state: 'closed',
      closed_reason: 'too_early',
      next_change_at: workday.mark_from_at,
    });
    expect(state('06:00').state).toBe('can_check_in');
    expect(state('20:01').closed_reason).toBe('too_late');
    expect(state('08:00', { must_mark: false }).state).toBe('not_required');
  });

  it('con la sesión abierta se puede salir aunque la ventana haya cerrado', () => {
    const open = {
      check_in_at: new Date(),
      check_out_at: null,
      auto_close_at: null,
    };
    expect(state('22:00', { record: open }).state).toBe('can_check_out');
    expect(
      state('22:00', { record: { ...open, check_out_at: new Date() } }).state,
    ).toBe('done');
  });

  it('quien sale de la lista con la entrada abierta todavía puede salir', () => {
    const open = {
      check_in_at: new Date(),
      check_out_at: null,
      auto_close_at: null,
    };
    const out = { must_mark: false };
    expect(state('12:00', { ...out, record: open }).state).toBe(
      'can_check_out',
    );
    expect(
      state('12:00', { ...out, record: { ...open, check_out_at: new Date() } })
        .state,
    ).toBe('not_required');
  });
});
