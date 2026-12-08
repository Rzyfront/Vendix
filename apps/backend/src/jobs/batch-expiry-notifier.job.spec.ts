jest.mock('../domains/store/notifications/notifications.service', () => ({
  NotificationsService: class {},
}));
jest.mock('../domains/store/notifications/flows/notification-flow-policy.service', () => ({
  NotificationFlowPolicyService: class {},
}));

import { BatchExpiryNotifierJob } from './batch-expiry-notifier.job';

const NOW = new Date('2026-12-08T06:30:00Z');
const DAY = 24 * 60 * 60 * 1000;

const batch = (id: number, store_id: number, days = 10) => ({
  id,
  batch_number: `L-${id}`,
  quantity: 12,
  quantity_used: 2,
  expiration_date: new Date(NOW.getTime() + days * DAY),
  product_id: 100 + id,
  product_variant_id: null,
  location_id: 1,
  products: { name: `Producto ${id}`, store_id },
});

describe('BatchExpiryNotifierJob', () => {
  const make = (rows: any[], flows: Record<number, boolean>, existing: Set<number> = new Set()) => {
    const findMany = jest.fn().mockResolvedValue(rows);
    const findFirst = jest.fn(async ({ where }: any) => {
      const batch_id = where.AND[0].data.equals;
      return existing.has(batch_id) ? { id: 1 } : null;
    });
    const prisma: any = {
      withoutScope: () => ({ inventory_batches: { findMany }, notifications: { findFirst } }),
    };
    const notifications: any = { createAndBroadcast: jest.fn().mockResolvedValue({ id: 1 }) };
    const policy: any = {
      resolveFlow: jest.fn(async (store_id: number) => ({ enabled: flows[store_id] ?? false, flow_key: 'batch_expiring' })),
    };
    return { job: new BatchExpiryNotifierJob(prisma, notifications, policy), findMany, notifications, policy };
  };

  it('notifies one batch expiring within 30 days with a stable dedupe key and the resolved flow', async () => {
    const { job, notifications, findMany } = make([batch(1, 7)], { 7: true });
    const count = await job.run(NOW);
    expect(count).toBe(1);
    const where = findMany.mock.calls[0][0].where;
    expect(where.expiration_date.lte.getTime()).toBe(NOW.getTime() + 30 * DAY);
    expect(where.quantity).toEqual({ gt: 0 });
    const [store_id, type, title, body, data, options] = notifications.createAndBroadcast.mock.calls[0];
    expect([store_id, type, title]).toEqual([7, 'batch_expiring', 'Lote por vencer']);
    expect(body).toContain('L-1');
    expect(body).toContain('10 unidades');
    expect(data).toEqual(expect.objectContaining({ batch_id: 1, product_id: 101 }));
    expect(options.dedupe_key).toBe(`batch_expiring:1:${batch(1, 7).expiration_date.toISOString()}`);
    expect(options.flow).toEqual(expect.objectContaining({ enabled: true }));
  });

  it('skips a batch that already has its bell row', async () => {
    const { job, notifications } = make([batch(1, 7), batch(2, 7)], { 7: true }, new Set([1]));
    expect(await job.run(NOW)).toBe(1);
    expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
    expect(notifications.createAndBroadcast.mock.calls[0][4].batch_id).toBe(2);
  });

  it('resolves the flow once per store and skips stores that have it off', async () => {
    const { job, notifications, policy } = make(
      [batch(1, 7), batch(2, 7), batch(3, 8), batch(4, 8)],
      { 7: true, 8: false },
    );
    expect(await job.run(NOW)).toBe(2);
    expect(policy.resolveFlow).toHaveBeenCalledTimes(2);
    expect(notifications.createAndBroadcast.mock.calls.map((c: any[]) => c[0])).toEqual([7, 7]);
  });

  it('keeps going when one batch fails', async () => {
    const { job, notifications } = make([batch(1, 7), batch(2, 7)], { 7: true });
    notifications.createAndBroadcast.mockRejectedValueOnce(new Error('boom'));
    expect(await job.run(NOW)).toBe(1);
  });
});
