// El correo real no participa: se inyecta un doble. Evita cargar el
// proveedor SES (nodemailer) solo por importar el tipo.
jest.mock('./notification-email.service', () => ({ NotificationEmailService: class {} }));

import { BROADCAST_TARGETS_TTL_MS, NotificationDispatcher, NotifyInput } from './notification-dispatcher.service';
import { NotificationRecipient } from './notification-recipients.service';
import { NotificationChannelFlags } from './notification-catalog';
import type { EffectiveNotificationFlow } from './flows/notification-flow-policy.service';

const STORE_ID = 10;

function staff(user_id: number, email: string | null = `u${user_id}@tienda.co`): NotificationRecipient {
  return { user_id, kind: 'staff', email, first_name: `U${user_id}` };
}

function build(opts: {
  recipients?: NotificationRecipient[];
  prefs?: Record<number, NotificationChannelFlags>;
  storeEmail?: boolean | Error;
  createManyCount?: number;
  createNotification?: jest.Mock;
  flow?: Partial<EffectiveNotificationFlow>;
  roleUsers?: number[] | Error;
  /** En su horario sin molestar o en pausa (QUI-1395). */
  silent?: number[];
} = {}) {
  let nextId = 100;
  const notificationsCreate =
    opts.createNotification ??
    jest.fn().mockImplementation(({ data }) =>
      Promise.resolve({ id: nextId++, ...data, created_at: new Date('2026-12-28T10:00:00Z') }),
    );
  const deliveriesCreateMany = jest
    .fn()
    .mockResolvedValue({ count: opts.createManyCount ?? 1 });
  const prisma = {
    notifications: { create: notificationsCreate },
    notification_deliveries: { createMany: deliveriesCreateMany },
  } as any;
  const sse = { pushToUser: jest.fn() } as any;
  const push = { sendToUser: jest.fn().mockResolvedValue(undefined) } as any;

  const recipientList = opts.recipients ?? [staff(1)];
  const classify = jest
    .fn()
    .mockResolvedValue(new Map(recipientList.map((r) => [r.user_id, r])));
  const staffUserIds = jest.fn().mockResolvedValue(recipientList.map((r) => r.user_id));
  const userIdsByRoles = jest
    .fn()
    .mockImplementation(() =>
      opts.roleUsers instanceof Error ? Promise.reject(opts.roleUsers) : Promise.resolve(opts.roleUsers ?? []),
    );
  const resolveForUsers = jest.fn().mockImplementation((_s, ids: number[]) =>
    Promise.resolve(
      new Map(
        ids.map((id) => [id, opts.prefs?.[id] ?? { push: true, email: false }]),
      ),
    ),
  );
  const isStoreEmailEnabled = jest.fn().mockImplementation(() =>
    opts.storeEmail instanceof Error
      ? Promise.reject(opts.storeEmail)
      : Promise.resolve(opts.storeEmail ?? true),
  );

  // Sin configuración de la tienda: el flujo deja todo como hoy.
  const resolveEmission = jest.fn().mockResolvedValue({
    flow_key: 'crm_task_assigned',
    audience: 'admin',
    locked: false,
    enabled: true,
    in_app: true,
    email_enabled: true,
    hub_email: true,
    sound_id: null,
    recipients: null,
    copies: null,
    ...opts.flow,
  });

  const silentPeople = jest
    .fn()
    .mockResolvedValue(new Map((opts.silent ?? []).map((id) => [id, new Date()])));
  const dispatcher = new NotificationDispatcher(
    prisma,
    sse,
    push,
    { resolveForUsers } as any,
    { classify, staffUserIds, userIdsByRoles } as any,
    { isStoreEmailEnabled } as any,
    { resolveEmission } as any,
    { silentPeople } as any,
  );
  return {
    dispatcher,
    notificationsCreate,
    deliveriesCreateMany,
    sse,
    push,
    classify,
    staffUserIds,
    userIdsByRoles,
    resolveForUsers,
    isStoreEmailEnabled,
    resolveEmission,
    silentPeople,
  };
}

const input = (overrides: Partial<NotifyInput> = {}): NotifyInput => ({
  store_id: STORE_ID,
  user_ids: [1],
  type: 'crm_task_assigned',
  title: 'Tarea asignada',
  body: 'Llamar a Ana',
  data: { url: '/admin/customers/tasks', task_id: 7 },
  ...overrides,
});

describe('NotificationDispatcher.notify', () => {
  it('sin fila de preferencia (default): campana + SSE + dispositivo, sin correo', async () => {
    const { dispatcher, notificationsCreate, sse, push, deliveriesCreateMany } = build();

    const [result] = await dispatcher.notify(input());

    expect(notificationsCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        store_id: STORE_ID,
        type: 'crm_task_assigned',
        data: { url: '/admin/customers/tasks', task_id: 7, target_user_id: 1 },
      }),
    });
    expect(sse.pushToUser).toHaveBeenCalledWith(STORE_ID, 1, expect.objectContaining({ id: 100 }));
    expect(push.sendToUser).toHaveBeenCalledWith(
      STORE_ID,
      1,
      'crm_task_assigned',
      'Tarea asignada',
      'Llamar a Ana',
      { url: '/admin/customers/tasks', task_id: 7 },
    );
    expect(deliveriesCreateMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({ user_id: 1, status: 'delivered', push: true, email: 'off' });
  });

  it('Dispositivo apagado: campana sí, push no', async () => {
    const { dispatcher, notificationsCreate, sse, push } = build({
      prefs: { 1: { push: false, email: false } },
    });
    const [result] = await dispatcher.notify(input());
    expect(notificationsCreate).toHaveBeenCalledTimes(1);
    expect(sse.pushToUser).toHaveBeenCalledTimes(1);
    expect(push.sendToUser).not.toHaveBeenCalled();
    expect(result.push).toBe(false);
  });

  it('en su horario sin molestar: campana y correo en cola, sin dispositivo; los demás, igual', async () => {
    const { dispatcher, notificationsCreate, sse, push, deliveriesCreateMany } = build({
      recipients: [staff(1), staff(2)],
      prefs: { 1: { push: true, email: true }, 2: { push: true, email: false } },
      silent: [1],
    });
    const [quiet, other] = await dispatcher.notify(input({ user_ids: [1, 2] }));
    expect(notificationsCreate).toHaveBeenCalledTimes(2);
    expect(sse.pushToUser).toHaveBeenCalledTimes(2);
    expect(push.sendToUser).toHaveBeenCalledTimes(1);
    expect(push.sendToUser.mock.calls[0][1]).toBe(2);
    expect(deliveriesCreateMany).toHaveBeenCalledTimes(1);
    expect(quiet).toMatchObject({ user_id: 1, status: 'delivered', push: false, email: 'queued' });
    expect(other).toMatchObject({ user_id: 2, push: true });
  });

  it('un cliente de la tienda nunca se silencia', async () => {
    const { dispatcher, silentPeople } = build({
      recipients: [{ user_id: 1, kind: 'customer', email: null, first_name: 'C' } as NotificationRecipient],
    });
    await dispatcher.notify(input({ allow_store_customers: true }));
    expect(silentPeople).toHaveBeenCalledWith(STORE_ID, [], 'crm_task_assigned', 'device');
  });

  it('Correo encendido: encola la entrega con la ruta del aviso', async () => {
    const { dispatcher, deliveriesCreateMany } = build({
      prefs: { 1: { push: true, email: true } },
    });
    const [result] = await dispatcher.notify(input({ dedupe_key: 'crm_task:7:assigned' }));

    expect(deliveriesCreateMany).toHaveBeenCalledWith({
      data: [
        {
          store_id: STORE_ID,
          notification_id: 100,
          user_id: 1,
          channel: 'email',
          type: 'crm_task_assigned',
          dedupe_key: 'crm_task:7:assigned',
          payload: {
            title: 'Tarea asignada',
            body: 'Llamar a Ana',
            url: '/admin/customers/tasks',
            flow_key: 'crm_task_assigned',
          },
        },
      ],
      skipDuplicates: true,
    });
    expect(result.email).toBe('queued');
  });

  it('sin dedupe_key usa la fila de la campana como clave', async () => {
    const { dispatcher, deliveriesCreateMany } = build({ prefs: { 1: { push: true, email: true } } });
    await dispatcher.notify(input());
    expect(deliveriesCreateMany.mock.calls[0][0].data[0].dedupe_key).toBe('notification:100');
  });

  it('idempotencia: la misma dedupe_key no encola dos veces', async () => {
    const { dispatcher } = build({ prefs: { 1: { push: true, email: true } }, createManyCount: 0 });
    const [result] = await dispatcher.notify(input({ dedupe_key: 'crm_task:7:assigned' }));
    expect(result.email).toBe('duplicate');
  });

  it('maestro de correo de la tienda apagado: no encola', async () => {
    const { dispatcher, deliveriesCreateMany } = build({
      prefs: { 1: { push: true, email: true } },
      storeEmail: false,
    });
    const [result] = await dispatcher.notify(input());
    expect(deliveriesCreateMany).not.toHaveBeenCalled();
    expect(result.email).toBe('store_disabled');
  });

  it('maestro ilegible: no encola (conservador) y no lanza', async () => {
    const { dispatcher, deliveriesCreateMany } = build({
      prefs: { 1: { push: true, email: true } },
      storeEmail: new Error('db down'),
    });
    const [result] = await dispatcher.notify(input());
    expect(deliveriesCreateMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'delivered', email: 'store_disabled' });
  });

  it('nadie pidió correo: ni siquiera lee el maestro', async () => {
    const { dispatcher, isStoreEmailEnabled } = build();
    await dispatcher.notify(input());
    expect(isStoreEmailEnabled).not.toHaveBeenCalled();
  });

  it('sin dirección de correo: no encola', async () => {
    const { dispatcher, deliveriesCreateMany } = build({
      recipients: [staff(1, null)],
      prefs: { 1: { push: true, email: true } },
    });
    const [result] = await dispatcher.notify(input());
    expect(deliveriesCreateMany).not.toHaveBeenCalled();
    expect(result.email).toBe('no_email');
  });

  it('tipo sin interruptor de Correo por persona y correo del flujo apagado (default): nunca encola', async () => {
    const { dispatcher, deliveriesCreateMany, isStoreEmailEnabled } = build({
      prefs: { 1: { push: true, email: true } },
      flow: { flow_key: 'new_order', email_enabled: false, hub_email: false },
    });
    const [result] = await dispatcher.notify(input({ type: 'new_order' }));
    expect(deliveriesCreateMany).not.toHaveBeenCalled();
    expect(isStoreEmailEnabled).not.toHaveBeenCalled();
    expect(result.email).toBe('not_supported');
  });

  it('tipo sin interruptor por persona con el correo del flujo encendido: decide la tienda (S1.3)', async () => {
    const { dispatcher, deliveriesCreateMany } = build({
      recipients: [staff(1), staff(2)],
      prefs: { 1: { push: true, email: false }, 2: { push: true, email: false } },
      flow: { flow_key: 'new_order' },
    });
    const results = await dispatcher.notify(input({ type: 'new_order', user_ids: [1, 2] }));
    expect(results.map((r) => r.email)).toEqual(['queued', 'queued']);
    const rows = deliveriesCreateMany.mock.calls.map((call) => call[0].data[0]);
    expect(rows.map((r) => r.user_id)).toEqual([1, 2]);
    expect(rows[0].payload).toMatchObject({ flow_key: 'new_order', title: 'Tarea asignada' });
  });

  it('flujo cuyo emisor envía su propio correo (hub_email falso): el despachador no lo duplica', async () => {
    const { dispatcher, deliveriesCreateMany } = build({
      prefs: { 1: { push: true, email: true } },
      flow: { flow_key: 'reminder_due', email_enabled: true, hub_email: false },
    });
    const [result] = await dispatcher.notify(input({ type: 'reminder_due' }));
    expect(deliveriesCreateMany).not.toHaveBeenCalled();
    expect(result.email).toBe('not_supported');
  });

  it('cliente de la tienda (puente legado): campana y dispositivo, nunca correo', async () => {
    const { dispatcher, deliveriesCreateMany, push, classify } = build({
      recipients: [{ user_id: 3, kind: 'customer', email: 'c@x.co', first_name: 'C' }],
      prefs: { 3: { push: true, email: true } },
    });
    const [result] = await dispatcher.notify(
      input({ user_ids: [3], allow_store_customers: true }),
    );
    expect(classify).toHaveBeenCalledWith(STORE_ID, [3], { allow_store_customers: true });
    expect(push.sendToUser).toHaveBeenCalled();
    expect(deliveriesCreateMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'delivered', email: 'not_supported' });
  });

  it('usuario de otra tienda, dado de baja o cliente final: nada de nada', async () => {
    const { dispatcher, notificationsCreate, sse, push, resolveForUsers } = build({
      recipients: [],
    });
    const results = await dispatcher.notify(input({ user_ids: [7, 8] }));
    expect(results).toEqual([
      expect.objectContaining({ user_id: 7, status: 'skipped', reason: 'not_store_member' }),
      expect.objectContaining({ user_id: 8, status: 'skipped', reason: 'not_store_member' }),
    ]);
    expect(notificationsCreate).not.toHaveBeenCalled();
    expect(sse.pushToUser).not.toHaveBeenCalled();
    expect(push.sendToUser).not.toHaveBeenCalled();
    expect(resolveForUsers).not.toHaveBeenCalled();
  });

  it('nunca lanza: un error de campana queda como failed para ese destinatario', async () => {
    const { dispatcher } = build({
      recipients: [staff(1), staff(2)],
      createNotification: jest
        .fn()
        .mockRejectedValueOnce(new Error('insert failed'))
        .mockResolvedValueOnce({ id: 5, type: 'crm_task_assigned', title: 't', body: 'b', data: {}, created_at: new Date() }),
    });
    const results = await dispatcher.notify(input({ user_ids: [1, 2] }));
    expect(results.map((r) => [r.user_id, r.status])).toEqual([
      [1, 'failed'],
      [2, 'delivered'],
    ]);
  });

  it('nunca lanza: si falla la clasificación devuelve failed para todos', async () => {
    const { dispatcher, classify } = build();
    classify.mockRejectedValueOnce(new Error('db down'));
    await expect(dispatcher.notify(input({ user_ids: [1, 2] }))).resolves.toEqual([
      expect.objectContaining({ user_id: 1, status: 'failed', reason: 'error' }),
      expect.objectContaining({ user_id: 2, status: 'failed', reason: 'error' }),
    ]);
  });

  describe('flujo de la tienda (QUI-1196)', () => {
    it.each([
      ['sonido propio del flujo', '3f1b2c4d-0000-4000-8000-000000000002'],
      ['sin sonido (flujo en «Sin sonido» o tienda sin sonido)', null],
    ])('SSE con el %s; la fila no lo guarda (S1.4)', async (_label, sound_id) => {
      const { dispatcher, sse, notificationsCreate } = build({ flow: { sound_id } });
      await dispatcher.notify(input());
      expect(sse.pushToUser).toHaveBeenCalledWith(
        STORE_ID,
        1,
        expect.objectContaining({ id: 100, sound: { id: sound_id } }),
      );
      expect(notificationsCreate.mock.calls[0][0].data.data).not.toHaveProperty('sound');
    });

    it('flujo de campana sin sonido (asientos con error) con destinatarios elegidos: solo la fila, sin SSE ni push, como su emisor', async () => {
      const { dispatcher, sse, push, notificationsCreate } = build({
        flow: { flow_key: 'accounting_entry_failures', email_enabled: false, hub_email: false },
      });
      const [result] = await dispatcher.notify(input({ type: 'weekly_report', data: { flow_variant: 'accounting_entry_failures' } }));
      expect(notificationsCreate).toHaveBeenCalledTimes(1);
      expect(sse.pushToUser).not.toHaveBeenCalled();
      expect(push.sendToUser).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: 'delivered', push: false });
    });

    it('copias de un aviso dirigido: además de su persona, los roles y personas elegidos (S8.4)', async () => {
      const { dispatcher, classify, userIdsByRoles, sse } = build({
        recipients: [staff(1), staff(5), staff(8)],
        roleUsers: [5, 1],
        flow: { copies: { role_ids: [3], user_ids: [8] } },
      });
      const results = await dispatcher.notify(input());
      expect(userIdsByRoles).toHaveBeenCalledWith(STORE_ID, [3]);
      expect(classify).toHaveBeenCalledWith(STORE_ID, [1, 5, 8], expect.anything());
      expect(results.map((r) => [r.user_id, r.status])).toEqual([
        [1, 'delivered'],
        [5, 'delivered'],
        [8, 'delivered'],
      ]);
      expect(sse.pushToUser).toHaveBeenCalledTimes(3);
    });

    it('r20 H2: una copia que hoy solo es cliente de la tienda no recibe fila, SSE ni push; el comprador del aviso sí', async () => {
      const customer = (user_id: number): NotificationRecipient => ({ user_id, kind: 'customer', email: null, first_name: null });
      const { dispatcher, classify, notificationsCreate, sse, push } = build({
        recipients: [customer(1), customer(8), staff(5)],
        roleUsers: [5],
        flow: { copies: { role_ids: [3], user_ids: [8] }, sound_id: 'bell-1' },
      });
      const results = await dispatcher.notify(input({ allow_store_customers: true }));
      expect(classify).toHaveBeenCalledWith(STORE_ID, [1, 5, 8], { allow_store_customers: true });
      expect(results.map((r) => [r.user_id, r.status])).toEqual([
        [8, 'skipped'],
        [1, 'delivered'],
        [5, 'delivered'],
      ]);
      const reached = (mock: jest.Mock, at: number) => mock.mock.calls.map((c) => c[at]);
      // r20 H10: the flow sound only travels to staff.
      expect(sse.pushToUser.mock.calls.map((c: any[]) => [c[1], 'sound' in c[2]])).toEqual([
        [1, false],
        [5, true],
      ]);
      expect(reached(sse.pushToUser, 1)).toEqual([1, 5]);
      expect(reached(push.sendToUser, 1)).toEqual([1, 5]);
      expect(notificationsCreate.mock.calls.map((c) => c[0].data.data.target_user_id)).toEqual([1, 5]);
    });

    it('un aviso a dos personas con una copia: la copia lo recibe una sola vez (S8.4)', async () => {
      const { dispatcher, classify, sse } = build({
        recipients: [staff(1), staff(2), staff(8)],
        flow: { copies: { role_ids: [], user_ids: [8] } },
      });
      const results = await dispatcher.notify(input({ user_ids: [1, 2] }));
      expect(classify).toHaveBeenCalledWith(STORE_ID, [1, 2, 8], expect.anything());
      expect(results.filter((r) => r.user_id === 8)).toHaveLength(1);
      expect(sse.pushToUser.mock.calls.filter((c) => c[1] === 8)).toHaveLength(1);
    });

    it('copyRecipients: roles y personas elegidos que siguen en el personal; sin copias, nadie (S8.4)', async () => {
      const { dispatcher, classify } = build({
        recipients: [staff(5), staff(8)],
        roleUsers: [5, 6],
      });
      expect(await dispatcher.copyRecipients(STORE_ID, { copies: { role_ids: [3], user_ids: [8] } }, 'pqr_new')).toEqual([5, 8]);
      expect(classify).toHaveBeenCalledWith(STORE_ID, [5, 6, 8]);
      expect(await dispatcher.copyRecipients(STORE_ID, { copies: null }, 'pqr_new')).toEqual([]);
    });

    it('sin copias guardadas no busca roles; si fallan, la persona del aviso lo recibe igual (S8.4)', async () => {
      const plain = build();
      await plain.dispatcher.notify(input());
      expect(plain.userIdsByRoles).not.toHaveBeenCalled();

      const failing = build({ roleUsers: new Error('db down'), flow: { copies: { role_ids: [3], user_ids: [] } } });
      const results = await failing.dispatcher.notify(input());
      expect(results.map((r) => [r.user_id, r.status])).toEqual([[1, 'delivered']]);
    });

    it('flujo apagado: ni la persona ni las copias (S8.4)', async () => {
      const { dispatcher, userIdsByRoles } = build({
        flow: { enabled: false, copies: { role_ids: [3], user_ids: [8] } },
      });
      const results = await dispatcher.notify(input());
      expect(results.map((r) => r.status)).toEqual(['skipped']);
      expect(userIdsByRoles).not.toHaveBeenCalled();
    });

    it('consulta el flujo con la tienda, el tipo y los datos del aviso', async () => {
      const { dispatcher, resolveEmission } = build();
      await dispatcher.notify(input());
      expect(resolveEmission).toHaveBeenCalledWith(STORE_ID, 'crm_task_assigned', {
        url: '/admin/customers/tasks',
        task_id: 7,
      });
    });

    it('con el flujo ya resuelto por quien llama no lo vuelve a leer', async () => {
      const { dispatcher, resolveEmission, sse } = build();
      const flow = {
        flow_key: 'crm_task_assigned',
        enabled: true,
        in_app: true,
        email_enabled: false,
        hub_email: false,
        sound_id: 'chime',
        recipients: null,
      };
      await dispatcher.notify({ ...input(), flow: flow as never });
      expect(resolveEmission).not.toHaveBeenCalled();
      expect(sse.pushToUser).toHaveBeenCalledWith(
        STORE_ID,
        1,
        expect.objectContaining({ sound: { id: 'chime' } }),
      );
    });

    it('flujo apagado: nada para nadie y ni siquiera clasifica (S1.5)', async () => {
      const { dispatcher, classify, notificationsCreate, sse, push, deliveriesCreateMany } = build({
        flow: { enabled: false, in_app: false, email_enabled: false },
        prefs: { 1: { push: true, email: true } },
      });
      const results = await dispatcher.notify(input({ user_ids: [1, 2, 1] }));
      expect(results).toEqual([
        { user_id: 1, status: 'skipped', reason: 'flow_disabled', notification: null, push: false, email: null },
        { user_id: 2, status: 'skipped', reason: 'flow_disabled', notification: null, push: false, email: null },
      ]);
      expect(classify).not.toHaveBeenCalled();
      expect(notificationsCreate).not.toHaveBeenCalled();
      expect(sse.pushToUser).not.toHaveBeenCalled();
      expect(push.sendToUser).not.toHaveBeenCalled();
      expect(deliveriesCreateMany).not.toHaveBeenCalled();
    });

    it('campana apagada: sin fila, SSE ni push; el correo pedido sale igual', async () => {
      const { dispatcher, notificationsCreate, sse, push, deliveriesCreateMany } = build({
        flow: { in_app: false },
        prefs: { 1: { push: true, email: true } },
      });
      const [result] = await dispatcher.notify(input());
      expect(notificationsCreate).not.toHaveBeenCalled();
      expect(sse.pushToUser).not.toHaveBeenCalled();
      expect(push.sendToUser).not.toHaveBeenCalled();
      const row = deliveriesCreateMany.mock.calls[0][0].data[0];
      expect(row).toMatchObject({ notification_id: null, user_id: 1, channel: 'email' });
      expect(row.dedupe_key).toMatch(/^notice:[0-9a-f-]{36}$/);
      expect(result).toEqual({
        user_id: 1,
        status: 'delivered',
        notification: null,
        push: false,
        email: 'queued',
      });
    });

    it('correo del flujo apagado por la tienda: no encola aunque la persona lo pida', async () => {
      const { dispatcher, deliveriesCreateMany, isStoreEmailEnabled, notificationsCreate } = build({
        flow: { email_enabled: false, hub_email: false },
        prefs: { 1: { push: true, email: true } },
      });
      const [result] = await dispatcher.notify(input());
      expect(notificationsCreate).toHaveBeenCalledTimes(1);
      expect(deliveriesCreateMany).not.toHaveBeenCalled();
      expect(isStoreEmailEnabled).not.toHaveBeenCalled();
      expect(result.email).toBe('store_disabled');
    });

    it('correo del flujo permitido + preferencia apagada: sin correo (tienda Y persona)', async () => {
      const { dispatcher, deliveriesCreateMany } = build({
        prefs: { 1: { push: true, email: false } },
      });
      const [result] = await dispatcher.notify(input());
      expect(deliveriesCreateMany).not.toHaveBeenCalled();
      expect(result.email).toBe('off');
    });
  });
});

describe('NotificationDispatcher.queueBroadcastEmail', () => {
  const broadcast = {
    store_id: STORE_ID,
    type: 'new_order',
    title: 'Nueva orden',
    body: 'Orden #ORD-1 por $ 10.000',
    data: { url: '/admin/orders/sales' },
    flow_key: 'new_order',
  };

  it('encola una fila por persona del personal activo con correo, ligada a la campana', async () => {
    const { dispatcher, deliveriesCreateMany, classify, staffUserIds } = build({
      recipients: [staff(1), staff(2, null), { user_id: 3, kind: 'customer', email: 'c@x.co', first_name: 'C' }],
      createManyCount: 1,
    });
    const notification = { id: 55 } as any;
    const count = await dispatcher.queueBroadcastEmail({ ...broadcast, notification });

    expect(staffUserIds).toHaveBeenCalledWith(STORE_ID);
    expect(classify).toHaveBeenCalledWith(STORE_ID, [1, 2, 3]);
    expect(deliveriesCreateMany).toHaveBeenCalledWith({
      data: [
        {
          store_id: STORE_ID,
          notification_id: 55,
          user_id: 1,
          channel: 'email',
          type: 'new_order',
          dedupe_key: 'notification:55',
          payload: {
            title: 'Nueva orden',
            body: 'Orden #ORD-1 por $ 10.000',
            url: '/admin/orders/sales',
            flow_key: 'new_order',
          },
        },
      ],
      skipDuplicates: true,
    });
    expect(count).toBe(1);
  });

  // An emitter that loops reads the staff once per burst.
  it('una ráfaga de avisos lee el personal una vez; pasado el plazo lo vuelve a leer', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { dispatcher, classify, staffUserIds, isStoreEmailEnabled, deliveriesCreateMany } = build({
      recipients: [staff(1)],
    });
    await dispatcher.queueBroadcastEmail({ ...broadcast, notification: null });
    await dispatcher.queueBroadcastEmail({ ...broadcast, notification: null });
    expect(staffUserIds).toHaveBeenCalledTimes(1);
    expect(classify).toHaveBeenCalledTimes(1);
    // The store e-mail master too (S8.7).
    expect(isStoreEmailEnabled).toHaveBeenCalledTimes(1);
    expect(deliveriesCreateMany).toHaveBeenCalledTimes(2);

    now.mockReturnValue(1_000_000 + BROADCAST_TARGETS_TTL_MS);
    await dispatcher.queueBroadcastEmail({ ...broadcast, notification: null });
    expect(staffUserIds).toHaveBeenCalledTimes(2);
    expect(isStoreEmailEnabled).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it('sin clave estable nunca lanza; con clave estable lanza si no pudo encolar, para que el job reintente (S8.7)', async () => {
    const { dispatcher, deliveriesCreateMany, isStoreEmailEnabled } = build({ recipients: [staff(1)] });
    deliveriesCreateMany.mockRejectedValue(new Error('db down'));
    expect(await dispatcher.queueBroadcastEmail({ ...broadcast, notification: null })).toBe(0);
    await expect(
      dispatcher.queueBroadcastEmail({ ...broadcast, notification: null, dedupe_key: 'k:1' }),
    ).rejects.toThrow('db down');

    const unreadable = build({ recipients: [staff(1)] });
    unreadable.isStoreEmailEnabled.mockRejectedValue(new Error('settings down'));
    expect(await unreadable.dispatcher.queueBroadcastEmail({ ...broadcast, notification: null })).toBe(0);
    await expect(
      unreadable.dispatcher.queueBroadcastEmail({ ...broadcast, notification: null, dedupe_key: 'k:1' }),
    ).rejects.toThrow('settings down');
    expect(unreadable.deliveriesCreateMany).not.toHaveBeenCalled();
    expect(isStoreEmailEnabled).toHaveBeenCalledTimes(1);
  });

  it('con personas elegidas por el emisor: solo ellas, y solo si son personal activo', async () => {
    const { dispatcher, deliveriesCreateMany, classify, staffUserIds } = build({
      recipients: [staff(4)],
    });
    await dispatcher.queueBroadcastEmail({ ...broadcast, notification: null, user_ids: [4, 99] });
    expect(staffUserIds).not.toHaveBeenCalled();
    expect(classify).toHaveBeenCalledWith(STORE_ID, [4, 99]);
    expect(deliveriesCreateMany.mock.calls[0][0].data.map((r: { user_id: number }) => r.user_id)).toEqual([4]);
  });

  it('campana apagada: clave de aviso única sin fila de campana', async () => {
    const { dispatcher, deliveriesCreateMany } = build({ recipients: [staff(1), staff(2)] });
    await dispatcher.queueBroadcastEmail({ ...broadcast, notification: null });
    const rows = deliveriesCreateMany.mock.calls[0][0].data;
    expect(rows).toHaveLength(2);
    expect(rows[0].notification_id).toBeNull();
    expect(rows[0].dedupe_key).toMatch(/^notice:[0-9a-f-]{36}$/);
    expect(rows[1].dedupe_key).toBe(rows[0].dedupe_key);
  });

  // QUI-1196: con la campana apagada no queda fila que el job pueda
  // buscar; la clave estable del emisor y la unicidad de la cola hacen que la
  // segunda corrida no mande otro correo.
  it('campana apagada con clave estable: dos corridas seguidas, un solo correo por persona', async () => {
    const { dispatcher, deliveriesCreateMany } = build({ recipients: [staff(1), staff(2)] });
    const queued = new Set<string>();
    deliveriesCreateMany.mockImplementation(
      async ({ data }: { data: Array<{ store_id: number; user_id: number; channel: string; dedupe_key: string }> }) => {
        let count = 0;
        for (const row of data) {
          const key = `${row.store_id}|${row.user_id}|${row.channel}|${row.dedupe_key}`;
          if (!queued.has(key)) {
            queued.add(key);
            count++;
          }
        }
        return { count };
      },
    );
    const run = () =>
      dispatcher.queueBroadcastEmail({
        ...broadcast,
        type: 'membership_expiring',
        flow_key: 'membership_expiring',
        data: { membership_id: 5, period_end: '2026-12-10T00:00:00.000Z' },
        notification: null,
        dedupe_key: 'membership_expiring:5:2026-12-10T00:00:00.000Z',
      });

    expect(await run()).toBe(2);
    expect(await run()).toBe(0);
    const rows = deliveriesCreateMany.mock.calls[0][0].data;
    expect(rows[0].dedupe_key).toBe('membership_expiring:5:2026-12-10T00:00:00.000Z');
  });

  it('campana apagada: la fila guarda los datos del aviso; con campana no los repite', async () => {
    const { dispatcher, deliveriesCreateMany } = build({ recipients: [staff(1)] });
    await dispatcher.queueBroadcastEmail({ ...broadcast, notification: null });
    expect(deliveriesCreateMany.mock.calls[0][0].data[0].payload).toEqual({
      title: 'Nueva orden',
      body: 'Orden #ORD-1 por $ 10.000',
      url: '/admin/orders/sales',
      flow_key: 'new_order',
      data: { url: '/admin/orders/sales' },
    });

    await dispatcher.queueBroadcastEmail({ ...broadcast, notification: { id: 56 } as any });
    expect(deliveriesCreateMany.mock.calls[1][0].data[0].payload).not.toHaveProperty('data');
  });

  it('maestro de correo de la tienda apagado: no encola nada', async () => {
    const { dispatcher, deliveriesCreateMany } = build({ storeEmail: false });
    expect(await dispatcher.queueBroadcastEmail({ ...broadcast, notification: null })).toBe(0);
    expect(deliveriesCreateMany).not.toHaveBeenCalled();
  });

  it('sin personal con correo: ni siquiera lee el maestro', async () => {
    const { dispatcher, isStoreEmailEnabled, deliveriesCreateMany } = build({
      recipients: [staff(1, null)],
    });
    expect(await dispatcher.queueBroadcastEmail({ ...broadcast, notification: null })).toBe(0);
    expect(isStoreEmailEnabled).not.toHaveBeenCalled();
    expect(deliveriesCreateMany).not.toHaveBeenCalled();
  });

  it('nunca lanza: un error de base de datos devuelve 0', async () => {
    const { dispatcher, deliveriesCreateMany } = build();
    deliveriesCreateMany.mockRejectedValueOnce(new Error('db down'));
    expect(await dispatcher.queueBroadcastEmail({ ...broadcast, notification: null })).toBe(0);
  });
});
