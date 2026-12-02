// @ts-nocheck — GlobalPrismaService typing is incomplete in this branch.
/// <reference types="jest" />
import { PlanIntentReminderJob } from './plan-intent-reminder.job';

describe('PlanIntentReminderJob', () => {
  let job: PlanIntentReminderJob;
  let queryRaw: jest.Mock;
  let usersFindUnique: jest.Mock;
  let plansFindFirst: jest.Mock;
  let subsFindFirst: jest.Mock;
  let settingsFindUnique: jest.Mock;
  let settingsUpdate: jest.Mock;
  let queueAdd: jest.Mock;

  const chosenAt = '2026-12-01T10:00:00.000Z';
  const candidate = { user_id: 5 };

  beforeEach(() => {
    process.env.FRONTEND_URL = 'https://vendix.com';
    queryRaw = jest.fn().mockResolvedValue([candidate]);
    usersFindUnique = jest.fn().mockResolvedValue({
      id: 5,
      email: 'ana@example.com',
      first_name: 'Ana',
      organization_id: 3,
    });
    plansFindFirst = jest
      .fn()
      .mockResolvedValue({ id: 8, code: 'emprendedor', name: 'Emprendedor' });
    subsFindFirst = jest.fn().mockResolvedValue(null);
    settingsFindUnique = jest.fn().mockResolvedValue({
      config: {
        panel_ui: { a: 1 },
        intended_plan: {
          plan: 'emprendedor',
          billing_cycle: 'annual',
          source: 'pricing',
          chosen_at: chosenAt,
          reminder_sent_at: null,
        },
      },
    });
    settingsUpdate = jest.fn().mockResolvedValue({});
    queueAdd = jest.fn().mockResolvedValue(undefined);

    const prisma = {
      withoutScope: () => ({
        $queryRaw: queryRaw,
        users: { findUnique: usersFindUnique },
        subscription_plans: { findFirst: plansFindFirst },
        store_subscriptions: { findFirst: subsFindFirst },
        user_settings: {
          findUnique: settingsFindUnique,
          update: settingsUpdate,
        },
      }),
    };
    job = new PlanIntentReminderJob(prisma as any, { add: queueAdd } as any);
  });

  it('enqueues plan.intent.reminder.email and marks reminder_sent_at', async () => {
    const result = await job.runOnce();

    expect(result).toEqual({ enqueued: 1, skipped: 0 });
    expect(queueAdd).toHaveBeenCalledTimes(1);
    const [name, payload] = queueAdd.mock.calls[0];
    expect(name).toBe('plan.intent.reminder.email');
    expect(payload).toMatchObject({
      email: 'ana@example.com',
      first_name: 'Ana',
      plan_name: 'Emprendedor',
      billing_cycle: 'annual',
      expires_at: '2026-12-08T10:00:00.000Z',
      cta_url: 'https://vendix.com/auth/login?plan=emprendedor&cycle=annual',
    });
    const saved = settingsUpdate.mock.calls[0][0];
    expect(saved.where).toEqual({ user_id: 5 });
    expect(saved.data.config.panel_ui).toEqual({ a: 1 });
    expect(typeof saved.data.config.intended_plan.reminder_sent_at).toBe(
      'string',
    );
  });

  it('skips users whose organization already has that plan active', async () => {
    subsFindFirst.mockResolvedValue({ id: 1 });

    const result = await job.runOnce();

    expect(result).toEqual({ enqueued: 0, skipped: 1 });
    expect(queueAdd).not.toHaveBeenCalled();
    expect(settingsUpdate).not.toHaveBeenCalled();
    const where = subsFindFirst.mock.calls[0][0].where;
    expect(where.state).toBe('active');
    expect(where.store.organization_id).toBe(3);
  });

  it('does nothing when no intent is in the reminder window', async () => {
    queryRaw.mockResolvedValue([]);
    await expect(job.runOnce()).resolves.toEqual({ enqueued: 0, skipped: 0 });
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('does not mark the reminder when the plan cannot be resolved', async () => {
    plansFindFirst.mockResolvedValue(null);
    const result = await job.runOnce();
    expect(result).toEqual({ enqueued: 0, skipped: 1 });
    expect(settingsUpdate).not.toHaveBeenCalled();
  });

  it('keeps going when one user fails', async () => {
    queryRaw.mockResolvedValue([{ user_id: 4 }, candidate]);
    usersFindUnique
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({
        id: 5,
        email: 'ana@example.com',
        first_name: 'Ana',
        organization_id: 3,
      });
    const result = await job.runOnce();
    expect(result.enqueued).toBe(1);
  });
});
