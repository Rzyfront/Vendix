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
  let executeRaw: jest.Mock;
  let invoicesFindFirst: jest.Mock;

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
    executeRaw = jest.fn().mockResolvedValue(1);
    invoicesFindFirst = jest.fn().mockResolvedValue(null);

    const prisma = {
      store_subscriptions: { findFirst: subsFindFirst },
      subscription_invoices: { findFirst: invoicesFindFirst },
      withoutScope: () => ({
        $queryRaw: queryRaw,
        $executeRaw: executeRaw,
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
    // The reminder is claimed with a conditional update (reminder_sent_at IS
    // NULL) before enqueueing, and the job id dedupes it in the queue.
    expect(executeRaw).toHaveBeenCalledTimes(1);
    const claimSql = executeRaw.mock.calls[0][0];
    expect(claimSql.sql).toContain("->>'reminder_sent_at' IS NULL");
    expect(claimSql.values).toContain(5);
    expect(queueAdd.mock.calls[0][2].jobId).toBe(
      `plan-intent-reminder-5-${new Date(chosenAt).getTime()}`,
    );
  });

  it('skips users whose organization already has that plan active', async () => {
    subsFindFirst.mockResolvedValue({ id: 1 });

    const result = await job.runOnce();

    expect(result).toEqual({ enqueued: 0, skipped: 1 });
    expect(queueAdd).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
    const where = subsFindFirst.mock.calls[0][0].where;
    expect(where.store.organization_id).toBe(3);
    expect(where.plan_id).toBe(8);
    expect(where.state.in).toEqual(['active', 'grace_soft', 'grace_hard']);
  });

  it('a pending payment skips today without consuming the reminder', async () => {
    subsFindFirst.mockImplementation(async ({ where }) =>
      where.state === 'pending_payment' ? { id: 2 } : null,
    );

    const result = await job.runOnce();

    expect(result).toEqual({ enqueued: 0, skipped: 1 });
    expect(queueAdd).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('skips users who paid an invoice of the chosen plan after choosing (another device or webhook)', async () => {
    invoicesFindFirst.mockResolvedValue({ id: 70 });

    const result = await job.runOnce();

    expect(result).toEqual({ enqueued: 0, skipped: 1 });
    expect(queueAdd).not.toHaveBeenCalled();
    const where = invoicesFindFirst.mock.calls[0][0].where;
    expect(where.state).toBe('paid');
    expect(where.created_at.gte.toISOString()).toBe(chosenAt);
    expect(where.updated_at).toBeUndefined();
    const planId = (await plansFindFirst.mock.results[0].value).id;
    expect(where.OR).toEqual([
      { to_plan_id: planId },
      { to_plan_id: null, store_subscription: { plan_id: planId } },
    ]);
  });

  it('does not send when another run already claimed the reminder', async () => {
    executeRaw.mockResolvedValue(0);

    const result = await job.runOnce();

    expect(result).toEqual({ enqueued: 0, skipped: 1 });
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('releases the claim when enqueueing fails so the next run retries', async () => {
    queueAdd.mockRejectedValue(new Error('redis down'));

    const result = await job.runOnce();

    expect(result).toEqual({ enqueued: 0, skipped: 0 });
    expect(executeRaw).toHaveBeenCalledTimes(2);
    expect(executeRaw.mock.calls[1][0].sql).toContain("'null'::jsonb");
  });

  it('only offers active plans', async () => {
    await job.runOnce();
    expect(plansFindFirst.mock.calls[0][0].where.state).toBe('active');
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
    expect(executeRaw).not.toHaveBeenCalled();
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
