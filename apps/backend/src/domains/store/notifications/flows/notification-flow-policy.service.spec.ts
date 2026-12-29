import { Logger } from '@nestjs/common';
import {
  NOTIFICATION_FLOWS_CACHE_PREFIX,
  NOTIFICATION_FLOWS_CACHE_TTL_SECONDS,
  NOTIFICATION_FLOWS_LAST_GOOD_PREFIX,
  NOTIFICATION_FLOWS_LAST_GOOD_TTL_SECONDS,
  NOTIFICATION_FLOWS_REINVALIDATE_MS,
  NotificationFlowPolicyService,
  offersNoSound,
} from './notification-flow-policy.service';
import { NOTIFICATION_FLOWS, getNotificationFlow } from './notification-flow-catalog';
import { NOTIFICATION_CATALOG } from '../notification-catalog';

const STORE_ID = 7;
const SOUND = '3f1b2c4d-0000-4000-8000-000000000001';
const OTHER_SOUND = '3f1b2c4d-0000-4000-8000-000000000002';

interface Row {
  flow_key: string;
  enabled?: boolean | null;
  in_app?: boolean | null;
  sound?: string | null;
  email_enabled?: boolean | null;
  whatsapp_enabled?: boolean | null;
  recipients?: unknown;
  needs_attention?: boolean;
}

function build(opts: {
  rows?: Row[];
  settings?: Record<string, unknown> | null;
  rowsError?: Error;
  cached?: string | null;
  redisGetError?: Error;
} = {}) {
  const findMany = jest.fn().mockImplementation(() =>
    opts.rowsError
      ? Promise.reject(opts.rowsError)
      : Promise.resolve(
          (opts.rows ?? []).map((r) => ({
            enabled: null,
            in_app: null,
            sound: null,
            email_enabled: null,
            whatsapp_enabled: null,
            recipients: null,
            needs_attention: false,
            ...r,
          })),
        ),
  );
  const findFirst = jest
    .fn()
    .mockResolvedValue(opts.settings === null ? null : { settings: opts.settings ?? {} });
  const redis = {
    get: jest.fn().mockImplementation(() =>
      opts.redisGetError ? Promise.reject(opts.redisGetError) : Promise.resolve(opts.cached ?? null),
    ),
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
  };
  const prisma = {
    store_notification_flows: { findMany },
    store_settings: { findFirst },
  } as any;
  const service = new NotificationFlowPolicyService(prisma, redis as any);
  return { service, findMany, findFirst, redis };
}

describe('NotificationFlowPolicyService', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('tienda sin configuración: recibe exactamente lo de hoy (S1.15)', () => {
    // Notices Vendix already emitted before the flows; the new ones start off (D111).
    const emissions = NOTIFICATION_FLOWS.filter((flow) => flow.defaults.enabled).flatMap((flow) =>
      flow.match.map((m) => ({ flow, type: m.type, variant: m.variant })),
    );

    it.each(
      NOTIFICATION_FLOWS.filter((flow) => !flow.defaults.enabled && flow.match.length).map((flow) => [flow.key, flow]),
    )('%s: aviso nuevo, apagado sin configuración: sin campana, sonido ni correo (D111)', async (_key, flow) => {
      const { service } = build({ settings: { notifications: { sound_id: SOUND } } });
      const [m] = flow.match;
      const effective = await service.resolveEmission(STORE_ID, m.type, {
        any: 'data',
        ...(m.variant ? { flow_variant: m.variant } : {}),
      });
      expect(effective).toMatchObject({
        flow_key: flow.key,
        enabled: false,
        in_app: false,
        email_enabled: false,
        hub_email: false,
        whatsapp_enabled: false,
        sound_id: null,
      });
    });

    it.each(emissions.map((e) => [`${e.type}${e.variant ? `/${e.variant}` : ''}`, e]))(
      '%s: encendido, en la campana, sin destinatarios propios',
      async (_label, { flow, type, variant }) => {
        const { service } = build({ settings: { notifications: { sound_id: SOUND } } });
        const effective = await service.resolveEmission(
          STORE_ID,
          type,
          variant ? { flow_variant: variant } : { any: 'data' },
        );
        expect(effective).toEqual({
          flow_key: flow.key,
          audience: flow.audience,
          locked: flow.lock !== null,
          enabled: true,
          in_app: true,
          email_enabled: flow.defaults.email,
          hub_email: flow.defaults.email && flow.email_sender === 'hub',
          whatsapp_enabled: flow.channels.whatsapp,
          needs_attention: false,
          whatsapp_switch: null,
          // Bells written without the stream never sounded and offer no sound (D82).
          sound_id: offersNoSound(flow) ? null : SOUND,
          recipients: null,
          copies: null,
        });
      },
    );

    it('el hub solo encola por defecto el correo de los tipos que ya lo enviaban por persona', async () => {
      const { service } = build();
      const hubEmailToday: string[] = [];
      for (const flow of NOTIFICATION_FLOWS.filter((f) => f.audience === 'admin')) {
        if ((await service.resolveFlow(STORE_ID, flow.key)).hub_email) hubEmailToday.push(flow.key);
      }
      const personalEmailFlows = NOTIFICATION_FLOWS.filter(
        // Notices that start off email nobody until the store turns them on (D111, D129).
        (f) => f.defaults.enabled && f.user_preference && f.user_preference.kind !== 'broadcast',
      ).map((f) => f.key);
      expect(hubEmailToday.sort()).toEqual(personalEmailFlows.sort());
    });

    it('los difundidos a toda la tienda no mandan correo; los personales que ya lo mandan, sí', () => {
      for (const flow of NOTIFICATION_FLOWS.filter((f) => f.audience === 'admin')) {
        if (flow.delivery === 'broadcast' && flow.key !== 'fiscal_scope_changed') {
          expect([flow.key, flow.defaults.email]).toEqual([flow.key, false]);
        }
      }
    });

    it('todo tipo con correo en las preferencias por persona conserva el correo permitido; el que nace apagado, no', async () => {
      const { service } = build();
      for (const entry of NOTIFICATION_CATALOG.filter((e) => e.channels.email)) {
        const effective = await service.resolveEmission(STORE_ID, entry.type);
        const startsOn = getNotificationFlow(effective.flow_key!)!.defaults.enabled;
        expect([entry.type, effective.email_enabled]).toEqual([entry.type, startsOn]);
      }
    });

    it('sin sonido elegido en la tienda no suena (como hoy)', async () => {
      const { service } = build({ settings: { notifications: { sound_volume: 70 } } });
      const effective = await service.resolveEmission(STORE_ID, 'new_order');
      expect(effective.sound_id).toBeNull();
    });

    it('sin fila de settings vale el default del catálogo', async () => {
      const { service } = build({ settings: null });
      const effective = await service.resolveEmission(STORE_ID, 'low_stock');
      expect(effective).toMatchObject({ enabled: true, in_app: true, sound_id: null });
    });
  });

  describe('setting legado enlazado (enabled_binding)', () => {
    it('low_stock_alerts=false apaga el flujo de stock bajo', async () => {
      const { service } = build({ settings: { notifications: { low_stock_alerts: false } } });
      const effective = await service.resolveEmission(STORE_ID, 'low_stock');
      expect(effective).toMatchObject({ enabled: false, in_app: false, email_enabled: false });
    });

    it('un valor no booleano vale lo que asume el emisor (encendido)', async () => {
      const { service } = build({ settings: { notifications: { low_stock_alerts: 'yes' } } });
      expect((await service.resolveEmission(STORE_ID, 'low_stock')).enabled).toBe(true);
    });

    it('el setting manda sobre una fila con enabled (una sola fuente)', async () => {
      const { service } = build({
        rows: [{ flow_key: 'low_stock', enabled: false }],
        settings: { notifications: { low_stock_alerts: true } },
      });
      expect((await service.resolveEmission(STORE_ID, 'low_stock')).enabled).toBe(true);
    });
  });

  describe('overrides de la tienda', () => {
    it('flujo apagado: sin campana ni correo (S1.5)', async () => {
      const { service } = build({ rows: [{ flow_key: 'crm_task_assigned', enabled: false }] });
      const effective = await service.resolveEmission(STORE_ID, 'crm_task_assigned');
      expect(effective).toMatchObject({
        enabled: false,
        in_app: false,
        email_enabled: false,
        sound_id: null,
      });
    });

    it('campana apagada: sigue encendido y el correo sigue su regla', async () => {
      const { service } = build({ rows: [{ flow_key: 'crm_task_assigned', in_app: false }] });
      const effective = await service.resolveEmission(STORE_ID, 'crm_task_assigned');
      expect(effective).toMatchObject({ enabled: true, in_app: false, email_enabled: true });
    });

    it('flujo solo correo: la campana que escribe su emisor solo la apaga el interruptor general', async () => {
      const on = build({ rows: [{ flow_key: 'crm_task_digest', in_app: false }] });
      expect((await on.service.resolveEmission(STORE_ID, 'crm_task_digest')).in_app).toBe(true);
      const off = build({ rows: [{ flow_key: 'crm_task_digest', enabled: false }] });
      expect((await off.service.resolveEmission(STORE_ID, 'crm_task_digest')).in_app).toBe(false);
    });

    it('correo encendido en un difundido: lo encola el hub', async () => {
      const { service } = build({ rows: [{ flow_key: 'new_order', email_enabled: true }] });
      expect(await service.resolveEmission(STORE_ID, 'new_order')).toMatchObject({
        email_enabled: true,
        hub_email: true,
      });
    });

    it.each(['reminder_due', 'workflow_step_notice', 'fiscal_scope_changed', 'cash_blind_close_email'])(
      '%s envía su propio correo: permitido, pero el hub nunca lo encola',
      async (flow_key) => {
        const { service } = build({ rows: [{ flow_key, email_enabled: true }] });
        expect(await service.resolveFlow(STORE_ID, flow_key)).toMatchObject({
          email_enabled: true,
          hub_email: false,
        });
      },
    );

    it('flujo apagado: tampoco correo por el hub', async () => {
      const { service } = build({
        rows: [{ flow_key: 'new_order', enabled: false, email_enabled: true }],
      });
      expect((await service.resolveEmission(STORE_ID, 'new_order')).hub_email).toBe(false);
    });

    it.each([
      [null, SOUND],
      ['default', SOUND],
      ['none', null],
      [OTHER_SOUND, OTHER_SOUND],
    ])('sonido %p → %p', async (sound, expected) => {
      const { service } = build({
        rows: [{ flow_key: 'new_order', sound }],
        settings: { notifications: { sound_id: SOUND } },
      });
      expect((await service.resolveEmission(STORE_ID, 'new_order')).sound_id).toBe(expected);
    });

    it('un flujo con candado no se apaga ni pierde la campana (S1.13)', async () => {
      const { service } = build({
        rows: [{ flow_key: 'auto_renew_charge_failed', enabled: false, in_app: false }],
      });
      const effective = await service.resolveEmission(STORE_ID, 'auto_renew_charge_failed');
      expect(effective).toMatchObject({ locked: true, enabled: true, in_app: true });
    });

    it('un flujo con candado llega a toda su audiencia aunque tenga destinatarios guardados de antes', async () => {
      const { service } = build({
        rows: [{ flow_key: 'auto_renew_charge_failed', recipients: { role_ids: [3], user_ids: [9] } }],
      });
      const effective = await service.resolveEmission(STORE_ID, 'auto_renew_charge_failed');
      expect(effective).toMatchObject({ locked: true, recipients: null, copies: null });
    });

    it('destinatarios elegidos en un flujo difundido, limpios y sin repetidos', async () => {
      const { service } = build({
        rows: [
          {
            flow_key: 'new_order',
            recipients: { role_ids: [3, 3, -1, 'x'], user_ids: [9, 0, 9] },
          },
        ],
      });
      expect((await service.resolveEmission(STORE_ID, 'new_order')).recipients).toEqual({
        role_ids: [3],
        user_ids: [9],
      });
    });

    it.each([
      [{ role_ids: [], user_ids: [] }],
      [{ roles: ['admin'] }],
      ['todos'],
      [null],
    ])('destinatarios vacíos o inválidos (%p) = los de hoy', async (recipients) => {
      const { service } = build({ rows: [{ flow_key: 'new_order', recipients }] });
      expect((await service.resolveEmission(STORE_ID, 'new_order')).recipients).toBeNull();
    });

    it('un flujo dirigido no reemplaza a su destinatario: lo guardado son copias (S8.4)', async () => {
      const { service } = build({
        rows: [{ flow_key: 'crm_task_assigned', recipients: { role_ids: [3], user_ids: [] } }],
      });
      const effective = await service.resolveEmission(STORE_ID, 'crm_task_assigned');
      expect(effective.recipients).toBeNull();
      expect(effective.copies).toEqual({ role_ids: [3], user_ids: [] });
    });

    it('un flujo difundido no tiene copias, y un flujo a clientes tampoco (S8.4)', async () => {
      const { service } = build({
        rows: [
          { flow_key: 'new_order', recipients: { role_ids: [3], user_ids: [] } },
          { flow_key: 'order_status_in_app', recipients: { role_ids: [3], user_ids: [] } },
        ],
      });
      expect((await service.resolveEmission(STORE_ID, 'new_order')).copies).toBeNull();
      expect((await service.resolveFlow(STORE_ID, 'order_status_in_app')).copies).toBeNull();
    });

    it('la configuración de una tienda no afecta a otra (S1.16)', async () => {
      const { service, findMany } = build({ rows: [{ flow_key: 'new_order', enabled: false }] });
      await service.resolveEmission(STORE_ID, 'new_order');
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { store_id: STORE_ID } }),
      );
    });
  });

  describe('variantes y avisos fuera del catálogo', () => {
    it('la variante elige su flujo; una variante sin flujo cae al flujo base', async () => {
      const { service } = build();
      expect(
        (await service.resolveEmission(STORE_ID, 'payment_received', { flow_variant: 'receipt_submitted' }))
          .flow_key,
      ).toBe('payment_receipt_submitted');
      expect(
        (await service.resolveEmission(STORE_ID, 'payment_received', { flow_variant: 'otra' })).flow_key,
      ).toBe('payment_received');
    });

    it('un tipo sin flujo es un aviso nuevo: no sale y registra un error una sola vez', async () => {
      const error = jest.spyOn(Logger.prototype, 'error');
      const { service } = build({ settings: { notifications: { sound_id: SOUND } } });
      const first = await service.resolveEmission(STORE_ID, 'tipo_que_no_existe');
      await service.resolveEmission(STORE_ID, 'tipo_que_no_existe');
      expect(first).toEqual({
        flow_key: null,
        audience: 'admin',
        locked: false,
        enabled: false,
        in_app: false,
        email_enabled: false,
        hub_email: false,
        whatsapp_enabled: false,
        needs_attention: false,
        whatsapp_switch: null,
        sound_id: null,
        recipients: null,
        copies: null,
      });
      expect(error.mock.calls.filter(([m]) => String(m).includes('tipo_que_no_existe'))).toHaveLength(1);
    });

    it('storesWithFlowsOn: tiendas con el flujo encendido, solo para flujos apagados salvo fila', async () => {
      const { service, findMany } = build({ rows: [{ flow_key: 'batch_expiring', store_id: 4, enabled: true } as any] });
      expect(await service.storesWithFlowsOn(['batch_expiring'])).toEqual([4]);
      expect(findMany).toHaveBeenCalledWith({
        where: { flow_key: { in: ['batch_expiring'] }, enabled: true },
        select: { store_id: true },
        distinct: ['store_id'],
      });
      // A flow that is on by default (or locked, or bound to a setting) is on without a row: no filter.
      findMany.mockClear();
      expect(await service.storesWithFlowsOn(['batch_expiring', 'new_order'])).toBeNull();
      expect(findMany).not.toHaveBeenCalled();
      // Rows unreadable: no filter, the per-store gate decides.
      const broken = build({ rowsError: new Error('db') });
      expect(await broken.service.storesWithFlowsOn(['batch_expiring'])).toBeNull();
    });

    it('resolveFlow por clave y error ante una clave desconocida', async () => {
      const { service } = build();
      const flow = getNotificationFlow('cash_blind_close_email')!;
      const effective = await service.resolveFlow(STORE_ID, flow.key);
      expect(effective).toMatchObject({ flow_key: flow.key, enabled: true, email_enabled: true });
      await expect(service.resolveFlow(STORE_ID, 'no_existe')).rejects.toThrow('no_existe');
    });
  });

  describe('flujos a clientes (S1.6, S1.9, S1.13)', () => {
    const customerFlows = NOTIFICATION_FLOWS.filter((f) => f.audience === 'customer');
    const LOCKED = [
      'account_email_verification',
      'account_password_reset',
      'invoice_delivery',
      'service_reminder',
      'pqr_received',
      'pqr_response',
      'membership_access_credentials',
      'service_session_link',
    ];

    it('sin configuración cada flujo a clientes sale como hoy; WhatsApp lo sigue decidiendo su plantilla asignada', async () => {
      const { service } = build();
      for (const flow of customerFlows) {
        const effective = await service.resolveFlow(STORE_ID, flow.key);
        // A message Vendix never sent before the flows starts off (§7.2, D111).
        const on = flow.defaults.enabled;
        expect({ key: flow.key, ...effective }).toMatchObject({
          key: flow.key,
          audience: 'customer',
          enabled: on,
          email_enabled: on && flow.channels.email,
          whatsapp_enabled: on && flow.channels.whatsapp,
          needs_attention: false,
        });
      }
    });

    it('un flujo a clientes apagado no envía por ningún canal', async () => {
      const { service } = build({ rows: [{ flow_key: 'order_created', enabled: false }] });
      expect(await service.resolveFlow(STORE_ID, 'order_created')).toMatchObject({
        enabled: false,
        email_enabled: false,
        whatsapp_enabled: false,
      });
    });

    it.each(LOCKED)('%s: con candado no se apaga ni pierde el correo aunque exista una fila', async (flow_key) => {
      const { service } = build({ rows: [{ flow_key, enabled: false, email_enabled: false }] });
      expect(await service.resolveFlow(STORE_ID, flow_key)).toMatchObject({
        locked: true,
        enabled: true,
        email_enabled: true,
      });
    });

    it('los candados de cliente son exactamente los del plan (D8)', () => {
      expect(customerFlows.filter((f) => f.lock).map((f) => f.key).sort()).toEqual([...LOCKED].sort());
    });

    it('requiere atención: deja WhatsApp y conserva el correo', async () => {
      const { service } = build({ rows: [{ flow_key: 'order_created', needs_attention: true }] });
      expect(await service.resolveFlow(STORE_ID, 'order_created')).toMatchObject({
        enabled: true,
        email_enabled: true,
        whatsapp_enabled: false,
        needs_attention: true,
      });
    });

    it('expone el interruptor de WhatsApp tal como lo guardó la tienda', async () => {
      const { service } = build({
        rows: [
          { flow_key: 'order_paid', whatsapp_enabled: true },
          { flow_key: 'order_shipped', whatsapp_enabled: false },
        ],
      });
      expect((await service.resolveFlow(STORE_ID, 'order_paid')).whatsapp_switch).toBe(true);
      expect((await service.resolveFlow(STORE_ID, 'order_shipped')).whatsapp_switch).toBe(false);
      expect((await service.resolveFlow(STORE_ID, 'order_created')).whatsapp_switch).toBeNull();
    });

    it('WhatsApp apagado por la tienda no envía; el correo sigue', async () => {
      const { service } = build({ rows: [{ flow_key: 'order_paid', whatsapp_enabled: false }] });
      expect(await service.resolveFlow(STORE_ID, 'order_paid')).toMatchObject({
        email_enabled: true,
        whatsapp_enabled: false,
      });
    });

    it('los avisos al personal nunca usan WhatsApp', async () => {
      const { service } = build({ rows: [{ flow_key: 'new_order', whatsapp_enabled: true }] });
      expect((await service.resolveFlow(STORE_ID, 'new_order')).whatsapp_enabled).toBe(false);
    });
  });

  // «Asientos contables con error» offers no sound, so it never plays the store's.
  it('un aviso sin sonido en la pantalla no lleva el sonido de la tienda', async () => {
    const { service } = build({ settings: { notifications: { sound_id: SOUND } } });
    const effective = await service.resolveFlow(STORE_ID, 'accounting_entry_failures');
    expect(effective.in_app).toBe(true);
    expect(effective.sound_id).toBeNull();
    expect((await service.resolveFlow(STORE_ID, 'new_order')).sound_id).toBe(SOUND);
  });

  describe('lectura, caché y fallos', () => {
    it('cachea por tienda 60 s en Redis y lo reutiliza', async () => {
      const { service, redis, findMany } = build({ settings: { notifications: { sound_id: SOUND } } });
      await service.resolveEmission(STORE_ID, 'new_order');
      expect(redis.set).toHaveBeenCalledWith(
        `${NOTIFICATION_FLOWS_CACHE_PREFIX}${STORE_ID}`,
        expect.any(String),
        'EX',
        NOTIFICATION_FLOWS_CACHE_TTL_SECONDS,
      );
      const cached = redis.set.mock.calls[0][1] as string;

      const second = build({ cached });
      const effective = await second.service.resolveEmission(STORE_ID, 'new_order');
      expect(second.findMany).not.toHaveBeenCalled();
      expect(effective.sound_id).toBe(SOUND);
      expect(findMany).toHaveBeenCalledTimes(1);
    });

    it('invalidate borra la caché de la tienda', async () => {
      const { service, redis } = build();
      await service.invalidate(STORE_ID);
      expect(redis.del).toHaveBeenCalledWith(`${NOTIFICATION_FLOWS_CACHE_PREFIX}${STORE_ID}`);
    });

    // QUI-1196: guardar las Preferencias generales (sonido por defecto,
    // low_stock_alerts…) suelta la caché para que el próximo aviso lea lo nuevo.
    it('al guardarse los ajustes de la tienda suelta su caché', async () => {
      const { service, redis } = build();
      await service.onStoreSettingsUpdated({ store_id: STORE_ID });
      expect(redis.del).toHaveBeenCalledWith(`${NOTIFICATION_FLOWS_CACHE_PREFIX}${STORE_ID}`);
      expect(Reflect.getMetadata('EVENT_LISTENER_METADATA', service.onStoreSettingsUpdated)).toEqual([
        expect.objectContaining({ event: 'store_settings.updated' }),
      ]);
    });

    it('avisos simultáneos de una tienda con la caché vacía comparten una sola lectura', async () => {
      const { service, findMany, findFirst, redis } = build({ rows: [{ flow_key: 'new_order', enabled: false }] });
      const results = await Promise.all(
        Array.from({ length: 20 }, () => service.resolveEmission(STORE_ID, 'new_order')),
      );
      expect(results.every((r) => r.enabled === false)).toBe(true);
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(findFirst).toHaveBeenCalledTimes(1);
      expect(redis.get).toHaveBeenCalledTimes(1);
      // Once finished, the next notice reads again (cache first).
      await service.resolveEmission(STORE_ID, 'new_order');
      expect(redis.get).toHaveBeenCalledTimes(2);
    });

    it('un guardado durante una lectura en curso no deja compartir esa lectura vieja', async () => {
      const { service, findMany } = build();
      let release!: () => void;
      findMany.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve([]))));
      const stale = service.resolveEmission(STORE_ID, 'new_order');
      await new Promise((resolve) => setImmediate(resolve));
      await service.invalidate(STORE_ID);
      const fresh = service.resolveEmission(STORE_ID, 'new_order');
      release();
      await Promise.all([stale, fresh]);
      // The first read, the re-read of invalidate and a new read after it.
      expect(findMany).toHaveBeenCalledTimes(3);
    });

    it('una escritura masiva de ajustes (lazy) solo suelta la caché, sin leer la base en ese momento', async () => {
      const { service, redis, findMany } = build();
      await service.onStoreSettingsUpdated({ store_id: STORE_ID, lazy: true });
      expect(redis.del).toHaveBeenCalledWith(`${NOTIFICATION_FLOWS_CACHE_PREFIX}${STORE_ID}`);
      expect(findMany).not.toHaveBeenCalled();
    });

    it('Redis caído: lee la base y sigue', async () => {
      const { service, findMany } = build({
        redisGetError: new Error('ECONNREFUSED'),
        rows: [{ flow_key: 'new_order', enabled: false }],
      });
      expect((await service.resolveEmission(STORE_ID, 'new_order')).enabled).toBe(false);
      expect(findMany).toHaveBeenCalled();
    });

    // A read that raced the save cannot leave the old snapshot for 60 s.
    it('invalidate vuelve a soltar la caché poco después', async () => {
      jest.useFakeTimers();
      try {
        const { service, redis } = build();
        await service.invalidate(STORE_ID);
        expect(redis.del).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(NOTIFICATION_FLOWS_REINVALIDATE_MS);
        expect(redis.del).toHaveBeenCalledTimes(2);
        expect(redis.del).toHaveBeenLastCalledWith(`${NOTIFICATION_FLOWS_CACHE_PREFIX}${STORE_ID}`);
      } finally {
        jest.useRealTimers();
      }
    });

    // Saving and then losing the database never falls back to the defaults.
    it('invalidate relee la configuración: si la base falla después, sigue lo recién guardado', async () => {
      const { service, findMany } = build({ rows: [{ flow_key: 'new_order', enabled: true }] });
      expect((await service.resolveEmission(STORE_ID, 'new_order')).enabled).toBe(true);
      findMany.mockResolvedValueOnce([{ flow_key: 'new_order', enabled: false }]);
      await service.invalidate(STORE_ID);
      findMany.mockRejectedValueOnce(new Error('db down'));
      expect((await service.resolveEmission(STORE_ID, 'new_order')).enabled).toBe(false);
    });

    it('invalidate con la base caída conserva la última configuración leída', async () => {
      const { service, findMany } = build({ rows: [{ flow_key: 'new_order', enabled: false }] });
      expect((await service.resolveEmission(STORE_ID, 'new_order')).enabled).toBe(false);
      findMany.mockRejectedValue(new Error('db down'));
      await service.invalidate(STORE_ID);
      expect((await service.resolveEmission(STORE_ID, 'new_order')).enabled).toBe(false);
    });

    // A database failure never switches back on what the store switched off.
    it('base ilegible tras una lectura buena: sigue con la última configuración leída', async () => {
      const { service, findMany } = build({ rows: [{ flow_key: 'new_order', enabled: false }] });
      expect((await service.resolveEmission(STORE_ID, 'new_order')).enabled).toBe(false);
      findMany.mockRejectedValueOnce(new Error('db down'));
      expect((await service.resolveEmission(STORE_ID, 'new_order')).enabled).toBe(false);
    });

    // A worker that never read the store takes the last configuration any
    // process read (Redis, 30 days), not the catalog defaults.
    it('base ilegible en un proceso que nunca leyó la tienda: aplica la última configuración compartida', async () => {
      const first = build({ rows: [{ flow_key: 'new_order', enabled: false }] });
      await first.service.resolveEmission(STORE_ID, 'new_order');
      const shared = first.redis.set.mock.calls.find(
        (call) => call[0] === `${NOTIFICATION_FLOWS_LAST_GOOD_PREFIX}${STORE_ID}`,
      );
      expect(shared?.slice(2)).toEqual(['EX', NOTIFICATION_FLOWS_LAST_GOOD_TTL_SECONDS]);

      const fresh = build({ rowsError: new Error('db down') });
      fresh.redis.get.mockImplementation((key: string) =>
        Promise.resolve(key.startsWith(NOTIFICATION_FLOWS_LAST_GOOD_PREFIX) ? shared?.[1] : null),
      );
      expect((await fresh.service.resolveEmission(STORE_ID, 'new_order')).enabled).toBe(false);
      expect(fresh.redis.set).not.toHaveBeenCalled();
    });

    it('base ilegible: defaults del catálogo (nunca bloquea) y no cachea', async () => {
      const { service, redis } = build({ rowsError: new Error('db down') });
      const effective = await service.resolveEmission(STORE_ID, 'new_order');
      expect(effective).toMatchObject({ flow_key: 'new_order', enabled: true, in_app: true });
      expect(redis.set).not.toHaveBeenCalled();
    });

    // A store that switched low stock off must not start getting it while
    // the database is down: without its setting, a bound flow stays off.
    it('r20 H8: base ilegible sin copia previa: un flujo ligado a un ajuste queda apagado', async () => {
      const { service } = build({ rowsError: new Error('db down') });
      const bound = NOTIFICATION_FLOWS.find((f) => f.enabled_binding && f.lock === null)!;
      const effective = await service.resolveFlow(STORE_ID, bound.key);
      expect(effective).toMatchObject({ flow_key: bound.key, enabled: false, in_app: false });
    });
  });
});
