import { PromotionalApplyService } from './promotional-apply.service';
import { Prisma } from '@prisma/client';
import { SubscriptionProrationService } from './subscription-proration.service';
import { SubscriptionStateService } from './subscription-state.service';

/**
 * Unit tests for PromotionalApplyService.
 * Focus: union-of-max semantics (never subtracts), promo_priority conflict
 * resolution, resolved_features/promotional_plan_id persistence, and — since
 * the reactivation seam landed — the guarantee that redeeming a coupon or
 * granting a free plan ALWAYS leaves the store operational.
 */
describe('PromotionalApplyService', () => {
  let service: PromotionalApplyService;
  let prismaMock: any;
  let resolverMock: any;
  let eventEmitterMock: any;
  let redisMock: any;
  let evaluatorMock: any;
  let stateServiceMock: any;

  const ELIGIBLE_CARD = {
    id: 900,
    type: 'card',
    state: 'active',
    provider_token: 'tok_test_x',
    provider_payment_source_id: 'ps_test_x',
    cof_registered_at: new Date('2026-01-01T00:00:00.000Z'),
    expiry_month: '12',
    expiry_year: '2999',
    consecutive_failures: 0,
    is_default: true,
  };

  const baseFlags = {
    text_generation: {
      enabled: true,
      monthly_tokens_cap: 200000,
      degradation: 'warn',
    },
    streaming_chat: {
      enabled: true,
      daily_messages_cap: 200,
      degradation: 'warn',
    },
    tool_agents: { enabled: false, tools_allowed: [], degradation: 'block' },
  };

  beforeEach(() => {
    prismaMock = {
      subscription_plans: { findUnique: jest.fn() },
      store_subscriptions: {
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    prismaMock.$queryRaw = jest.fn(async () => [{ id: 1 }]);
    prismaMock.subscription_invoices = {
      findMany: jest.fn(async () => []),
      findFirst: jest.fn(async () => null),
    };
    prismaMock.$transaction = jest.fn(async (cb: any) => cb(prismaMock));
    resolverMock = { invalidate: jest.fn().mockResolvedValue(undefined) };
    eventEmitterMock = { emit: jest.fn() };
    redisMock = { del: jest.fn().mockResolvedValue(1) };
    evaluatorMock = {
      evaluate: jest.fn().mockResolvedValue({
        promo_plan_id: 99,
        promo_plan_code: 'black-friday',
        eligible: true,
        reasons_blocked: [],
      }),
    };
    stateServiceMock = {
      transition: jest.fn().mockResolvedValue({}),
      ensureOperationalInTx: jest.fn(async () => ({
        finalState: 'active',
        path: ['active'],
      })),
      announceOperational: jest.fn(async () => undefined),
    };

    service = new PromotionalApplyService(
      prismaMock,
      resolverMock,
      eventEmitterMock,
      redisMock,
      evaluatorMock,
      stateServiceMock,
    );
  });

  function promoPlan(overrides: any = {}) {
    return {
      id: 99,
      code: 'black-friday',
      is_promotional: true,
      promo_priority: 10,
      ai_feature_flags: {
        text_generation: {
          enabled: true,
          monthly_tokens_cap: 500000,
          degradation: 'warn',
        },
        tool_agents: {
          enabled: true,
          tools_allowed: ['a', 'b'],
          degradation: 'warn',
        },
      },
      ...overrides,
    };
  }

  function subFixture(overrides: any = {}) {
    return {
      id: 1,
      store_id: 10,
      state: 'active',
      promotional_plan_id: null,
      promotional_plan: null,
      plan: { ai_feature_flags: baseFlags },
      partner_override: null,
      ...overrides,
    };
  }

  /**
   * In-memory harness around the REAL `SubscriptionStateService`, so these
   * tests exercise the actual reactivation seam (route resolution, per-hop
   * audit rows, exit guard, period window) instead of a stub that always
   * answers "active". A stub could not have caught the incident these tests
   * exist for: the old code simply never called the state service at all.
   */
  function makeStateHarness(initialState: string) {
    const row: any = {
      id: 1,
      store_id: 10,
      state: initialState,
      plan_id: 5,
      current_period_end: null,
      scheduled_cancel_at: null,
    };
    const events: any[] = [];

    const tx: any = {
      $queryRaw: jest.fn(async () => [
        {
          id: row.id,
          state: row.state,
          plan_id: row.plan_id,
          current_period_end: row.current_period_end,
          scheduled_cancel_at: row.scheduled_cancel_at,
        },
      ]),
      store_subscriptions: {
        findUniqueOrThrow: jest.fn(async () => ({ ...row })),
        findFirst: jest.fn(async () => ({ ...row })),
        update: jest.fn(async ({ data }: any) => {
          for (const [key, value] of Object.entries(data)) {
            if (value !== undefined) row[key] = value;
          }
          return { ...row };
        }),
      },
      subscription_events: {
        create: jest.fn(async ({ data }: any) => {
          events.push(data);
          return data;
        }),
      },
      subscription_plans: {
        findUnique: jest.fn(async () => ({ billing_cycle: 'monthly' })),
      },
      // Reactivating only turns `auto_renew` on with a card that can renew.
      subscription_payment_methods: {
        findMany: jest.fn(async () => [ELIGIBLE_CARD]),
      },
    };

    const prisma: any = {
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const accessService: any = {
      invalidateCache: jest.fn().mockResolvedValue(undefined),
    };
    const emitter: any = { emit: jest.fn() };

    const stateService = new SubscriptionStateService(
      prisma,
      accessService,
      emitter,
    );

    /** Hops actually written to `subscription_events`, e.g. `cancelled->active`. */
    const hops = () =>
      events
        .filter((e) => e.type === 'state_transition')
        .map((e) => `${e.from_state}->${e.to_state}`);

    return { stateService, row, events, hops, tx, emitter, accessService };
  }

  /**
   * Rebuilds the service under test with the real state service wired in and
   * the store parked in `initialState`.
   */
  function withStoreInState(initialState: string) {
    const harness = makeStateHarness(initialState);
    service = new PromotionalApplyService(
      prismaMock,
      resolverMock,
      eventEmitterMock,
      redisMock,
      evaluatorMock,
      harness.stateService,
    );
    prismaMock.subscription_plans.findUnique.mockResolvedValue(promoPlan());
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      subFixture({ state: initialState }),
    );
    // The coupon runs in one transaction: the one of the store in memory.
    prismaMock.$transaction = jest.fn(async (cb: any) => cb(harness.tx));
    harness.tx.store_subscriptions.findUnique =
      prismaMock.store_subscriptions.findUnique;
    harness.tx.subscription_invoices = prismaMock.subscription_invoices;
    return harness;
  }

  it('apply → union-of-max: caps raised, never subtracted', async () => {
    prismaMock.subscription_plans.findUnique.mockResolvedValue(promoPlan());
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(subFixture());

    await service.apply(10, 99);

    const updateCall = prismaMock.store_subscriptions.update.mock.calls[0][0];
    const resolved = updateCall.data.resolved_features;

    // Max between base 200000 and promo 500000 → 500000.
    expect(resolved.text_generation.monthly_tokens_cap).toBe(500000);
    // OR: base false, promo true → true.
    expect(resolved.tool_agents.enabled).toBe(true);
    // Base streaming_chat preserved.
    expect(resolved.streaming_chat.enabled).toBe(true);
    expect(resolved.streaming_chat.daily_messages_cap).toBe(200);
  });

  it('promo trying to reduce base cap → base wins (union never subtracts)', async () => {
    const lowPromo = promoPlan({
      ai_feature_flags: {
        text_generation: {
          enabled: true,
          monthly_tokens_cap: 50000, // below base 200000
          degradation: 'warn',
        },
      },
    });
    prismaMock.subscription_plans.findUnique.mockResolvedValue(lowPromo);
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(subFixture());

    await service.apply(10, 99);

    const updateCall = prismaMock.store_subscriptions.update.mock.calls[0][0];
    const resolved = updateCall.data.resolved_features;
    expect(resolved.text_generation.monthly_tokens_cap).toBe(200000);
    expect(resolved.text_generation.enabled).toBe(true);
  });

  it('higher-priority existing promo wins over new lower-priority promo', async () => {
    const existingPromo = {
      id: 50,
      promo_priority: 100, // higher than incoming 10
      ai_feature_flags: {
        text_generation: {
          enabled: true,
          monthly_tokens_cap: 999999,
          degradation: 'warn',
        },
      },
      is_promotional: true,
    };
    prismaMock.subscription_plans.findUnique.mockResolvedValue(promoPlan());
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      subFixture({ promotional_plan: existingPromo, promotional_plan_id: 50 }),
    );

    await service.apply(10, 99);

    const updateCall = prismaMock.store_subscriptions.update.mock.calls[0][0];
    expect(updateCall.data.promotional_plan_id).toBe(50);
    expect(
      updateCall.data.resolved_features.text_generation.monthly_tokens_cap,
    ).toBe(999999);
  });

  it('apply sets promotional_applied_at and promotional_plan_id', async () => {
    prismaMock.subscription_plans.findUnique.mockResolvedValue(promoPlan());
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(subFixture());

    await service.apply(10, 99);

    const updateCall = prismaMock.store_subscriptions.update.mock.calls[0][0];
    expect(updateCall.data.promotional_plan_id).toBe(99);
    expect(updateCall.data.promotional_applied_at).toBeInstanceOf(Date);
    expect(resolverMock.invalidate).toHaveBeenCalledWith(10);
    expect(redisMock.del).toHaveBeenCalledWith('sub:features:10');

    const [evtName, payload] = eventEmitterMock.emit.mock.calls[0];
    expect(evtName).toBe('subscription.promotional.applied');
    expect(payload.storeId).toBe(10);
    expect(payload.promoPlanId).toBe(99);
  });

  it('apply on non-promotional plan → throws', async () => {
    prismaMock.subscription_plans.findUnique.mockResolvedValue({
      id: 99,
      is_promotional: false,
    });

    let threw = false;
    try {
      await service.apply(10, 99);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(prismaMock.store_subscriptions.update).not.toHaveBeenCalled();
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Reactivation seam — "no successful activation may leave the store degraded"
  //
  // PRODUCTION INCIDENT: a degraded store activated a free plan with a coupon.
  // The UI said "activado". The store stayed degraded. Root cause: `apply()`
  // gated the state transition on a local REACTIVATABLE_STATES list that
  // excluded `cancelled`/`expired`; when the gate said false the overlay was
  // still written and HTTP 200 returned, without ever touching the state.
  // ──────────────────────────────────────────────────────────────────────────

  describe('ensureOperational seam', () => {
    it('INCIDENT: coupon on a `cancelled` store leaves it active (walked, not jumped)', async () => {
      const h = withStoreInState('cancelled');

      await service.apply(10, 99);

      expect(h.row.state).toBe('active');
      // Terminality of `cancelled` is preserved: the seam WALKS the legal route
      // through `pending_payment`, it never shortcuts straight to `active`.
      expect(h.hops()).toEqual([
        'cancelled->pending_payment',
        'pending_payment->active',
      ]);
    });

    it('INCIDENT: coupon on an `expired` store leaves it active', async () => {
      const h = withStoreInState('expired');

      await service.apply(10, 99);

      expect(h.row.state).toBe('active');
      expect(h.hops()).toEqual([
        'expired->pending_payment',
        'pending_payment->active',
      ]);
    });

    it('regression guard: coupon on `grace_soft` still reactivates in one hop', async () => {
      const h = withStoreInState('grace_soft');

      await service.apply(10, 99);

      expect(h.row.state).toBe('active');
      expect(h.hops()).toEqual(['grace_soft->active']);
      // Recovery must not leave stale dunning columns behind.
      expect(h.row.grace_soft_until).toBeNull();
      expect(h.row.lock_reason).toBeNull();
      expect(h.row.suspend_at).toBeNull();
      expect(h.row.cancel_at).toBeNull();
      expect(h.row.scheduled_cancel_at).toBeNull();
    });

    it('regression guard: coupon on `suspended` still reactivates in one hop', async () => {
      const h = withStoreInState('suspended');

      await service.apply(10, 99);

      expect(h.row.state).toBe('active');
      expect(h.hops()).toEqual(['suspended->active']);
    });

    it('coupon on a `no_plan` store (free-plan grant) leaves it active', async () => {
      const h = withStoreInState('no_plan');

      await service.apply(10, 99);

      expect(h.row.state).toBe('active');
      expect(h.hops()).toEqual(['no_plan->active']);
    });

    it('coupon on an already `active` store: no transition, and the period is the one of the coupon', async () => {
      const h = withStoreInState('active');

      await service.apply(10, 99);

      expect(h.row.state).toBe('active');
      expect(h.hops()).toEqual([]);
      expect(h.emitter.emit).not.toHaveBeenCalled();
      // An explicit `periodEnd` always wins in the seam: the store gets the
      // period of the coupon (see `keepPaidPeriod` for the exception).
      const days = Math.round(
        (h.row.current_period_end.getTime() - Date.now()) / 86400000,
      );
      expect(days).toBe(30);
      // The feature overlay itself is still applied.
      expect(h.row.promotional_plan_id).toBe(99);
    });

    it('the promo window is written by the seam, never by the overlay update', async () => {
      const h = withStoreInState('suspended');

      await service.apply(10, 99);

      const overlayData = h.tx.store_subscriptions.update.mock.calls
        .map(([args]: any) => args.data)
        .find((data: any) => data.promotional_plan_id);
      // No duplicated period/scheduling policy in this service any more.
      expect(overlayData.current_period_start).toBeUndefined();
      expect(overlayData.current_period_end).toBeUndefined();
      expect(overlayData.next_billing_at).toBeUndefined();
      expect(overlayData.grace_soft_until).toBeUndefined();
      expect(overlayData.suspend_at).toBeUndefined();
      expect(overlayData.cancel_at).toBeUndefined();
      // ...but the window IS opened, sized by the promo duration (monthly promo
      // plan with no explicit duration_days → 30 days).
      expect(h.row.current_period_end).toBeInstanceOf(Date);
      const days = Math.round(
        (h.row.current_period_end.getTime() - Date.now()) / 86400000,
      );
      expect(days).toBe(30);
      expect(h.row.auto_renew).toBe(true);
    });

    it('propagates a seam failure instead of reporting a silent success', async () => {
      const h = withStoreInState('cancelled');
      // Simulate the exit guard finding a store that did not come out
      // operational (the invariant the seam exists to enforce).
      h.tx.store_subscriptions.findFirst = jest
        .fn()
        .mockResolvedValue({ state: 'cancelled' });

      await expect(service.apply(10, 99)).rejects.toBeDefined();
      // The overlay must NOT be written when the store is still degraded.
      expect(h.row.promotional_plan_id).toBeUndefined();
    });
  });

  describe('keepPaidPeriod (QUI-1531)', () => {
    const paidUntil = new Date(Date.now() + 300 * 86_400_000);
    beforeEach(() => {
      prismaMock.subscription_plans.findUnique.mockResolvedValue(promoPlan());
    });

    it('keeps the dates of an active store that paid past the coupon', async () => {
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(
        subFixture({ current_period_end: paidUntil }),
      );
      await service.apply(10, 99, { keepPaidPeriod: true });
      expect(stateServiceMock.ensureOperationalInTx).not.toHaveBeenCalled();
      expect(prismaMock.store_subscriptions.update).toHaveBeenCalledTimes(1);
      const { data } = prismaMock.store_subscriptions.update.mock.calls[0][0];
      expect(data.promotional_plan_id).toBe(99);
      expect(data).not.toHaveProperty('current_period_end');
    });

    it('still reactivates a store that is not active', async () => {
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(
        subFixture({ state: 'cancelled', current_period_end: paidUntil }),
      );
      await service.apply(10, 99, { keepPaidPeriod: true });
      expect(stateServiceMock.ensureOperationalInTx).toHaveBeenCalledTimes(1);
    });

    it('without the option nothing changes', async () => {
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(
        subFixture({ current_period_end: paidUntil }),
      );
      await service.apply(10, 99);
      expect(stateServiceMock.ensureOperationalInTx).toHaveBeenCalledTimes(1);
    });
  });

  describe('keepRenewalChoice (QUI-1531)', () => {
    const DAY = 86_400_000;
    const bySuperAdmin = { keepPaidPeriod: true, keepRenewalChoice: true };
    const inDays = (days: number) => new Date(Date.now() + days * DAY);
    // 5 days left, a coupon of 30 and a card that can renew.
    const store = (over: object = {}, state = 'active') => {
      const h = withStoreInState(state);
      const before = {
        current_period_end: inDays(5),
        next_billing_at: inDays(5),
        scheduled_cancel_at: null,
        auto_renew: true,
        metadata: { note: 'x' },
        ...over,
      };
      Object.assign(h.row, before);
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(
        subFixture({ state, ...before }),
      );
      return h;
    };
    const daysLeft = (date: Date) => Math.round((date.getTime() - Date.now()) / DAY);

    it.each(['active', 'trial'])(
      'a scheduled cancellation moves to the new end and nothing turns the renewal on (%s)',
      async (state) => {
        const h = store({ scheduled_cancel_at: inDays(5), auto_renew: false }, state);
        const dates = await service.datesWithCoupon(10, 99);
        await service.apply(10, 99, bySuperAdmin);

        expect(h.row.promotional_plan_id).toBe(99);
        expect(daysLeft(h.row.current_period_end)).toBe(30);
        expect(h.row.scheduled_cancel_at).toEqual(h.row.current_period_end);
        expect(h.row.auto_renew).toBe(false);
        expect(h.row.metadata).toEqual({ note: 'x' });
        // What the window said before adding it.
        expect(daysLeft(dates.period_end)).toBe(30);
        expect(dates.cancels_at).toEqual(dates.period_end);
        expect(dates.next_billing_at).toBeNull();
      },
    );

    it.each([true, false])('auto_renew stays %s without a cancellation', async (auto_renew) => {
      const h = store({ auto_renew });
      const dates = await service.datesWithCoupon(10, 99);
      await service.apply(10, 99, bySuperAdmin);
      expect(h.row.auto_renew).toBe(auto_renew);
      expect(h.row.scheduled_cancel_at).toBeNull();
      expect(daysLeft(h.row.next_billing_at)).toBe(30);
      expect(daysLeft(dates.next_billing_at!)).toBe(30);
    });

    it('a store that was not operational is reactivated as always', async () => {
      const h = store(
        { scheduled_cancel_at: inDays(5), auto_renew: false },
        'suspended',
      );
      expect((await service.datesWithCoupon(10, 99)).cancels_at).toBeNull();
      await service.apply(10, 99, bySuperAdmin);
      expect(h.row.scheduled_cancel_at).toBeNull();
      expect(h.row.auto_renew).toBe(true);
    });

    it('the coupon the store redeems itself keeps voiding the cancellation', async () => {
      const h = store({ scheduled_cancel_at: inDays(5), auto_renew: false });
      await service.apply(10, 99);
      expect(h.row.scheduled_cancel_at).toBeNull();
      expect(h.row.auto_renew).toBe(true);
    });

    it('a trial has no next charge', async () => {
      store({}, 'trial');
      expect((await service.datesWithCoupon(10, 99)).next_billing_at).toBeNull();
    });

    it('announces the dates it keeps when the store paid past the coupon', async () => {
      const [end, charge] = [inDays(300), inDays(301)];
      store({ current_period_end: end, next_billing_at: charge });
      expect(await service.datesWithCoupon(10, 99)).toEqual({
        period_end: end,
        next_billing_at: charge,
        cancels_at: null,
      });
    });
  });

  describe('with the renewal charged ahead (QUI-1531)', () => {
    const DAY = 86_400_000;
    const NOW = new Date('2026-12-30T15:00:00Z');
    const inDays = (days: number) => new Date(NOW.getTime() + days * DAY);
    const bySuperAdmin = {
      keepPaidPeriod: true,
      keepRenewalChoice: true,
      rejectOpenInvoice: true,
    };
    // 1 day left; the next 30 were charged this morning. Coupon of 15 days.
    const store = (couponDays = 15, over: object = {}, state = 'paid') => {
      const h = withStoreInState('active');
      Object.assign(h.row, subFixture(), {
        current_period_start: inDays(-29),
        current_period_end: inDays(1),
        next_billing_at: inDays(31),
        auto_renew: true,
        ...over,
      });
      prismaMock.store_subscriptions.findUnique.mockImplementation(async () => ({ ...h.row }));
      prismaMock.subscription_plans.findUnique.mockResolvedValue(
        promoPlan({ promo_rules: { duration_days: couponDays } }),
      );
      prismaMock.subscription_invoices.findFirst.mockResolvedValue({
        state,
        period_start: inDays(1),
        period_end: inDays(31),
      });
      return h;
    };

    beforeEach(() => {
      jest.useFakeTimers({ now: NOW });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('a shorter coupon keeps the dates and the window says so', async () => {
      const h = store();
      expect(await service.datesWithCoupon(10, 99)).toEqual({
        period_end: inDays(31),
        next_billing_at: inDays(31),
        cancels_at: null,
      });
      await service.apply(10, 99, bySuperAdmin);
      expect(h.row).toMatchObject({
        promotional_plan_id: 99,
        current_period_end: inDays(1),
        next_billing_at: inDays(31),
      });
    });

    it('a longer coupon moves them', async () => {
      const h = store(60);
      expect((await service.datesWithCoupon(10, 99)).next_billing_at).toEqual(inDays(60));
      await service.apply(10, 99, bySuperAdmin);
      expect(h.row.next_billing_at).toEqual(inDays(60));
    });

    it('if it asked to cancel, it leaves when what it paid ends', async () => {
      const h = store(15, { scheduled_cancel_at: inDays(1), auto_renew: false });
      expect(await service.datesWithCoupon(10, 99)).toEqual({
        period_end: inDays(31),
        next_billing_at: null,
        cancels_at: inDays(31),
      });
      await service.apply(10, 99, bySuperAdmin);
      expect(h.row).toMatchObject({
        current_period_end: inDays(31),
        scheduled_cancel_at: inDays(31),
        auto_renew: false,
      });
    });

    it('a charge that was refunded does not count', async () => {
      const h = store(15, {}, 'refunded');
      await service.apply(10, 99, bySuperAdmin);
      expect(h.row.next_billing_at).toEqual(inDays(15));
    });
  });

  describe('with an invoice to pay (QUI-1531)', () => {
    const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);
    const bySuperAdmin = {
      keepPaidPeriod: true,
      keepRenewalChoice: true,
      rejectOpenInvoice: true,
    };
    const owing = (state: string, end: Date) => {
      const h = withStoreInState(state);
      h.row.current_period_end = end;
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(
        subFixture({ state, current_period_end: end }),
      );
      prismaMock.subscription_invoices.findMany.mockResolvedValue([{ id: 70 }]);
      return h;
    };
    const rejected = {
      errorCode: 'PROMO_001',
      message: expect.stringMatching(
        /factura de suscripción por pagar.*«Vender, renovar o cambiar plan»/,
      ),
    };

    it.each([
      ['grace_soft', -5],
      ['suspended', -20],
      ['active', 1],
    ])('the super admin cannot add it and nothing is saved (%s)', async (state, days) => {
      const h = owing(state, inDays(days));
      const before = { ...h.row };
      await expect(service.datesWithCoupon(10, 99)).rejects.toMatchObject(rejected);
      await expect(service.apply(10, 99, bySuperAdmin)).rejects.toMatchObject(rejected);
      expect(h.row).toEqual(before);
      expect(h.events).toEqual([]);
      expect(eventEmitterMock.emit).not.toHaveBeenCalled();
      expect(prismaMock.subscription_invoices.findMany).toHaveBeenLastCalledWith({
        where: { store_subscription_id: 1, state: { in: ['issued', 'overdue'] } },
        select: { id: true },
      });
    });

    it('a store that paid past the coupon keeps its dates, so it can have it', async () => {
      const h = owing('active', inDays(300));
      expect((await service.datesWithCoupon(10, 99)).period_end).toEqual(
        h.row.current_period_end,
      );
      await service.apply(10, 99, bySuperAdmin);
      expect(h.row.promotional_plan_id).toBe(99);
    });

    it('the coupon the store redeems itself does not change', async () => {
      const h = owing('grace_soft', inDays(-5));
      await service.apply(10, 99);
      expect(h.row.state).toBe('active');
      expect(h.emitter.emit).toHaveBeenCalledWith(
        'subscription.state.changed',
        expect.objectContaining({ fromState: 'grace_soft', toState: 'active' }),
      );
    });
  });

  describe('two people at the same time (QUI-1531)', () => {
    it('decides with the dates read after the lock, not with older ones', async () => {
      const h = withStoreInState('active');
      const extended = new Date(Date.now() + 40 * 86_400_000);
      // Someone gives days while the coupon waits for the lock.
      const lock = h.tx.$queryRaw.getMockImplementation();
      h.tx.$queryRaw.mockImplementation(async (...args: unknown[]) => {
        h.row.current_period_end = extended;
        prismaMock.store_subscriptions.findUnique.mockResolvedValue(
          subFixture({ current_period_end: extended }),
        );
        return lock(...args);
      });
      await service.apply(10, 99, { keepPaidPeriod: true });
      expect(h.row.promotional_plan_id).toBe(99);
      expect(h.row.current_period_end).toEqual(extended);
    });

    it('another coupon added meanwhile is not replaced nor renewed by a weaker one', async () => {
      const h = withStoreInState('active');
      const appliedAt = new Date(Date.now() - 5 * 86_400_000);
      prismaMock.subscription_plans.findFirst = jest.fn(async () => promoPlan());
      h.tx.store_subscriptions.findUnique = jest.fn(async () =>
        subFixture({
          promotional_plan: promoPlan({
            id: 50,
            name: 'Amigos',
            promo_rules: { duration_days: 30 },
          }),
          promotional_plan_id: 50,
          promotional_applied_at: appliedAt,
        }),
      );
      const before = { ...h.row };
      await expect(
        service.applyCoupon(10, 'HOLA', 3, { rejectCouponInTheWay: true }),
      ).rejects.toMatchObject({
        errorCode: 'PROMO_001',
        message: expect.stringContaining('ya tiene el cupón «Amigos»'),
      });
      expect(h.row).toEqual(before);
      expect(h.events).toEqual([]);
      expect(eventEmitterMock.emit).not.toHaveBeenCalled();
    });

    it('the same coupon redeemed twice is recorded once', async () => {
      const h = withStoreInState('active');
      prismaMock.subscription_plans.findFirst = jest.fn(async () => promoPlan());
      h.tx.store_subscriptions.findUnique = jest.fn(async () =>
        subFixture({ promotional_plan: promoPlan(), promotional_plan_id: 99 }),
      );
      await service.applyCoupon(10, 'HOLA', 3);
      expect(h.events).toEqual([]);
      expect(eventEmitterMock.emit).not.toHaveBeenCalled();
    });
  });

  describe('a store that already has a coupon (QUI-1531)', () => {
    const DAY = 86_400_000;
    const ago = (days: number) => new Date(Date.now() - days * DAY);
    const current = (over: object = {}) =>
      promoPlan({ id: 50, name: 'Amigos', promo_rules: { duration_days: 30 }, ...over });
    const withCurrent = (appliedAt: Date, over: object = {}) =>
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(
        subFixture({
          promotional_plan: current(over),
          promotional_plan_id: 50,
          promotional_applied_at: appliedAt,
        }),
      );

    it.each([
      ['same priority', 10, true],
      ['lower priority', 11, false],
      ['higher priority', 9, true],
    ])('the current one, still running, with %s', async (_label, priority, stays) => {
      const appliedAt = ago(5);
      withCurrent(appliedAt);
      expect(await service.couponInTheWay(10, priority)).toEqual(
        stays
          ? { name: 'Amigos', until: new Date(appliedAt.getTime() + 30 * DAY) }
          : null,
      );
    });

    it('one without an end stays', async () => {
      withCurrent(ago(500), { promo_rules: {} });
      expect(await service.couponInTheWay(10, 10)).toEqual({ name: 'Amigos', until: null });
    });

    it('one whose days are over is replaced, whatever its priority', async () => {
      prismaMock.subscription_plans.findUnique.mockResolvedValue(promoPlan());
      withCurrent(ago(31), { promo_priority: 100 });
      expect(await service.couponInTheWay(10, 10)).toBeNull();
      await service.apply(10, 99);
      expect(
        prismaMock.store_subscriptions.update.mock.calls[0][0].data.promotional_plan_id,
      ).toBe(99);
    });

    it('nothing is in the way without a coupon', async () => {
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(subFixture());
      expect(await service.couponInTheWay(10, 0)).toBeNull();
    });
  });

  describe('what was paid before the coupon (QUI-1531)', () => {
    const start = new Date('2026-12-01T15:00:00Z');
    const paid = new Date('2026-12-31T15:00:00Z');
    const later = new Date('2027-02-28T15:00:00Z');

    const redeem = async (before: object, end: Date, owed: number[] = []) => {
      const event = jest.fn(async (..._args: any[]) => ({}));
      prismaMock.subscription_events = { create: event };
      prismaMock.subscription_invoices = {
        findMany: jest.fn(async () => owed.map((id) => ({ id }))),
      };
      prismaMock.subscription_plans.findFirst = jest.fn(async () => promoPlan());
      prismaMock.subscription_plans.findUnique.mockResolvedValue(promoPlan());
      const row = subFixture({
        current_period_start: start,
        current_period_end: paid,
        ...before,
      });
      prismaMock.store_subscriptions.findUnique.mockImplementation(async ({ select }: any) =>
        select ? { current_period_end: end } : row,
      );
      await service.applyCoupon(10, 'HOLA', 3);
      expect(event).toHaveBeenCalledTimes(1);
      return event.mock.calls[0][0].data.payload;
    };

    it.each([
      'active',
      'cancelled',
      'expired',
      'suspended',
      'blocked',
      'grace_soft',
      'grace_hard',
    ])('is written down whatever the state of the store (%s)', async (state) => {
      expect((await redeem({ state }, later)).extended_period).toEqual({
        from_start: start.toISOString(),
        from_end: paid.toISOString(),
        to_end: later.toISOString(),
      });
    });

    it('is written down with the invoice the store owed', async () => {
      expect((await redeem({ state: 'grace_soft' }, later, [70])).extended_period).toMatchObject({
        from_end: paid.toISOString(),
        open_invoice_ids: [70],
      });
    });

    it('is written down when the coupon cuts the period', async () => {
      const sooner = new Date('2026-12-20T15:00:00Z');
      expect((await redeem({}, sooner)).extended_period).toMatchObject({
        from_end: paid.toISOString(),
        to_end: sooner.toISOString(),
      });
    });

    it('is saved in the transaction that moves the period, or nothing is', async () => {
      const h = withStoreInState('active');
      Object.assign(h.row, { current_period_start: start, current_period_end: paid });
      prismaMock.subscription_plans.findFirst = jest.fn(async () => promoPlan());
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(
        subFixture({ current_period_start: start, current_period_end: paid }),
      );
      h.tx.store_subscriptions.findUnique = jest.fn(async ({ select }: any) =>
        select
          ? { ...h.row }
          : subFixture({ current_period_start: start, current_period_end: paid }),
      );
      h.tx.subscription_events.create.mockRejectedValueOnce(new Error('cut'));

      await expect(service.applyCoupon(10, 'HOLA', 3)).rejects.toThrow('cut');
      expect(resolverMock.invalidate).not.toHaveBeenCalled();
      expect(eventEmitterMock.emit).not.toHaveBeenCalled();

      await service.applyCoupon(10, 'HOLA', 3);
      const saved = h.events.filter((e) => e.type === 'promotional_applied');
      expect(saved).toHaveLength(1);
      expect(saved[0].payload.promo_plan_id).toBe(99);
      expect(prismaMock.store_subscriptions.update).not.toHaveBeenCalled();
    });

    it.each([
      ['the period did not move', {}, paid],
      ['the store never had a period', { current_period_end: null }, later],
    ])('is not written down if %s', async (_label, before, end) => {
      expect(await redeem(before, end)).not.toHaveProperty('extended_period');
    });

    describe('coupon of 60 days and then an upgrade from $100.000 to $200.000', () => {
      const DAY = 86_400_000;
      const NOW = new Date('2026-12-30T15:00:00Z');
      const bySuperAdmin = {
        keepPaidPeriod: true,
        keepRenewalChoice: true,
        rejectOpenInvoice: true,
        rejectCouponInTheWay: true,
      };
      const charge = async (
        state: string,
        daysLeft: number,
        {
          owed = [] as number[],
          paidLater = [] as number[],
          options = {},
          couponDays = 60,
          prepaid = false,
        } = {},
      ) => {
        const h = withStoreInState(state);
        const plan = (id: number) => ({
          id,
          code: `plan-${id}`,
          name: `Plan ${id}`,
          base_price: new Prisma.Decimal(id === 5 ? 100_000 : 200_000),
          max_partner_margin_pct: null,
          billing_cycle: 'monthly',
        });
        const end = new Date(NOW.getTime() + daysLeft * DAY);
        Object.assign(h.row, {
          ...subFixture({ state }),
          plan: { ...plan(5), ai_feature_flags: baseFlags },
          plan_id: 5,
          paid_plan_id: 5,
          current_period_start: new Date(end.getTime() - 30 * DAY),
          current_period_end: end,
          next_billing_at: new Date(end.getTime() + (prepaid ? 30 * DAY : 0)),
        });
        prismaMock.subscription_invoices.findFirst.mockImplementation(async ({ where }: any) =>
          prepaid && where.OR
            ? {
                state: 'paid',
                period_start: end,
                period_end: new Date(end.getTime() + 30 * DAY),
              }
            : null,
        );
        const coupon = promoPlan({ promo_rules: { duration_days: couponDays } });
        prismaMock.subscription_plans.findFirst = jest.fn(async () => coupon);
        prismaMock.subscription_plans.findUnique.mockImplementation(async ({ where }: any) =>
          where.id === 99 ? coupon : plan(where.id),
        );
        prismaMock.store_subscriptions.findUnique.mockImplementation(async () => ({ ...h.row }));
        prismaMock.subscription_invoices.findMany.mockImplementation(async ({ where }: any) =>
          (where.state === 'paid' ? paidLater : owed).map((id) => ({ id })),
        );

        await service.applyCoupon(10, 'HOLA', 3, options);
        expect(h.row.state).toBe('active');
        if (!prepaid) {
          expect(h.row.current_period_end.getTime()).toBeGreaterThan(NOW.getTime() + 30 * DAY);
        }

        const proration = new SubscriptionProrationService(
          {
            ...prismaMock,
            store_subscription_rewards: { findMany: async () => [] },
            subscription_events: {
              findMany: async () =>
                h.events
                  .filter((e) => e.type === 'promotional_applied')
                  .map((e) => ({ payload: e.payload, created_at: NOW })),
            },
          } as any,
          {
            computePricing: (input: any) => ({
              base_price: input.plan.base_price,
              margin_pct: new Prisma.Decimal(0),
              margin_amount: new Prisma.Decimal(0),
              fixed_surcharge: new Prisma.Decimal(0),
              effective_price: input.plan.base_price,
              partner_org_id: null,
            }),
          } as any,
          {} as any,
          {} as any,
          {} as any,
        );
        const preview = await proration.preview(1, 6);
        expect(preview.kind).toBe('upgrade');
        return preview.proration_amount;
      };

      beforeEach(() => {
        jest.useFakeTimers({ now: NOW });
      });
      afterEach(() => {
        jest.useRealTimers();
      });

      it.each(['cancelled', 'expired', 'suspended', 'blocked', 'grace_soft', 'grace_hard'])(
        'nothing paid is left: it pays the full price (%s, ended 5 days ago)',
        async (state) => {
          expect(await charge(state, -5, { options: bySuperAdmin })).toBe('200000.00');
          expect(await charge(state, -5)).toBe('200000.00');
        },
      );

      it('cancelled with 6 paid days left: only those count', async () => {
        expect(await charge('cancelled', 6, { options: bySuperAdmin })).toBe('180000.00');
      });

      it.each([
        ['the super admin, 15 days', bySuperAdmin, 15, '100000.00'],
        ['the super admin, 60 days', bySuperAdmin, 60, '100000.00'],
        ['the store itself, 30 days', {}, 30, '100000.00'],
        ['the store itself, 60 days', {}, 60, '100000.00'],
      ])(
        'the renewal was charged ahead: that whole month counts (%s)',
        async (_label, options, couponDays, expected) => {
          expect(await charge('active', 1, { options, couponDays, prepaid: true })).toBe(expected);
        },
      );

      it('owing an invoice: the coupon counts as paid only if it was paid later', async () => {
        expect(await charge('grace_soft', -5, { owed: [70] })).toBe('200000.00');
        expect(await charge('grace_soft', -5, { owed: [70], paidLater: [70] })).toBe('100000.00');
      });
    });
  });
});
