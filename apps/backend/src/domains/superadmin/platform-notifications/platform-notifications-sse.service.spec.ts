import { PlatformNotificationsSseService } from './platform-notifications-sse.service';

describe('PlatformNotificationsSseService (QUI-658)', () => {
  const payload = {
    id: 1,
    type: 'pqr_new',
    title: 't',
    body: 'b',
    created_at: '2026-12-01T00:00:00.000Z',
  };

  it('entrega solo al usuario destino', () => {
    const sse = new PlatformNotificationsSseService();
    const a = jest.fn();
    const b = jest.fn();
    sse.getOrCreateForUser(1).subscribe(a);
    sse.getOrCreateForUser(2).subscribe(b);

    sse.pushToUser(1, payload);

    expect(a).toHaveBeenCalledWith(payload);
    expect(b).not.toHaveBeenCalled();
  });

  it('refcount: cerrar una pestaña no corta las otras del mismo usuario', () => {
    const sse = new PlatformNotificationsSseService();
    const tab1 = sse.getOrCreateForUser(1);
    const tab2 = sse.getOrCreateForUser(1);
    expect(tab1).toBe(tab2);
    const received = jest.fn();
    tab2.subscribe(received);

    sse.unsubscribeUser(1);
    sse.pushToUser(1, payload);
    expect(received).toHaveBeenCalledTimes(1);

    sse.unsubscribeUser(1);
    expect(tab1.closed || tab1.isStopped).toBe(true);
    sse.pushToUser(1, payload);
    expect(received).toHaveBeenCalledTimes(1);
  });
});
