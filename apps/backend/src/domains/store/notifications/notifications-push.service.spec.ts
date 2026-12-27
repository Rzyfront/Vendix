jest.mock('web-push', () => ({
  setVapidDetails: jest.fn(),
  sendNotification: jest.fn().mockResolvedValue(undefined),
}));

import { NotificationsPushService } from './notifications-push.service';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const webpush = require('web-push');

function build(subscriptions: Array<Record<string, unknown>>, silent: number[] = []) {
  const findMany = jest.fn().mockResolvedValue(subscriptions);
  const prisma = {
    push_subscriptions: { findMany, delete: jest.fn() },
    notification_subscriptions: { findMany: jest.fn().mockResolvedValue([{ user_id: 5 }, { user_id: 6 }]) },
  } as any;
  const silentPeople = jest.fn().mockResolvedValue(new Map(silent.map((id) => [id, new Date()])));
  const service = new NotificationsPushService(prisma, { silentPeople } as any);
  // VAPID listo sin depender de variables de entorno.
  (service as unknown as { vapid_configured: boolean }).vapid_configured = true;
  return { service, findMany, silentPeople };
}

describe('NotificationsPushService.sendToUser', () => {
  beforeEach(() => jest.clearAllMocks());

  it('solo usa las suscripciones del usuario en ESA tienda', async () => {
    const { service, findMany } = build([
      { id: 1, endpoint: 'https://push/a', p256dh: 'k', auth: 'a' },
    ]);

    await service.sendToUser(10, 5, 'crm_task_assigned', 'Tarea', 'Cuerpo', { url: '/x' });

    expect(findMany).toHaveBeenCalledWith({ where: { store_id: 10, user_id: 5 } });
    expect(webpush.sendNotification).toHaveBeenCalledTimes(1);
    expect(webpush.sendNotification).toHaveBeenCalledWith(
      { endpoint: 'https://push/a', keys: { p256dh: 'k', auth: 'a' } },
      JSON.stringify({ title: 'Tarea', body: 'Cuerpo', data: { url: '/x', type: 'crm_task_assigned' } }),
    );
  });

  it('recorta un texto muy largo: el servicio rechaza mensajes de más de 4 KB (QUI-1401)', async () => {
    const { service } = build([{ id: 1, endpoint: 'https://push/a', p256dh: 'k', auth: 'a' }]);
    await service.sendToUser(10, 5, 'weekly_report', 'T', 'FA-1 Depreciación, '.repeat(500));
    const payload = webpush.sendNotification.mock.calls[0][1];
    expect(JSON.parse(payload).body).toMatch(/^FA-1 Depreciación, .*…$/);
    expect(Buffer.byteLength(payload)).toBeLessThan(4000);
  });

  it('sin suscripciones en esa tienda no envía nada', async () => {
    const { service } = build([]);
    await service.sendToUser(10, 5, 'crm_task_due', 'T', 'B');
    expect(webpush.sendNotification).not.toHaveBeenCalled();
  });
});

describe('NotificationsPushService.sendToStore (QUI-1395)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('deja fuera solo a quien está en su horario sin molestar', async () => {
    const { service, findMany, silentPeople } = build([], [5]);
    await service.sendToStore(10, 'new_order', 'Orden', 'Cuerpo');
    expect(silentPeople).toHaveBeenCalledWith(10, [5, 6], 'new_order', 'device');
    expect(findMany).toHaveBeenCalledWith({ where: { store_id: 10, user_id: { in: [6] } } });
  });

  it('con todos en silencio no busca dispositivos', async () => {
    const { service, findMany } = build([], [5, 6]);
    await service.sendToStore(10, 'new_order', 'Orden', 'Cuerpo');
    expect(findMany).not.toHaveBeenCalled();
  });
});
