jest.mock('../domains/store/notifications/notifications.service', () => ({
  NotificationsService: class {},
}));
jest.mock('../domains/store/notifications/flows/notification-flow-policy.service', () => ({
  NotificationFlowPolicyService: class {},
}));

import { SubscriptionRenewalUpcomingJob } from './subscription-renewal-upcoming.job';

const NOW = new Date('2026-12-08T09:30:00Z');
const DAY = 24 * 60 * 60 * 1000;

const sub = (id: number, store_id: number, days = 2) => ({
  id,
  store_id,
  current_period_end: new Date(NOW.getTime() + days * DAY),
  plan: { name: 'Pro' },
});

describe('SubscriptionRenewalUpcomingJob', () => {
  const make = (
    rows: any[],
    flows: Record<number, boolean>,
    existing: Set<number> = new Set(),
    storesOn: number[] | null = null,
  ) => {
    const findMany = jest.fn().mockResolvedValue(rows);
    // Bell rows already written for the subscriptions in `existing`, as the job writes their data.
    const noticesFindMany = jest.fn(async ({ where }: any) =>
      rows
        .filter((sub) => existing.has(sub.id) && where.store_id.in.includes(sub.store_id))
        .map((sub) => ({
          store_id: sub.store_id,
          data: { subscription_id: sub.id, period_end: sub.current_period_end.toISOString() },
        })),
    );
    const prisma: any = {
      withoutScope: () => ({ store_subscriptions: { findMany }, notifications: { findMany: noticesFindMany } }),
    };
    const notifications: any = { createAndBroadcast: jest.fn().mockResolvedValue({ id: 1 }) };
    const policy: any = {
      resolveFlow: jest.fn(async (store_id: number) => ({ enabled: flows[store_id] ?? false })),
      storesWithFlowsOn: jest.fn(async () => storesOn),
    };
    return {
      job: new SubscriptionRenewalUpcomingJob(prisma, notifications, policy),
      findMany,
      noticesFindMany,
      notifications,
      policy,
    };
  };

  it('notifies an active subscription whose period ends within 3 days, once per period', async () => {
    const { job, notifications, findMany } = make([sub(1, 7)], { 7: true });
    expect(await job.run(NOW)).toBe(1);
    const where = findMany.mock.calls[0][0].where;
    expect(where.state).toBe('active');
    expect(where.current_period_end.lte.getTime()).toBe(NOW.getTime() + 3 * DAY);
    const [store_id, type, title, body, data, options] = notifications.createAndBroadcast.mock.calls[0];
    expect([store_id, type, title]).toEqual([7, 'subscription_renewal_upcoming', 'Renovación próxima de la suscripción']);
    expect(body).toContain('plan Pro');
    expect(data).toEqual(expect.objectContaining({ subscription_id: 1, period_end: sub(1, 7).current_period_end.toISOString() }));
    expect(options.dedupe_key).toBe(`subscription_renewal_upcoming:1:${sub(1, 7).current_period_end.toISOString().slice(0, 10)}`);
    expect(options.flow).toEqual({ enabled: true });
  });

  it('skips a subscription already announced for that period', async () => {
    const { job, notifications } = make([sub(1, 7), sub(2, 8)], { 7: true, 8: true }, new Set([1]));
    expect(await job.run(NOW)).toBe(1);
    expect(notifications.createAndBroadcast.mock.calls[0][0]).toBe(8);
  });

  it('reads only the subscriptions of the stores that turned the flow on', async () => {
    const { job, findMany, policy } = make([sub(2, 8)], { 8: true }, new Set(), [8]);
    expect(await job.run(NOW)).toBe(1);
    expect(policy.storesWithFlowsOn).toHaveBeenCalledWith(['subscription_renewal_upcoming']);
    expect(findMany.mock.calls[0][0].where.store_id).toEqual({ in: [8] });
  });

  it('no store turned the flow on: reads nothing', async () => {
    const { job, findMany, policy } = make([sub(1, 7)], { 7: true }, new Set(), []);
    expect(await job.run(NOW)).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
    expect(policy.resolveFlow).not.toHaveBeenCalled();
  });

  it('reads what was already announced once per page, only in stores with the flow on', async () => {
    const { job, noticesFindMany, policy } = make([sub(1, 7), sub(2, 7), sub(3, 8)], { 7: true, 8: false }, new Set([1]));
    expect(await job.run(NOW)).toBe(1);
    expect(noticesFindMany).toHaveBeenCalledTimes(1);
    expect(noticesFindMany.mock.calls[0][0].where.store_id).toEqual({ in: [7] });
    // The flow is resolved once per store of the page, not per subscription.
    expect(policy.resolveFlow).toHaveBeenCalledTimes(2);
  });

  it('a store whose flow cannot be read announces nothing and the run goes on', async () => {
    const { job, notifications, policy } = make([sub(1, 7), sub(2, 8)], { 7: true, 8: true });
    policy.resolveFlow.mockImplementation(async (store_id: number) => {
      if (store_id === 7) throw new Error('redis');
      return { enabled: true };
    });
    expect(await job.run(NOW)).toBe(1);
    expect(notifications.createAndBroadcast.mock.calls[0][0]).toBe(8);
  });

  it('skips stores that have the flow off', async () => {
    const { job, notifications } = make([sub(1, 7), sub(2, 8)], { 7: false, 8: true });
    expect(await job.run(NOW)).toBe(1);
    expect(notifications.createAndBroadcast.mock.calls[0][0]).toBe(8);
  });
});
