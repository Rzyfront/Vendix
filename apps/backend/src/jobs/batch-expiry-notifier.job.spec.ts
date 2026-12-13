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
  const make = (
    rows: any[],
    flows: Record<number, boolean | { in_app: boolean; hub_email: boolean }>,
    existing: Set<number> = new Set(),
    stores: number[] | null = null,
  ) => {
    const findMany = jest.fn().mockResolvedValue(rows);
    // Bell rows already written for the batches in `existing`, as the job writes their data.
    const noticesFindMany = jest.fn(async ({ where }: any) =>
      rows
        .filter((b) => existing.has(b.id) && where.store_id.in.includes(b.products.store_id))
        .map((b) => ({
          store_id: b.products.store_id,
          data: { batch_id: b.id, expiration_date: b.expiration_date.toISOString() },
        })),
    );
    const prisma: any = {
      withoutScope: () => ({ inventory_batches: { findMany }, notifications: { findMany: noticesFindMany } }),
    };
    const notifications: any = { createAndBroadcast: jest.fn().mockResolvedValue({ id: 1 }) };
    const policy: any = {
      storesWithFlowsOn: jest.fn().mockResolvedValue(stores),
      resolveFlow: jest.fn(async (store_id: number) => {
        const config = flows[store_id] ?? false;
        return typeof config === 'boolean'
          ? { enabled: config, in_app: config, hub_email: false, flow_key: 'batch_expiring' }
          : { enabled: true, ...config, flow_key: 'batch_expiring' };
      }),
    };
    return {
      job: new BatchExpiryNotifierJob(prisma, notifications, policy),
      findMany,
      noticesFindMany,
      notifications,
      policy,
    };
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

  it('reads only the batches of stores that turned the flow on, and nothing when none did', async () => {
    const some = make([batch(1, 7)], { 7: true }, new Set(), [7]);
    expect(await some.job.run(NOW)).toBe(1);
    expect(some.policy.storesWithFlowsOn).toHaveBeenCalledWith(['batch_expiring']);
    expect(some.findMany.mock.calls[0][0].where.products).toEqual({ store_id: { in: [7] } });

    const none = make([batch(1, 7)], { 7: true }, new Set(), []);
    expect(await none.job.run(NOW)).toBe(0);
    expect(none.findMany).not.toHaveBeenCalled();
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

  it('flow on without bell nor email: nothing to send, no lookup', async () => {
    const { job, notifications, noticesFindMany } = make([batch(1, 7), batch(2, 7)], {
      7: { in_app: false, hub_email: false },
    });
    expect(await job.run(NOW)).toBe(0);
    expect(noticesFindMany).not.toHaveBeenCalled();
    expect(notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('flow on with email only still sends', async () => {
    const { job, notifications } = make([batch(1, 7)], { 7: { in_app: false, hub_email: true } });
    expect(await job.run(NOW)).toBe(1);
    expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
  });

  it('skips a batch used up entirely: it keeps no unit to expire', async () => {
    const used = { ...batch(1, 7), quantity: 12, quantity_used: 12 };
    const { job, notifications } = make([used, batch(2, 7)], { 7: true });
    expect(await job.run(NOW)).toBe(1);
    expect(notifications.createAndBroadcast.mock.calls[0][4]).toMatchObject({ batch_id: 2, quantity: 10 });
  });

  it('reads what was already announced once per page, only in stores whose flow sends something', async () => {
    const { job, noticesFindMany, notifications } = make(
      [batch(1, 7), batch(2, 7), batch(3, 8), batch(4, 9)],
      { 7: true, 8: true, 9: false },
      new Set([1]),
    );
    expect(await job.run(NOW)).toBe(2);
    expect(noticesFindMany).toHaveBeenCalledTimes(1);
    const { where } = noticesFindMany.mock.calls[0][0];
    expect(where.store_id).toEqual({ in: [7, 8] });
    expect(where.type).toBe('batch_expiring');
    // A batch is announced at most 30 days before it expires: older rows are not read.
    expect(where.created_at.gte.getTime()).toBeLessThanOrEqual(NOW.getTime() - 24 * 60 * 60 * 1000);
    expect(notifications.createAndBroadcast.mock.calls.map((c: any[]) => c[4].batch_id)).toEqual([2, 3]);
  });

  it('keeps going when one batch fails', async () => {
    const { job, notifications } = make([batch(1, 7), batch(2, 7)], { 7: true });
    notifications.createAndBroadcast.mockRejectedValueOnce(new Error('boom'));
    expect(await job.run(NOW)).toBe(1);
  });
});
