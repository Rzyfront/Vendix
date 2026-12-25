import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { NOTIFICATION_FLOWS } from '../flows/notification-flow-catalog';
import { PauseNoticesDto, SaveQuietScheduleDto } from './notice-silence.dto';
import { NoticeSilenceService } from './notice-silence.service';
import {
  ALWAYS_DELIVERED_NOTICE_TYPES,
  FACTORY_QUIET,
  HELD_BY_SILENCE,
  NoticeSilence,
  QuietSchedule,
  SilenceChannel,
  pauseEnd,
  readNoticeSilence,
  silentUntil,
} from './notice-silence.util';

const BOGOTA = 'America/Bogota';
/** Hora de Colombia. 2027-01-01 es viernes. */
const bogota = (value: string) => new Date(`${value}-05:00`);
const quiet = (over: Partial<QuietSchedule> = {}): QuietSchedule => ({
  ...FACTORY_QUIET,
  enabled: true,
  ...over,
});

describe('QUI-1395 · horario sin molestar', () => {
  const until = (
    now: string,
    silence: Partial<NoticeSilence>,
    channel: SilenceChannel = 'device',
    timezone = BOGOTA,
  ) =>
    silentUntil({ quiet: null, paused_until: null, ...silence }, channel, timezone, bogota(now))?.toISOString() ??
    null;
  const at = (value: string) => bogota(value).toISOString();

  it('sin nada guardado, o apagado, no silencia', () => {
    expect(until('2027-01-01T23:00:00', {})).toBeNull();
    expect(until('2027-01-01T23:00:00', { quiet: quiet({ enabled: false }) })).toBeNull();
  });

  it('cruza la medianoche y el fin de año', () => {
    const night = { quiet: quiet() };
    expect(until('2026-12-31T20:59:59', night)).toBeNull();
    expect(until('2026-12-31T21:00:00', night)).toBe(at('2027-01-01T07:00:00'));
    expect(until('2027-01-01T00:00:00', night)).toBe(at('2027-01-01T07:00:00'));
    expect(until('2027-01-01T06:59:59', night)).toBe(at('2027-01-01T07:00:00'));
    expect(until('2027-01-01T07:00:00', night)).toBeNull();
  });

  it('la madrugada pertenece al día en que empezó', () => {
    const friday = { quiet: quiet({ days: [5] }) };
    expect(until('2027-01-01T03:00:00', friday)).toBeNull(); // empezó el jueves
    expect(until('2027-01-01T22:00:00', friday)).toBe(at('2027-01-02T07:00:00'));
    expect(until('2027-01-02T03:00:00', friday)).toBe(at('2027-01-02T07:00:00'));
    expect(until('2027-01-02T22:00:00', friday)).toBeNull();
  });

  it('dentro del mismo día respeta los días elegidos', () => {
    const sunday = { quiet: quiet({ days: [0], start: '08:00', end: '20:00' }) };
    expect(until('2027-01-03T08:00:00', sunday)).toBe(at('2027-01-03T20:00:00'));
    expect(until('2027-01-03T20:00:00', sunday)).toBeNull();
    expect(until('2027-01-04T10:00:00', sunday)).toBeNull();
  });

  it('usa la zona de la tienda, también para saber qué día es', () => {
    const friday = { quiet: quiet({ days: [5] }) };
    // Viernes 21:30 en Colombia; en Madrid ya es sábado 03:30, noche del viernes.
    expect(until('2027-01-01T21:30:00', friday, 'device', 'Europe/Madrid')).toBe('2027-01-02T06:00:00.000Z');
    // Viernes 20:30 en Colombia; en Ciudad de México son las 19:30.
    expect(until('2027-01-01T21:30:00', friday, 'device', 'America/Mexico_City')).toBeNull();
  });

  it('el cambio de hora no corre el final', () => {
    // Madrid adelanta el reloj el 28-mar-2027 a las 2:00.
    expect(
      silentUntil({ quiet: quiet(), paused_until: null }, 'device', 'Europe/Madrid', new Date('2027-03-27T22:00:00Z')),
    ).toEqual(new Date('2027-03-28T05:00:00Z'));
  });

  it('«Solo WhatsApp» no toca el dispositivo ni el correo; la pausa sí', () => {
    const only = quiet({ applies_to: 'whatsapp' });
    const now = '2027-01-01T23:00:00';
    expect(until(now, { quiet: only }, 'whatsapp')).toBe(at('2027-01-02T07:00:00'));
    expect(until(now, { quiet: only }, 'device')).toBeNull();
    expect(until(now, { quiet: only }, 'email')).toBeNull();
    const paused_until = at('2027-01-01T23:30:00');
    expect(until(now, { quiet: only, paused_until }, 'device')).toBe(paused_until);
  });

  it('encadena pausa y horario', () => {
    const night = quiet();
    expect(until('2027-01-01T20:30:00', { quiet: night, paused_until: at('2027-01-01T21:30:00') })).toBe(
      at('2027-01-02T07:00:00'),
    );
    expect(until('2027-01-02T06:30:00', { quiet: night, paused_until: at('2027-01-02T07:30:00') })).toBe(
      at('2027-01-02T07:30:00'),
    );
    expect(until('2027-01-01T12:00:00', { quiet: night, paused_until: at('2027-01-01T11:59:00') })).toBeNull();
  });

  it('un valor dañado cuenta como sin silencio', () => {
    for (const value of [null, 'x', [], { quiet: { enabled: true }, paused_until: 'nunca' }]) {
      expect(readNoticeSilence(value)).toEqual({ quiet: null, paused_until: null });
    }
    expect(readNoticeSilence({ quiet: { ...quiet(), start: '25:00' } }).quiet).toBeNull();
  });

  it('«hasta mañana» termina a las 7 a. m.; de madrugada, ese mismo día', () => {
    const end = (now: string) => pauseEnd('tomorrow', BOGOTA, bogota(now)).toISOString();
    expect(end('2026-12-31T15:00:00')).toBe(at('2027-01-01T07:00:00'));
    expect(end('2027-01-01T01:30:00')).toBe(at('2027-01-01T07:00:00'));
    expect(end('2027-01-01T05:00:00')).toBe(at('2027-01-02T07:00:00'));
    expect(pauseEnd('hour', BOGOTA, bogota('2027-01-01T23:30:00'))).toEqual(bogota('2027-01-02T00:30:00'));
  });

  it('todo aviso crítico de la cuenta está en la lista de los que siempre llegan', () => {
    const critical = NOTIFICATION_FLOWS.filter((flow) => flow.audience === 'admin' && flow.lock?.kind === 'critical');
    expect(critical.length).toBeGreaterThan(0);
    for (const { type } of critical.flatMap((flow) => flow.match)) {
      expect(ALWAYS_DELIVERED_NOTICE_TYPES).toContain(type);
    }
  });
});

describe('QUI-1395 · validación', () => {
  const valid = (dto: new () => object, body: object) => validateSync(plainToInstance(dto, body)).length === 0;

  it('acepta un horario completo', () => {
    expect(valid(SaveQuietScheduleDto, quiet())).toBe(true);
    expect(valid(SaveQuietScheduleDto, quiet({ applies_to: 'whatsapp', days: [0] }))).toBe(true);
  });

  it.each([
    ['sin días', { days: [] }],
    ['un día que no existe', { days: [7] }],
    ['días repetidos', { days: [1, 1] }],
    ['una hora que no existe', { start: '24:00' }],
    ['otro alcance', { applies_to: 'tienda' }],
    ['encendido que no es sí o no', { enabled: 'sí' }],
  ])('rechaza %s', (_name, over) => {
    expect(valid(SaveQuietScheduleDto, { ...quiet(), ...over })).toBe(false);
  });

  it('la pausa es una hora, hasta mañana o ninguna', () => {
    for (const length of ['hour', 'tomorrow', null]) expect(valid(PauseNoticesDto, { length })).toBe(true);
    for (const body of [{}, { length: 'year' }]) expect(valid(PauseNoticesDto, body)).toBe(false);
  });
});

describe('QUI-1395 · NoticeSilenceService', () => {
  const NOW = bogota('2027-01-01T23:00:00');

  function build(saved: Record<number, unknown> | Error = {}) {
    const $queryRaw = jest.fn().mockImplementation(async () => {
      if (saved instanceof Error) throw saved;
      return Object.entries(saved).map(([user_id, silence]) => ({ user_id: Number(user_id), silence }));
    });
    const findUnique = jest.fn().mockResolvedValue({ timezone: BOGOTA, store_settings: null });
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const service = new NoticeSilenceService({
      $queryRaw,
      stores: { findUnique },
      notification_deliveries: { createMany },
    } as never);
    return { service, $queryRaw, findUnique, createMany };
  }

  it('solo silencia a quien lo pidió', async () => {
    const { service } = build({ 5: { quiet: quiet() }, 6: { quiet: quiet({ applies_to: 'whatsapp' }) } });
    const silent = await service.silentPeople(10, [5, 6, 7], 'new_order', 'device', NOW);
    expect([...silent]).toEqual([[5, bogota('2027-01-02T07:00:00')]]);
  });

  it('los críticos llegan siempre, sin consultar nada', async () => {
    const { service, $queryRaw } = build({ 5: { quiet: quiet() } });
    for (const type of ALWAYS_DELIVERED_NOTICE_TYPES) {
      expect((await service.silentPeople(10, [5], type, 'email', NOW)).size).toBe(0);
    }
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it('si no se puede leer, el aviso sale', async () => {
    const { service } = build(new Error('db'));
    expect((await service.silentPeople(10, [5], 'new_order', 'device', NOW)).size).toBe(0);
  });

  it('en silencio el aviso en vivo no suena; un crítico sí, y una ráfaga lee una vez', async () => {
    const paused_until = new Date(Date.now() + 3_600_000).toISOString();
    const { service, $queryRaw } = build({ 5: { paused_until } });
    const event = { id: 1, type: 'new_order', sound: { id: 'campana' } };
    expect(await service.hush(10, 5, event)).toEqual({ ...event, sound: { id: null } });
    expect(await service.hush(10, 5, event)).toMatchObject({ sound: { id: null } });
    expect($queryRaw).toHaveBeenCalledTimes(1);
    const critical = { ...event, type: 'auto_renew_charge_failed' };
    expect(await service.hush(10, 5, critical)).toBe(critical);
  });

  describe('correo de un emisor con envío propio', () => {
    const notice = { store_id: 10, user_id: 5, type: 'workflow_task' as const, dedupe_key: 'workflow_outbox:70' };
    const email = { subject: 'Aprobar', html: '<p>Hola</p>', text: 'Hola' };

    it('en silencio queda en la cola hasta el final', async () => {
      const { service, createMany } = build({ 5: { quiet: quiet() } });
      expect(await service.holdEmail(notice, email, NOW)).toBe(true);
      expect(createMany).toHaveBeenCalledWith({
        data: [
          {
            ...notice,
            channel: 'email',
            next_attempt_at: bogota('2027-01-02T07:00:00'),
            error: HELD_BY_SILENCE,
            payload: { title: 'Aprobar', body: '', url: null, flow_key: null, email },
          },
        ],
        skipDuplicates: true,
      });
    });

    it('sin silencio, o si no se puede guardar, sale ya', async () => {
      const free = build();
      expect(await free.service.holdEmail(notice, email, NOW)).toBe(false);
      expect(free.createMany).not.toHaveBeenCalled();
      const broken = build({ 5: { quiet: quiet() } });
      broken.createMany.mockRejectedValue(new Error('db'));
      expect(await broken.service.holdEmail(notice, email, NOW)).toBe(false);
    });
  });

  it('sin silencio el aviso en vivo pasa igual', async () => {
    const event = { id: 1, type: 'new_order' };
    expect(await build().service.hush(10, 5, event)).toBe(event);
  });

  it('WhatsApp usa el horario que la persona ya tenía allí hasta que guarde uno nuevo', async () => {
    const link = { user_id: 5, quiet_enabled: true, quiet_start: '22:00', quiet_end: '06:00' };
    const wait = (saved: Record<number, unknown>) => build(saved).service.whatsappSilentUntil(10, link, NOW);
    expect(await wait({})).toEqual(bogota('2027-01-02T06:00:00'));
    expect(await wait({ 5: { quiet: null, paused_until: null } })).toEqual(bogota('2027-01-02T06:00:00'));
    expect(await wait({ 5: { quiet: quiet() } })).toEqual(bogota('2027-01-02T07:00:00'));
    expect(await wait({ 5: { quiet: quiet({ enabled: false }) } })).toBeNull();
  });
});
