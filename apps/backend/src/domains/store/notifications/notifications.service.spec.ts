import { Logger } from '@nestjs/common';
// El despachador se inyecta como doble; no hace falta cargar su cadena de
// canales (push, correo SES) para probar este servicio.
jest.mock('./notification-dispatcher.service', () => ({ NotificationDispatcher: class {} }));

import { NotificationsService } from './notifications.service';
import { NotificationFlowPolicyService } from './flows/notification-flow-policy.service';
import { NOTIFICATION_FLOWS } from './flows/notification-flow-catalog';
import { RequestContextService } from '@common/context/request-context.service';
import { notification_type_enum } from '@prisma/client';

describe('NotificationsService — initDefaultSubscriptions', () => {
  function buildService() {
    const subscriptionsCreateMany = jest.fn().mockResolvedValue(undefined);
    const subscriptionsFindMany = jest.fn().mockResolvedValue([]);

    const prismaMock = {
      notifications: {},
      notification_subscriptions: {
        findMany: subscriptionsFindMany,
        createMany: subscriptionsCreateMany,
      },
    } as any;
    const globalPrismaMock = {} as any;
    const sseMock = { push: jest.fn() } as any;
    const pushMock = { sendToStore: jest.fn() } as any;
    const dispatcherMock = { notify: jest.fn() } as any;

    const service = new NotificationsService(
      prismaMock,
      globalPrismaMock,
      sseMock,
      pushMock,
      dispatcherMock,
      {} as any,
      {} as any,
    );

    return { service, subscriptionsFindMany, subscriptionsCreateMany };
  }

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 42 } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('inserts the two billing-warning types with in_app=true / email=false', async () => {
    const { service, subscriptionsFindMany, subscriptionsCreateMany } =
      buildService();
    subscriptionsFindMany.mockResolvedValueOnce([]);

    await service.initDefaultSubscriptions(7);

    expect(subscriptionsCreateMany).toHaveBeenCalledTimes(1);
    const rows = subscriptionsCreateMany.mock.calls[0][0].data;
    const noCredRow = rows.find(
      (r: any) => r.type === 'auto_renew_disabled_no_credential',
    );
    const chargeFailedRow = rows.find(
      (r: any) => r.type === 'auto_renew_charge_failed',
    );

    expect(noCredRow).toBeDefined();
    expect(noCredRow).toMatchObject({
      store_id: 42,
      user_id: 7,
      type: 'auto_renew_disabled_no_credential',
      in_app: true,
      email: false,
    });

    expect(chargeFailedRow).toBeDefined();
    expect(chargeFailedRow).toMatchObject({
      store_id: 42,
      user_id: 7,
      type: 'auto_renew_charge_failed',
      in_app: true,
      email: false,
    });

    // Sanity: types match the schema enum additions.
    expect(noCredRow.type).toBe(notification_type_enum.auto_renew_disabled_no_credential);
    expect(chargeFailedRow.type).toBe(notification_type_enum.auto_renew_charge_failed);
  });

  it('skips the billing-warning rows when the user already subscribed', async () => {
    const { service, subscriptionsFindMany, subscriptionsCreateMany } =
      buildService();
    // Pretend the user already has both rows persisted.
    subscriptionsFindMany.mockResolvedValueOnce([
      { type: 'auto_renew_disabled_no_credential' },
      { type: 'auto_renew_charge_failed' },
    ]);

    await service.initDefaultSubscriptions(7);

    // createMany still gets called (for any other missing types) but the
    // dedupe Set inside initDefaultSubscriptions must exclude both rows.
    if (subscriptionsCreateMany.mock.calls.length > 0) {
      const rows = subscriptionsCreateMany.mock.calls[0][0].data;
      const types = rows.map((r: any) => r.type);
      expect(types).not.toContain('auto_renew_disabled_no_credential');
      expect(types).not.toContain('auto_renew_charge_failed');
    }
  });
});

describe('NotificationsService — QUI-854 multi-tenant fail-closed', () => {
  function buildService(context: any) {
    const queryRawUnsafe = jest.fn().mockResolvedValue([]);
    const executeRawUnsafe = jest.fn().mockResolvedValue(0);

    const prismaMock = {
      notifications: {
        findFirst: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      notification_subscriptions: {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn(),
      },
      $queryRawUnsafe: queryRawUnsafe,
      $executeRawUnsafe: executeRawUnsafe,
    } as any;
    const globalPrismaMock = {} as any;
    const sseMock = { push: jest.fn() } as any;
    const pushMock = { sendToStore: jest.fn() } as any;
    const dispatcherMock = { notify: jest.fn() } as any;

    const service = new NotificationsService(
      prismaMock,
      globalPrismaMock,
      sseMock,
      pushMock,
      dispatcherMock,
      {} as any,
      {} as any,
    );

    return { service, prismaMock, queryRawUnsafe, executeRawUnsafe };
  }

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(null as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('findAll returns empty on missing store_id (fail-closed)', async () => {
    const { service, queryRawUnsafe } = buildService(null);
    jest
      .spyOn(RequestContextService, 'getStoreId')
      .mockReturnValue(undefined);

    const result = await service.findAll(7, {} as any);

    expect(result.data).toEqual([]);
    expect(result.unread_count).toBe(0);
    expect(queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('findAll with store_id forces n.store_id filter always', async () => {
    const { service, queryRawUnsafe } = buildService(null);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(42);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 42, app_type: 'STORE_ADMIN' } as any);

    await service.findAll(7, {} as any);

    const sql = queryRawUnsafe.mock.calls[0][0] as string;
    expect(sql).toContain('n.store_id = $1');
    expect(queryRawUnsafe.mock.calls[0][1]).toBe(42);
  });

  it('customer (STORE_ECOMMERCE) cannot see store broadcasts — only self-targeted', async () => {
    const { service, queryRawUnsafe } = buildService(null);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(42);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({
        store_id: 42,
        user_id: 7,
        app_type: 'STORE_ECOMMERCE',
      } as any);

    await service.findAll(7, {} as any);

    const sql = queryRawUnsafe.mock.calls[0][0] as string;
    // No broadcast branch (n.data IS NULL targets) for customers.
    expect(sql).not.toContain(`'target_user_id' IS NULL`);
    expect(sql).toContain(`(n.data->>'target_user_id')::int`);
    // And no "OR" broadcast alternative.
    expect(sql).not.toMatch(/OR \(n\.data->>'target_user_id'\)::int/);
  });

  it('cuenta total y sin leer en una sola consulta, sin mezclar lo de otra persona (QUI-1439)', async () => {
    const { service, queryRawUnsafe } = buildService(null);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(42);
    const context = jest.spyOn(RequestContextService, 'getContext');
    queryRawUnsafe.mockImplementation(async (sql: string) =>
      sql.includes('COUNT') ? [{ total: 9, unread: 4 }] : [],
    );

    context.mockReturnValue({ store_id: 42, app_type: 'STORE_ADMIN' } as any);
    const result = await service.findAll(7, { type: 'new_order' } as any);
    expect(result).toMatchObject({ unread_count: 4, meta: { total: 9 } });
    expect(queryRawUnsafe).toHaveBeenCalledTimes(2);
    const [staff, ...params] = queryRawUnsafe.mock.calls[1];
    expect(params).toEqual([42, 'new_order', 7]);
    expect(staff.match(/n\.store_id = \$1/g)).toHaveLength(2);
    expect(staff.match(/n\.type = \$2/g)).toHaveLength(2);
    expect(staff).toContain(`(n.data->>'target_user_id') IS NULL`);
    expect(staff).toContain(`(n.data->>'target_user_id') = ($3::int)::text`);

    // El cliente de la tienda en línea solo cuenta lo dirigido a él.
    context.mockReturnValue({ store_id: 42, app_type: 'STORE_ECOMMERCE' } as any);
    await service.getUnreadCount(7);
    const [customer, ...own] = queryRawUnsafe.mock.calls[2];
    expect(own).toEqual([42, 7]);
    expect(customer).not.toContain('IS NULL');
    expect(customer).toContain(`(n.data->>'target_user_id') = ($2::int)::text`);
  });

  it('markAllRead without store_id touches nothing (fail-closed)', async () => {
    const { service, executeRawUnsafe } = buildService(null);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(undefined);

    const result = await service.markAllRead();

    expect(result.count).toBe(0);
    expect(executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('markAllRead scopes by store and (customer) by target user', async () => {
    const { service, executeRawUnsafe } = buildService(null);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(42);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({
        store_id: 42,
        user_id: 7,
        app_type: 'STORE_ECOMMERCE',
      } as any);

    await service.markAllRead();

    const sql = executeRawUnsafe.mock.calls[0][0] as string;
    expect(sql).toContain('n.store_id = $1');
    expect(sql).toContain(`(n.data->>'target_user_id')::int = $2`);
    expect(executeRawUnsafe.mock.calls[0][1]).toBe(42);
    expect(executeRawUnsafe.mock.calls[0][2]).toBe(7);
  });
});

describe('NotificationsService — sendToUser delega en NotificationDispatcher', () => {
  function buildService(notifyResult: unknown) {
    const notify = jest.fn().mockResolvedValue(notifyResult);
    const service = new NotificationsService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { notify } as any,
      {} as any,
      {} as any,
    );
    return { service, notify };
  }

  it('pasa tienda, usuario, tipo y contenido; acepta clientes de la tienda (puente legado)', async () => {
    const notification = { id: 9 } as any;
    const { service, notify } = buildService([
      { user_id: 5, status: 'delivered', notification, push: true, email: 'off' },
    ]);

    const result = await service.sendToUser(
      42,
      5,
      'crm_task_assigned' as notification_type_enum,
      'Tarea asignada',
      'Llamar a Ana',
      { url: '/admin/customers/tasks' },
    );

    expect(notify).toHaveBeenCalledWith({
      store_id: 42,
      user_ids: [5],
      type: 'crm_task_assigned',
      title: 'Tarea asignada',
      body: 'Llamar a Ana',
      data: { url: '/admin/customers/tasks' },
      allow_store_customers: true,
    });
    expect(result).toBe(notification);
  });

  it('devuelve null cuando el destinatario se descartó', async () => {
    const { service } = buildService([
      { user_id: 5, status: 'skipped', reason: 'not_store_member', notification: null, push: false, email: null },
    ]);
    await expect(
      service.sendToUser(42, 5, 'crm_task_due' as notification_type_enum, 't', 'b'),
    ).resolves.toBeNull();
  });

  it('con copias configuradas responde el resultado del destinatario, no el de una copia', async () => {
    const copy = { user_id: 8, status: 'delivered', notification: { id: 1 }, push: true, email: null };
    const owner = { user_id: 5, status: 'skipped', reason: 'flow_disabled', notification: null, push: false, email: null };
    const { service } = buildService([copy, owner]);
    await expect(service.sendToUserDetailed(42, 5, 'reminder_due', 't', 'b')).resolves.toEqual(owner);
    await expect(service.sendToUser(42, 5, 'reminder_due' as notification_type_enum, 't', 'b')).resolves.toBeNull();
  });

  it('sendToUserDetailed expone el motivo del descarte (no es miembro de la tienda)', async () => {
    const skipped = { user_id: 5, status: 'skipped', reason: 'not_store_member', notification: null, push: false, email: null };
    const { service } = buildService([skipped]);
    await expect(
      service.sendToUserDetailed(42, 5, 'reminder_due', 't', 'b'),
    ).resolves.toEqual(skipped);
  });
});

describe('NotificationsService — createAndBroadcast respeta el flujo de la tienda (QUI-1196)', () => {
  const STORE_ID = 42;
  const SOUND = '3f1b2c4d-0000-4000-8000-000000000001';
  const OTHER_SOUND = '3f1b2c4d-0000-4000-8000-000000000002';
  const CREATED_AT = new Date('2026-12-08T15:00:00Z');

  function buildService(opts: { rows?: Record<string, unknown>[]; settings?: unknown; flowsError?: Error } = {}) {
    const create = jest
      .fn()
      .mockImplementation(({ data }) => Promise.resolve({ id: 501, ...data, created_at: CREATED_AT }));
    const globalPrisma = {
      notifications: { create },
      store_notification_flows: {
        findMany: jest.fn().mockImplementation(async () => {
          if (opts.flowsError) throw opts.flowsError;
          return (opts.rows ?? []).map((r) => ({
            enabled: null,
            in_app: null,
            sound: null,
            email_enabled: null,
            recipients: null,
            ...r,
          }));
        }),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: opts.settings ?? { notifications: { sound_id: SOUND } },
        }),
      },
    } as any;
    const redis = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue('OK'),
      del: jest.fn(),
    } as any;
    const policy = new NotificationFlowPolicyService(globalPrisma, redis);
    const sse = { push: jest.fn() } as any;
    const push = { sendToStore: jest.fn().mockResolvedValue(undefined) } as any;
    // Every person named is active staff unless a test says otherwise.
    const notify = jest.fn().mockImplementation(({ user_ids }: { user_ids: number[] }) =>
      Promise.resolve(
        user_ids.map((user_id) => ({ user_id, status: 'delivered', notification: null, push: false, email: null })),
      ),
    );
    const queueBroadcastEmail = jest.fn().mockResolvedValue(1);
    const userIdsByRoles = jest.fn().mockResolvedValue([]);
    const adminUserIds = jest.fn().mockResolvedValue([]);
    const service = new NotificationsService(
      {} as any,
      globalPrisma,
      sse,
      push,
      { notify, queueBroadcastEmail } as any,
      policy,
      { userIdsByRoles, adminUserIds } as any,
    );
    return { service, create, sse, push, notify, queueBroadcastEmail, userIdsByRoles, adminUserIds };
  }

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  // Tipos representativos: difundido simple, con setting enlazado, variantes,
  // candado y con correo aparte.
  const REPRESENTATIVE: Array<[string, Record<string, unknown> | undefined]> = [
    ['new_order', { order_id: 1, order_number: 'ORD-1' }],
    ['low_stock', { product_id: 3 }],
    ['payment_received', { order_id: 1, flow_variant: 'receipt_submitted' }],
    ['payment_received', { order_id: 1, flow_variant: 'late_payment' }],
    ['booking_attending', { booking_id: 4, kind: 'double_booking', flow_variant: 'double_booking' }],
    ['workflow_task', { kind: 'workflow_ai_quota', flow_variant: 'usage_alert' }],
    ['auto_renew_charge_failed', { subscription_id: 8 }],
    ['fiscal_scope_changed', { organization_id: 2 }],
    ['table_call_waiter', undefined],
  ];

  it('si la configuración nunca se pudo leer, el SSE va sin sonido del flujo y el navegador usa el de la tienda', async () => {
    const { service, sse } = buildService({ flowsError: new Error('db down') });
    await service.createAndBroadcast(9001, 'new_order', 'T', 'B', { order_id: 1 });
    expect(sse.push).toHaveBeenCalledTimes(1);
    expect(sse.push.mock.calls[0][1]).not.toHaveProperty('sound');
  });

  it('un tipo fuera del catálogo es un aviso nuevo: nace apagado y no sale (D149)', async () => {
    const { service, create, sse, push, queueBroadcastEmail } = buildService();
    expect(await service.createAndBroadcast(STORE_ID, 'tipo_fuera_del_catalogo', 'T', 'B', { any: 1 })).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(sse.push).not.toHaveBeenCalled();
    expect(push.sendToStore).not.toHaveBeenCalled();
    expect(queueBroadcastEmail).not.toHaveBeenCalled();
  });

  it.each(REPRESENTATIVE)(
    'sin configuración, %s sale idéntico a hoy: fila, SSE a la tienda y push, sin correo',
    async (type, data) => {
      const { service, create, sse, push, notify, queueBroadcastEmail } = buildService();
      const result = await service.createAndBroadcast(STORE_ID, type, 'Título', 'Cuerpo', data);

      expect(create).toHaveBeenCalledWith({
        data: { store_id: STORE_ID, type, title: 'Título', body: 'Cuerpo', data },
      });
      expect(sse.push).toHaveBeenCalledWith(STORE_ID, {
        id: 501,
        type,
        title: 'Título',
        body: 'Cuerpo',
        data,
        created_at: CREATED_AT.toISOString(),
        // Sin configuración suena el sonido de la tienda, como hoy.
        sound: { id: SOUND },
      });
      expect(push.sendToStore).toHaveBeenCalledWith(STORE_ID, type, 'Título', 'Cuerpo', data);
      expect(notify).not.toHaveBeenCalled();
      expect(queueBroadcastEmail).not.toHaveBeenCalled();
      expect(result).toMatchObject({ id: 501 });
    },
  );

  it('sin configuración ninguna emisión del catálogo encola correo a toda la tienda (S1.15)', async () => {
    for (const flow of NOTIFICATION_FLOWS) {
      for (const match of flow.match) {
        const { service, create, queueBroadcastEmail } = buildService();
        const data = match.variant ? { flow_variant: match.variant } : { url: '/admin' };
        await service.createAndBroadcast(STORE_ID, match.type, 'T', 'B', data);
        // A notice added by QUI-1196 starts off: nothing until the store turns
        // it on (D111). A flow without a bell (email_only) never writes one.
        const bell = flow.defaults.enabled && flow.delivery !== 'email_only' ? 1 : 0;
        expect([flow.key, match.type, create.mock.calls.length, queueBroadcastEmail.mock.calls.length])
          .toEqual([flow.key, match.type, bell, 0]);
      }
    }
  });

  it('un tipo con correo por persona nunca se manda por correo a toda la tienda, aunque su correo esté encendido', async () => {
    const { service, create, sse, queueBroadcastEmail } = buildService({
      rows: [{ flow_key: 'crm_task_assigned', email_enabled: true }],
    });
    await service.createAndBroadcast(STORE_ID, 'crm_task_assigned', 'T', 'B', {});
    expect(create).toHaveBeenCalledTimes(1);
    expect(sse.push).toHaveBeenCalledTimes(1);
    expect(queueBroadcastEmail).not.toHaveBeenCalled();
  });

  it('tipo con correo por persona y campana apagada: nada a toda la tienda', async () => {
    const { service, create, queueBroadcastEmail } = buildService({
      rows: [{ flow_key: 'crm_task_assigned', in_app: false, email_enabled: true }],
    });
    expect(await service.createAndBroadcast(STORE_ID, 'crm_task_assigned', 'T', 'B', {})).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(queueBroadcastEmail).not.toHaveBeenCalled();
  });

  it.each([
    ['sonido propio del flujo', { sound: OTHER_SOUND }, undefined, OTHER_SOUND],
    ['«Sin sonido» en el flujo', { sound: 'none' }, undefined, null],
    ['«Por defecto» en el flujo', { sound: 'default' }, undefined, SOUND],
    ['tienda sin sonido elegido (hoy no suena)', {}, { notifications: {} }, null],
  ])('SSE con el sonido efectivo: %s (S1.4)', async (_label, row, settings, expected) => {
    const { service, sse, create } = buildService({
      rows: [{ flow_key: 'new_order', ...row }],
      settings,
    });
    await service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', { order_id: 1 });
    expect(sse.push).toHaveBeenCalledWith(
      STORE_ID,
      expect.objectContaining({ id: 501, sound: { id: expected } }),
    );
    expect(create.mock.calls[0][0].data.data).toEqual({ order_id: 1 });
  });

  it('correo del flujo encendido: campana como hoy y correo encolado para el personal (S1.3)', async () => {
    const { service, create, sse, queueBroadcastEmail } = buildService({
      rows: [{ flow_key: 'new_order', email_enabled: true }],
    });
    const data = { order_id: 1 };
    const result = await service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', data);

    expect(create).toHaveBeenCalledTimes(1);
    expect(sse.push).toHaveBeenCalledTimes(1);
    expect(queueBroadcastEmail).toHaveBeenCalledWith({
      store_id: STORE_ID,
      type: 'new_order',
      title: 'T',
      body: 'B',
      data,
      flow_key: 'new_order',
      notification: result,
    });
    expect(result).toMatchObject({ id: 501 });
  });

  it('campana apagada con correo encendido: sin fila ni SSE ni push, pero sale el correo', async () => {
    const { service, create, sse, push, queueBroadcastEmail } = buildService({
      rows: [{ flow_key: 'new_order', in_app: false, email_enabled: true }],
    });
    expect(await service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', {})).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(sse.push).not.toHaveBeenCalled();
    expect(push.sendToStore).not.toHaveBeenCalled();
    expect(queueBroadcastEmail).toHaveBeenCalledWith(
      expect.objectContaining({ flow_key: 'new_order', notification: null }),
    );
  });

  it('flujo apagado con correo encendido: ni campana ni correo (S1.5)', async () => {
    const { service, create, queueBroadcastEmail } = buildService({
      rows: [{ flow_key: 'new_order', enabled: false, email_enabled: true }],
    });
    expect(await service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', {})).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(queueBroadcastEmail).not.toHaveBeenCalled();
  });

  it('flujo cuyo emisor envía su propio correo: el hub no lo encola aunque esté encendido', async () => {
    const { service, create, queueBroadcastEmail } = buildService({
      rows: [{ flow_key: 'fiscal_scope_changed', email_enabled: true }],
    });
    await service.createAndBroadcast(STORE_ID, 'fiscal_scope_changed', 'T', 'B', {});
    expect(create).toHaveBeenCalledTimes(1);
    expect(queueBroadcastEmail).not.toHaveBeenCalled();
  });

  it('flujo apagado: ni fila, ni SSE, ni push (S1.5)', async () => {
    const { service, create, sse, push } = buildService({
      rows: [{ flow_key: 'new_order', enabled: false }],
    });
    expect(await service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', {})).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(sse.push).not.toHaveBeenCalled();
    expect(push.sendToStore).not.toHaveBeenCalled();
  });

  it('campana apagada: ni fila, ni SSE, ni push', async () => {
    const { service, create, sse, push } = buildService({
      rows: [{ flow_key: 'payment_receipt_submitted', in_app: false }],
    });
    const result = await service.createAndBroadcast(STORE_ID, 'payment_received', 'T', 'B', {
      flow_variant: 'receipt_submitted',
    });
    expect(result).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(sse.push).not.toHaveBeenCalled();
    expect(push.sendToStore).not.toHaveBeenCalled();
  });

  it('apagar una variante no apaga el flujo base del mismo tipo', async () => {
    const { service, create } = buildService({
      rows: [{ flow_key: 'payment_receipt_submitted', enabled: false }],
    });
    await service.createAndBroadcast(STORE_ID, 'payment_received', 'T', 'B', { order_id: 1 });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('low_stock_alerts=false en settings apaga el aviso de stock bajo', async () => {
    const { service, create } = buildService({
      settings: { notifications: { low_stock_alerts: false } },
    });
    expect(await service.createAndBroadcast(STORE_ID, 'low_stock', 'T', 'B', {})).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('un aviso crítico con candado sale aunque haya una fila que lo apague (S1.13)', async () => {
    const { service, create } = buildService({
      rows: [{ flow_key: 'auto_renew_charge_failed', enabled: false, in_app: false }],
    });
    await service.createAndBroadcast(STORE_ID, 'auto_renew_charge_failed', 'T', 'B', {});
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('destinatarios elegidos: va solo a ellos por el despachador, no a toda la tienda', async () => {
    const { service, create, sse, push, notify, userIdsByRoles } = buildService({
      rows: [{ flow_key: 'new_order', recipients: { role_ids: [3], user_ids: [9, 11] } }],
    });
    userIdsByRoles.mockResolvedValue([11, 12]);
    const bell = { id: 77 };
    notify.mockResolvedValue([
      { user_id: 11, status: 'delivered', notification: bell, push: true, email: 'not_supported' },
    ]);

    const data = { order_id: 1 };
    const result = await service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', data);

    expect(userIdsByRoles).toHaveBeenCalledWith(STORE_ID, [3]);
    expect(notify).toHaveBeenCalledWith({
      store_id: STORE_ID,
      user_ids: [11, 12, 9, 11],
      type: 'new_order',
      title: 'T',
      body: 'B',
      data,
      // The flow already resolved travels along: read once per notice.
      flow: expect.objectContaining({ flow_key: 'new_order', recipients: { role_ids: [3], user_ids: [9, 11] } }),
    });
    expect(create).not.toHaveBeenCalled();
    expect(sse.push).not.toHaveBeenCalled();
    expect(push.sendToStore).not.toHaveBeenCalled();
    expect(result).toBe(bell);
  });

  it('un flujo ya resuelto por quien llama no se vuelve a leer', async () => {
    const { service, notify } = buildService();
    const flow = {
      flow_key: 'new_order',
      audience: 'admin',
      locked: false,
      enabled: true,
      in_app: true,
      email_enabled: false,
      hub_email: false,
      whatsapp_enabled: false,
      needs_attention: false,
      whatsapp_switch: null,
      sound_id: null,
      recipients: { role_ids: [], user_ids: [9] },
    } as const;
    const resolve = jest.spyOn(NotificationFlowPolicyService.prototype, 'resolveEmission');
    await service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', {}, { flow: flow as never });
    expect(resolve).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ user_ids: [9], flow }));
  });

  // A flow without a bell (email_only) with a lock must not write one: the
  // lock keeps it on, but there is nothing to show in the bell.
  it('flujo solo de correo con candado y correo apagado: no escribe campana ni encola correo', async () => {
    const { service, create, sse, push, queueBroadcastEmail, notify } = buildService();
    const result = await service.createAndBroadcast(STORE_ID, 'subscription_suspended', 'T', 'B', {}, {
      dedupe_key: 'subscription_suspended:1:2026-12',
    });
    expect(result).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(sse.push).not.toHaveBeenCalled();
    expect(push.sendToStore).not.toHaveBeenCalled();
    expect(queueBroadcastEmail).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('flujo solo de correo con candado y correo encendido: solo encola el correo', async () => {
    const { service, create, sse, queueBroadcastEmail } = buildService({
      rows: [{ flow_key: 'subscription_suspended', email_enabled: true }],
    });
    const result = await service.createAndBroadcast(STORE_ID, 'subscription_suspended', 'T', 'B', {}, {
      dedupe_key: 'subscription_suspended:1:2026-12',
    });
    expect(result).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(sse.push).not.toHaveBeenCalled();
    expect(queueBroadcastEmail).toHaveBeenCalledWith(
      expect.objectContaining({ flow_key: 'subscription_suspended', notification: null }),
    );
  });

  // QUI-1196: sin fila de campana, la clave estable del emisor es lo que
  // impide que un job vuelva a mandar el mismo correo en cada corrida.
  it('campana apagada y clave estable del emisor: el correo se encola con esa clave', async () => {
    const { service, create, queueBroadcastEmail } = buildService({
      rows: [{ flow_key: 'membership_expiring', in_app: false, email_enabled: true }],
    });
    const data = { membership_id: 5, period_end: '2026-12-10T00:00:00.000Z' };
    await service.createAndBroadcast(STORE_ID, 'membership_expiring', 'T', 'B', data, {
      dedupe_key: 'membership_expiring:5:2026-12-10T00:00:00.000Z',
    });
    expect(create).not.toHaveBeenCalled();
    expect(queueBroadcastEmail).toHaveBeenCalledWith({
      store_id: STORE_ID,
      type: 'membership_expiring',
      title: 'T',
      body: 'B',
      data,
      flow_key: 'membership_expiring',
      notification: null,
      dedupe_key: 'membership_expiring:5:2026-12-10T00:00:00.000Z',
    });
  });

  it('destinatarios elegidos y clave estable del emisor: el despachador la recibe', async () => {
    const { service, notify, userIdsByRoles } = buildService({
      rows: [{ flow_key: 'new_order', in_app: false, email_enabled: true, recipients: { role_ids: [], user_ids: [9] } }],
    });
    userIdsByRoles.mockResolvedValue([]);
    await service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', { order_id: 1 }, { dedupe_key: 'k:1' });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ user_ids: [9], dedupe_key: 'k:1' }));
  });

  it('clave estable con campana y correo: si el correo no se encola no escribe la campana, para que el job lo reintente (S8.7)', async () => {
    const { service, create, queueBroadcastEmail } = buildService({
      rows: [{ flow_key: 'membership_expiring', email_enabled: true }],
    });
    const options = { dedupe_key: 'membership_expiring:5:2026-12-10T00:00:00.000Z' };
    queueBroadcastEmail.mockRejectedValueOnce(new Error('db down'));
    expect(await service.createAndBroadcast(STORE_ID, 'membership_expiring', 'T', 'B', {}, options)).toBeNull();
    expect(create).not.toHaveBeenCalled();

    // Next run: the e-mail (same key) first, then the bell row.
    const result = await service.createAndBroadcast(STORE_ID, 'membership_expiring', 'T', 'B', {}, options);
    expect(result).toMatchObject({ id: 501 });
    expect(queueBroadcastEmail).toHaveBeenLastCalledWith(
      expect.objectContaining({ notification: null, dedupe_key: options.dedupe_key }),
    );
    expect(queueBroadcastEmail.mock.invocationCallOrder[1]).toBeLessThan(create.mock.invocationCallOrder[0]);
  });

  it('rethrow: un fallo de escritura se lanza en vez de devolver null, para que el job libere su reserva', async () => {
    const { service, create } = buildService({ rows: [] });
    create.mockRejectedValueOnce(new Error('db down'));
    const error = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    await expect(
      service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', {}, { rethrow: true }),
    ).rejects.toThrow('db down');
    // Without the option the caller keeps getting null.
    create.mockRejectedValueOnce(new Error('db down'));
    expect(await service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', {})).toBeNull();
    error.mockRestore();
  });

  // A role left without people must not swallow the notice.
  it('destinatarios elegidos sin nadie activo: el aviso va a los administradores, no a toda la tienda', async () => {
    const { service, create, notify, userIdsByRoles, adminUserIds } = buildService({
      rows: [{ flow_key: 'new_order', recipients: { role_ids: [3], user_ids: [] } }],
    });
    userIdsByRoles.mockResolvedValue([]);
    adminUserIds.mockResolvedValue([1]);
    notify.mockResolvedValue([
      { user_id: 1, status: 'delivered', notification: { id: 777 }, push: true, email: null },
    ]);
    const result = await service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', { order_id: 1 });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ user_ids: [1], type: 'new_order' }));
    expect(create).not.toHaveBeenCalled();
    expect(result).toEqual({ id: 777 });
  });

  it('destinatarios elegidos y administradores sin nadie activo: el aviso va a toda la tienda', async () => {
    const { service, create, sse, notify, userIdsByRoles } = buildService({
      rows: [{ flow_key: 'new_order', recipients: { role_ids: [3], user_ids: [9] } }],
    });
    userIdsByRoles.mockResolvedValue([]);
    notify.mockResolvedValue([
      { user_id: 9, status: 'skipped', reason: 'not_store_member', notification: null, push: false, email: null },
    ]);
    const result = await service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', { order_id: 1 });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({
      data: { store_id: STORE_ID, type: 'new_order', title: 'T', body: 'B', data: { order_id: 1 } },
    });
    expect(sse.push).toHaveBeenCalledWith(STORE_ID, expect.objectContaining({ id: 501, sound: { id: SOUND } }));
    expect(result).toEqual(expect.objectContaining({ id: 501 }));
  });

  it('r20 H3: si los roles elegidos no se pueden leer, el aviso va a los administradores', async () => {
    const { service, create, notify, userIdsByRoles, adminUserIds } = buildService({
      rows: [{ flow_key: 'new_order', recipients: { role_ids: [3], user_ids: [9] } }],
    });
    userIdsByRoles.mockRejectedValue(new Error('db down'));
    adminUserIds.mockResolvedValue([1]);
    notify.mockResolvedValue([
      { user_id: 1, status: 'delivered', notification: { id: 778 }, push: true, email: null },
    ]);
    const result = await service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', { order_id: 1 });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ user_ids: [1] }));
    expect(create).not.toHaveBeenCalled();
    expect(result).toEqual({ id: 778 });
  });

  it('r20 H3: si tampoco se leen los administradores, el aviso va a toda la tienda', async () => {
    const { service, create, notify, userIdsByRoles, adminUserIds } = buildService({
      rows: [{ flow_key: 'new_order', recipients: { role_ids: [3], user_ids: [] } }],
    });
    userIdsByRoles.mockRejectedValue(new Error('db down'));
    adminUserIds.mockRejectedValue(new Error('db down'));
    const result = await service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', { order_id: 1 });
    expect(notify).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith({
      data: { store_id: STORE_ID, type: 'new_order', title: 'T', body: 'B', data: { order_id: 1 } },
    });
    expect(result).toEqual(expect.objectContaining({ id: 501 }));
  });

  it('destinatarios elegidos que resuelven a una lista vacía: no llama al despachador y difunde', async () => {
    const { service, create, notify } = buildService({
      rows: [{ flow_key: 'new_order', recipients: { role_ids: [3], user_ids: [] } }],
    });
    await service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', { order_id: 1 });
    expect(notify).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });

  // «Requiere atención» goes to the administrators.
  describe('createForStoreAdmins', () => {
    // The notice is new: it starts off (D134); these stores switched it on.
    const ON = [{ flow_key: 'notification_flow_attention', enabled: true }];

    it('va a los administradores activos por el despachador', async () => {
      const { service, create, notify, adminUserIds } = buildService({ rows: ON });
      adminUserIds.mockResolvedValue([4, 5]);
      await service.createForStoreAdmins(STORE_ID, 'notification_flow_attention', 'T', 'B', { reason: 'x' });
      expect(adminUserIds).toHaveBeenCalledWith(STORE_ID);
      expect(notify).toHaveBeenCalledWith({
        store_id: STORE_ID,
        user_ids: [4, 5],
        type: 'notification_flow_attention',
        title: 'T',
        body: 'B',
        data: { reason: 'x' },
        flow: expect.objectContaining({ flow_key: 'notification_flow_attention', enabled: true }),
      });
      expect(create).not.toHaveBeenCalled();
    });

    it('sin administradores activos: no se pierde, va a toda la tienda', async () => {
      const { service, create, notify, adminUserIds } = buildService({ rows: ON });
      adminUserIds.mockResolvedValue([]);
      await service.createForStoreAdmins(STORE_ID, 'notification_flow_attention', 'T', 'B', {});
      expect(notify).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledTimes(1);
    });

    it('r11 H13: flujo apagado: no busca administradores, no difunde y no culpa a la falta de administradores', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service, create, notify, adminUserIds } = buildService();
      await expect(
        service.createForStoreAdmins(STORE_ID, 'notification_flow_attention', 'T', 'B', {}),
      ).resolves.toBeNull();
      expect(adminUserIds).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it('nunca lanza: si falla la fila devuelve null', async () => {
    const { service, create } = buildService();
    create.mockRejectedValue(new Error('db down'));
    await expect(service.createAndBroadcast(STORE_ID, 'new_order', 'T', 'B', {})).resolves.toBeNull();
  });

  // The tables floor plan reads the waiter call and the table payment
  // state from the store stream, whatever the notice flow says.
  describe('señal del plano de mesas', () => {
    const CALL = { table_id: 8, table_name: 'M8' };
    const floorSignals = (sse: { push: jest.Mock }) =>
      sse.push.mock.calls.filter(([, payload]) => payload.floor_signal === true);

    it('sin configuración: un solo evento, el de la campana, sin señal aparte', async () => {
      const { service, sse, create } = buildService();
      await service.createAndBroadcast(STORE_ID, 'table_call_waiter', 'Llamado', 'Mesa M8', CALL);
      expect(create).toHaveBeenCalledTimes(1);
      expect(sse.push).toHaveBeenCalledTimes(1);
      expect(floorSignals(sse)).toHaveLength(0);
    });

    it.each([
      ['flujo apagado', { flow_key: 'table_call_waiter', enabled: false }],
      ['campana apagada', { flow_key: 'table_call_waiter', in_app: false }],
      ['destinatarios elegidos', { flow_key: 'table_call_waiter', recipients: { role_ids: [], user_ids: [9] } }],
    ])('%s: el plano recibe la señal sin campana, sonido ni push', async (_label, row) => {
      const { service, sse, create, push } = buildService({ rows: [row] });
      await service.createAndBroadcast(STORE_ID, 'table_call_waiter', 'Llamado', 'Mesa M8', CALL);
      expect(create).not.toHaveBeenCalled();
      expect(push.sendToStore).not.toHaveBeenCalled();
      expect(floorSignals(sse)).toEqual([
        [
          STORE_ID,
          expect.objectContaining({ id: 0, type: 'table_call_waiter', data: CALL, floor_signal: true }),
        ],
      ]);
      expect(floorSignals(sse)[0][1].sound).toBeUndefined();
    });

    it('r11 H13: destinatarios elegidos que ya no existen: va a toda la tienda con un solo evento para el plano', async () => {
      const { service, sse, create } = buildService({
        rows: [{ flow_key: 'table_call_waiter', recipients: { role_ids: [77], user_ids: [] } }],
      });
      await service.createAndBroadcast(STORE_ID, 'table_call_waiter', 'Llamado', 'Mesa M8', CALL);
      expect(create).toHaveBeenCalledTimes(1);
      expect(sse.push).toHaveBeenCalledTimes(1);
      expect(floorSignals(sse)).toHaveLength(0);
    });

    it('un aviso que no es del plano no manda señal con el flujo apagado', async () => {
      const { service, sse } = buildService({ rows: [{ flow_key: 'new_order', enabled: false }] });
      await service.createAndBroadcast(STORE_ID, 'new_order', 'Nueva orden', 'ORD-1', { order_id: 1 });
      expect(sse.push).not.toHaveBeenCalled();
    });
  });
});
