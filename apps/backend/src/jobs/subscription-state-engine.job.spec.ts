import { Test, TestingModule } from '@nestjs/testing';
import { NotificationsService } from '../domains/store/notifications/notifications.service';
import { NotificationFlowPolicyService } from '../domains/store/notifications/flows/notification-flow-policy.service';
import { getQueueToken } from '@nestjs/bullmq';
import {
  SubscriptionStateEngineJob,
  DUNNING_EMAIL_JOBS,
} from './subscription-state-engine.job';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { SubscriptionStateService } from '../domains/store/subscriptions/services/subscription-state.service';
import { SubscriptionGateConfig } from '../domains/store/subscriptions/config/subscription-gate.config';

/**
 * Step 7 — the dunning escalations applied by this cron must notify the store,
 * exactly once per rung, without ever putting the notification ahead of (or in
 * the way of) the state transition that justifies it.
 */
describe('SubscriptionStateEngineJob', () => {
  const SUB_ID = 10;
  const STORE_ID = 5;
  const PERIOD_END = new Date('2026-06-01T00:00:00Z');

  let job: SubscriptionStateEngineJob;
  let prisma: {
    store_subscriptions: { findMany: jest.Mock; findUnique: jest.Mock };
  };
  let stateService: { evaluateAndTransitionForSubscription: jest.Mock };
  let gateConfig: { isCronDryRun: jest.Mock };
  let emailQueue: { add: jest.Mock };
  let notifications: { createAndBroadcast: jest.Mock };

  /** Row shape returned by the batch query (state BEFORE the evaluation). */
  function candidate(state: string) {
    return { id: SUB_ID, state };
  }

  /** Row shape returned by the post-evaluation re-read. */
  function afterRow(state: string, lockReason: string | null = null) {
    return {
      store_id: STORE_ID,
      state,
      lock_reason: lockReason,
      current_period_end: PERIOD_END,
      plan: { id: 7, name: 'Plan Pro' },
    };
  }

  beforeEach(async () => {
    prisma = {
      store_subscriptions: {
        findMany: jest.fn().mockResolvedValue([candidate('active')]),
        findUnique: jest.fn().mockResolvedValue(afterRow('grace_soft')),
      },
    };
    stateService = {
      evaluateAndTransitionForSubscription: jest
        .fn()
        .mockResolvedValue(undefined),
    };
    gateConfig = { isCronDryRun: jest.fn().mockReturnValue(false) };
    emailQueue = { add: jest.fn().mockResolvedValue(undefined) };
    notifications = { createAndBroadcast: jest.fn().mockResolvedValue(null) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SubscriptionStateEngineJob,
        { provide: GlobalPrismaService, useValue: prisma },
        { provide: SubscriptionStateService, useValue: stateService },
        { provide: SubscriptionGateConfig, useValue: gateConfig },
        {
          provide: getQueueToken('email-notifications'),
          useValue: emailQueue,
        },
        { provide: NotificationsService, useValue: notifications },
      ],
    }).compile();

    job = module.get(SubscriptionStateEngineJob);
  });

  // ----------------------------------------------------------------------
  // One enqueue per escalation, with the right job name
  // ----------------------------------------------------------------------

  it.each([
    ['active', 'grace_soft', 'dunning.soft.email'],
    ['grace_soft', 'grace_hard', 'dunning.hard.email'],
    ['grace_hard', 'suspended', 'subscription.suspended.email'],
  ])(
    'escalation %s → %s enqueues %s exactly once',
    async (from, to, expectedJobName) => {
      prisma.store_subscriptions.findMany.mockResolvedValue([candidate(from)]);
      prisma.store_subscriptions.findUnique.mockResolvedValue(afterRow(to));

      await job.handleStateTransitions();

      expect(
        stateService.evaluateAndTransitionForSubscription,
      ).toHaveBeenCalledWith(SUB_ID);
      expect(emailQueue.add).toHaveBeenCalledTimes(1);

      const [name, data] = emailQueue.add.mock.calls[0];
      expect(name).toBe(expectedJobName);
      expect(name).toBe(
        DUNNING_EMAIL_JOBS[to as keyof typeof DUNNING_EMAIL_JOBS],
      );
      expect(data).toMatchObject({
        subscriptionId: SUB_ID,
        storeId: STORE_ID,
        fromState: from,
        toState: to,
        planName: 'Plan Pro',
        periodEndsAt: PERIOD_END.toISOString(),
      });
    },
  );

  it('uses the same queue options as the neighbouring enqueuers', async () => {
    await job.handleStateTransitions();

    const [, , opts] = emailQueue.add.mock.calls[0];
    expect(opts.attempts).toBe(3);
    expect(opts.backoff).toEqual({ type: 'exponential', delay: 5000 });
    expect(opts.removeOnComplete).toEqual({ count: 50 });
    expect(opts.removeOnFail).toEqual({ count: 50 });
    // Deterministic id keyed on (subscription, rung, period) — BullMQ drops a
    // duplicate add while the job is retained.
    expect(opts.jobId).toBe(`dunning:${SUB_ID}:grace_soft:2026-06-01`);
  });

  it('forwards the truthful lock_reason so the template cannot invent a debt', async () => {
    prisma.store_subscriptions.findUnique.mockResolvedValue(
      afterRow('suspended', 'current_plan_unavailable_at_renewal'),
    );
    prisma.store_subscriptions.findMany.mockResolvedValue([
      candidate('grace_hard'),
    ]);

    await job.handleStateTransitions();

    const [name, data] = emailQueue.add.mock.calls[0];
    expect(name).toBe('subscription.suspended.email');
    expect(data.lockReason).toBe('current_plan_unavailable_at_renewal');
  });

  // ----------------------------------------------------------------------
  // No transition → no email
  // ----------------------------------------------------------------------

  it('does not enqueue when the evaluation applied no transition', async () => {
    prisma.store_subscriptions.findMany.mockResolvedValue([
      candidate('grace_soft'),
    ]);
    prisma.store_subscriptions.findUnique.mockResolvedValue(
      afterRow('grace_soft'),
    );

    await job.handleStateTransitions();

    expect(
      stateService.evaluateAndTransitionForSubscription,
    ).toHaveBeenCalledTimes(1);
    expect(emailQueue.add).not.toHaveBeenCalled();
  });

  it('does not enqueue for landing states without a dunning template', async () => {
    prisma.store_subscriptions.findMany.mockResolvedValue([
      candidate('grace_hard'),
    ]);
    prisma.store_subscriptions.findUnique.mockResolvedValue(
      afterRow('cancelled'),
    );

    await job.handleStateTransitions();

    expect(emailQueue.add).not.toHaveBeenCalled();
  });

  it('does not enqueue when the subscription row vanished after the evaluation', async () => {
    prisma.store_subscriptions.findUnique.mockResolvedValue(null);

    await job.handleStateTransitions();

    expect(emailQueue.add).not.toHaveBeenCalled();
  });

  // ----------------------------------------------------------------------
  // Idempotency: two cron runs, one email per escalation
  // ----------------------------------------------------------------------

  it('two cron runs over the same escalation send ONE email', async () => {
    // Run 1: the subscription is still `active` and the evaluation degrades it.
    prisma.store_subscriptions.findMany.mockResolvedValueOnce([
      candidate('active'),
    ]);
    // Run 2: the batch query now sees it already on the rung, so the
    // evaluation is a no-op and the re-read matches the starting state.
    prisma.store_subscriptions.findMany.mockResolvedValueOnce([
      candidate('grace_soft'),
    ]);
    prisma.store_subscriptions.findUnique.mockResolvedValue(
      afterRow('grace_soft'),
    );

    await job.handleStateTransitions();
    await job.handleStateTransitions();

    expect(
      stateService.evaluateAndTransitionForSubscription,
    ).toHaveBeenCalledTimes(2);
    expect(emailQueue.add).toHaveBeenCalledTimes(1);
  });

  // ----------------------------------------------------------------------
  // Dry-run
  // ----------------------------------------------------------------------

  it('dry-run: logs what it would do and enqueues nothing', async () => {
    gateConfig.isCronDryRun.mockReturnValue(true);
    const logSpy = jest.spyOn((job as any).logger, 'log');

    await job.handleStateTransitions();

    expect(
      stateService.evaluateAndTransitionForSubscription,
    ).not.toHaveBeenCalled();
    expect(emailQueue.add).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        msg: 'DRY_RUN_SKIP',
        job: 'subscription-state-engine',
        wouldEnqueueDunningEmail: false,
      }),
    );
  });

  // ----------------------------------------------------------------------
  // The transition is the truth; the email is only a notification
  // ----------------------------------------------------------------------

  it('a failing enqueue does NOT abort the escalation nor the batch', async () => {
    prisma.store_subscriptions.findMany.mockResolvedValue([
      candidate('active'),
      { id: 11, state: 'active' },
    ]);
    emailQueue.add.mockRejectedValue(new Error('redis down'));

    await expect(job.handleStateTransitions()).resolves.toBeUndefined();

    // Both transitions were applied even though every enqueue blew up.
    expect(
      stateService.evaluateAndTransitionForSubscription,
    ).toHaveBeenCalledTimes(2);
    expect(
      stateService.evaluateAndTransitionForSubscription,
    ).toHaveBeenNthCalledWith(1, SUB_ID);
    expect(
      stateService.evaluateAndTransitionForSubscription,
    ).toHaveBeenNthCalledWith(2, 11);
    expect(emailQueue.add).toHaveBeenCalledTimes(2);
  });

  it('notifies an escalation that committed before the evaluation errored out', async () => {
    // The evaluation degraded the store and only then threw on a later rule.
    // The degradation is real, so the customer must still be told.
    stateService.evaluateAndTransitionForSubscription.mockRejectedValue(
      new Error('later rule blew up'),
    );

    await expect(job.handleStateTransitions()).resolves.toBeUndefined();

    expect(emailQueue.add).toHaveBeenCalledTimes(1);
    expect(emailQueue.add.mock.calls[0][0]).toBe('dunning.soft.email');
  });

  it('a failing re-read does not break the batch', async () => {
    prisma.store_subscriptions.findUnique.mockRejectedValue(
      new Error('db hiccup'),
    );

    await expect(job.handleStateTransitions()).resolves.toBeUndefined();

    expect(
      stateService.evaluateAndTransitionForSubscription,
    ).toHaveBeenCalledTimes(1);
    expect(emailQueue.add).not.toHaveBeenCalled();
  });

  it('no candidates: no evaluation, no email', async () => {
    prisma.store_subscriptions.findMany.mockResolvedValue([]);

    await job.handleStateTransitions();

    expect(
      stateService.evaluateAndTransitionForSubscription,
    ).not.toHaveBeenCalled();
    expect(emailQueue.add).not.toHaveBeenCalled();
  });
});

describe('SubscriptionStateEngineJob · store team email on suspension (S8.5)', () => {
  it('asks the subscription_suspended flow once per period, so the store may mail its team', async () => {
    const prisma = {
      store_subscriptions: {
        findMany: jest.fn().mockResolvedValue([{ id: 42, state: 'grace_hard' }]),
        findUnique: jest.fn().mockResolvedValue({
          store_id: 9,
          state: 'suspended',
          lock_reason: null,
          current_period_end: new Date('2026-06-01T00:00:00.000Z'),
          plan: { id: 7, name: 'Plan Pro' },
        }),
      },
    };
    const notifications = { createAndBroadcast: jest.fn().mockResolvedValue(null) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SubscriptionStateEngineJob,
        { provide: GlobalPrismaService, useValue: prisma },
        { provide: SubscriptionStateService, useValue: { evaluateAndTransitionForSubscription: jest.fn() } },
        { provide: SubscriptionGateConfig, useValue: { isCronDryRun: () => false } },
        { provide: getQueueToken('email-notifications'), useValue: { add: jest.fn().mockResolvedValue(undefined) } },
        { provide: NotificationsService, useValue: notifications },
      ],
    }).compile();

    await module.get(SubscriptionStateEngineJob).handleStateTransitions();

    expect(notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
    const [store_id, type, title, , data, options] = notifications.createAndBroadcast.mock.calls[0];
    expect([store_id, type, title]).toEqual([9, 'subscription_suspended', 'Suscripción suspendida']);
    expect(data).toMatchObject({ subscription_id: 42 });
    expect(options).toEqual({ dedupe_key: 'subscription_suspended:42:2026-06-01' });
  });

  it('other escalations do not ask it, and a failure never breaks the dunning email', async () => {
    const prisma = {
      store_subscriptions: {
        findMany: jest.fn().mockResolvedValue([{ id: 42, state: 'grace_hard' }]),
        findUnique: jest.fn().mockResolvedValue({
          store_id: 9,
          state: 'suspended',
          lock_reason: null,
          current_period_end: new Date('2026-06-01T00:00:00.000Z'),
          plan: null,
        }),
      },
    };
    const queue = { add: jest.fn().mockResolvedValue(undefined) };
    const notifications = { createAndBroadcast: jest.fn().mockRejectedValue(new Error('db down')) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SubscriptionStateEngineJob,
        { provide: GlobalPrismaService, useValue: prisma },
        { provide: SubscriptionStateService, useValue: { evaluateAndTransitionForSubscription: jest.fn() } },
        { provide: SubscriptionGateConfig, useValue: { isCronDryRun: () => false } },
        { provide: getQueueToken('email-notifications'), useValue: queue },
        { provide: NotificationsService, useValue: notifications },
      ],
    }).compile();

    await expect(module.get(SubscriptionStateEngineJob).handleStateTransitions()).resolves.toBeUndefined();
    expect(queue.add).toHaveBeenCalledTimes(1);

    prisma.store_subscriptions.findUnique.mockResolvedValue({
      store_id: 9,
      state: 'grace_soft',
      lock_reason: null,
      current_period_end: null,
      plan: null,
    });
    prisma.store_subscriptions.findMany.mockResolvedValue([{ id: 42, state: 'active' }]);
    notifications.createAndBroadcast.mockClear();
    await module.get(SubscriptionStateEngineJob).handleStateTransitions();
    expect(notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  // Real hub + real flow policy (no mock on createAndBroadcast):
  // `subscription_suspended` is locked and `email_only`, so an existing store
  // (no rows, email off) never gets a bell row, SSE, push or email; with the
  // team email turned on, only the email is queued and still no bell row.
  it('through the real hub, subscription_suspended never writes a bell row and only mails when enabled', async () => {
    const buildRealRun = async (rows: Array<Record<string, unknown>>) => {
      const bellCreate = jest.fn().mockResolvedValue({ id: 1, created_at: new Date() });
      const sse = { push: jest.fn() };
      const push = { sendToStore: jest.fn().mockResolvedValue(undefined) };
      const dispatcher = { queueBroadcastEmail: jest.fn().mockResolvedValue(undefined), notify: jest.fn() };
      const prisma = {
        store_subscriptions: {
          findMany: jest.fn().mockResolvedValue([{ id: 42, state: 'grace_hard' }]),
          findUnique: jest.fn().mockResolvedValue({
            store_id: 9,
            state: 'suspended',
            lock_reason: null,
            current_period_end: new Date('2026-06-01T00:00:00.000Z'),
            plan: { id: 7, name: 'Plan Pro' },
          }),
        },
        store_notification_flows: { findMany: jest.fn().mockResolvedValue(rows) },
        store_settings: { findFirst: jest.fn().mockResolvedValue({ settings: { notifications: { sound_id: 'chime' } } }) },
        notifications: { create: bellCreate },
      };
      const redis = { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue('OK') };
      const policy = new NotificationFlowPolicyService(prisma as any, redis as any);
      const hub = new NotificationsService(
        {} as any,
        prisma as any,
        sse as any,
        push as any,
        dispatcher as any,
        policy,
        {} as any,
      );
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          SubscriptionStateEngineJob,
          { provide: GlobalPrismaService, useValue: prisma },
          { provide: SubscriptionStateService, useValue: { evaluateAndTransitionForSubscription: jest.fn() } },
          { provide: SubscriptionGateConfig, useValue: { isCronDryRun: () => false } },
          { provide: getQueueToken('email-notifications'), useValue: { add: jest.fn().mockResolvedValue(undefined) } },
          { provide: NotificationsService, useValue: hub },
        ],
      }).compile();

      await module.get(SubscriptionStateEngineJob).handleStateTransitions();
      return { bellCreate, sse, push, dispatcher };
    };

    const existingStore = await buildRealRun([]);
    expect(existingStore.bellCreate).not.toHaveBeenCalled();
    expect(existingStore.sse.push).not.toHaveBeenCalled();
    expect(existingStore.push.sendToStore).not.toHaveBeenCalled();
    expect(existingStore.dispatcher.queueBroadcastEmail).not.toHaveBeenCalled();
    expect(existingStore.dispatcher.notify).not.toHaveBeenCalled();

    const withTeamEmail = await buildRealRun([
      { flow_key: 'subscription_suspended', email_enabled: true },
    ]);
    expect(withTeamEmail.bellCreate).not.toHaveBeenCalled();
    expect(withTeamEmail.sse.push).not.toHaveBeenCalled();
    expect(withTeamEmail.push.sendToStore).not.toHaveBeenCalled();
    expect(withTeamEmail.dispatcher.queueBroadcastEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        store_id: 9,
        flow_key: 'subscription_suspended',
        notification: null,
        dedupe_key: 'subscription_suspended:42:2026-06-01',
      }),
    );
  });
});
