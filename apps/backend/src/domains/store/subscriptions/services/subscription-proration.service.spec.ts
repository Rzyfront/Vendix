import { Prisma } from '@prisma/client';
import { SubscriptionProrationService } from './subscription-proration.service';
import { couponExtensionPayload } from '../types/reward-plan';

/**
 * Unit tests for SubscriptionProrationService.
 * Focus: preview upgrade (charge > 0), downgrade (credit), same-tier (0),
 * and apply() emitting plan_changed event.
 */
describe('SubscriptionProrationService', () => {
  let service: SubscriptionProrationService;
  let prismaMock: any;
  let billingMock: any;
  let stateMock: any;
  let eventEmitterMock: any;
  let redisMock: any;

  beforeEach(() => {
    prismaMock = {
      store_subscriptions: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      subscription_plans: {
        findUnique: jest.fn(),
      },
      subscription_invoices: {
        findFirst: jest.fn(),
      },
      store_subscription_rewards: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      subscription_events: {
        create: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn(async (cb: any) => cb(prismaMock)),
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
    };

    billingMock = {
      computePricing: jest.fn(),
      issueInvoice: jest.fn().mockResolvedValue(null),
    };

    stateMock = {
      transition: jest.fn(),
      resolveAutoRenewForReactivation: jest
        .fn()
        .mockResolvedValue({ auto_renew: false }),
    };
    eventEmitterMock = { emit: jest.fn() };
    redisMock = { del: jest.fn().mockResolvedValue(1) };

    service = new SubscriptionProrationService(
      prismaMock,
      billingMock,
      stateMock,
      eventEmitterMock,
      redisMock,
    );
  });

  function subFixture(overrides: any = {}) {
    const now = new Date();
    return {
      id: 1,
      store_id: 10,
      plan_id: 5,
      state: 'active',
      trial_ends_at: null,
      metadata: null,
      current_period_start: new Date(now.getTime() - 10 * 86400000), // 10d ago
      current_period_end: new Date(now.getTime() + 20 * 86400000), // 20d ahead
      plan: {
        id: 5,
        code: 'pro',
        name: 'Pro',
        base_price: new Prisma.Decimal(100),
        max_partner_margin_pct: null,
        billing_cycle: 'monthly',
      },
      partner_override: null,
      ...overrides,
    };
  }

  it('preview upgrade → proration_amount > 0, kind=upgrade', async () => {
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(subFixture());
    prismaMock.subscription_plans.findUnique.mockResolvedValue({
      id: 6,
      code: 'business',
      name: 'Business',
      base_price: new Prisma.Decimal(200),
      max_partner_margin_pct: null,
      billing_cycle: 'monthly',
    });
    // ADR-3: computePricing is called once (for new plan only).
    // The baseline comes from getPaidBaseline() → defaultPaidInvoice (total=100).
    billingMock.computePricing.mockReturnValueOnce({
      base_price: new Prisma.Decimal(200),
      margin_pct: new Prisma.Decimal(0),
      margin_amount: new Prisma.Decimal(0),
      fixed_surcharge: new Prisma.Decimal(0),
      effective_price: new Prisma.Decimal(200),
      partner_org_id: null,
    });

    const preview = await service.preview(1, 6);

    expect(preview.kind).toBe('upgrade');
    expect(Number(preview.proration_amount)).toBeGreaterThan(0);
    expect(preview.invoice_to_issue).not.toBeNull();
    expect(preview.credit_to_apply_next_cycle).toBe('0.00');
  });

  it('preview downgrade → charges destination plan price without credit', async () => {
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      subFixture({ paid_plan_id: 5 }),
    );
    prismaMock.subscription_plans.findUnique.mockImplementation(
      async ({ where }: any) => {
        if (where.id === 5) {
          return {
            id: 5,
            code: 'pro',
            name: 'Pro',
            base_price: new Prisma.Decimal(100),
            max_partner_margin_pct: null,
            billing_cycle: 'monthly',
          };
        }
        return {
          id: 4,
          code: 'starter',
          name: 'Starter',
          base_price: new Prisma.Decimal(50),
          max_partner_margin_pct: null,
          billing_cycle: 'monthly',
        };
      },
    );
    billingMock.computePricing.mockImplementation((input: any) => ({
      base_price: input.plan.base_price,
      margin_pct: new Prisma.Decimal(0),
      margin_amount: new Prisma.Decimal(0),
      fixed_surcharge: new Prisma.Decimal(0),
      effective_price: input.plan.base_price,
      partner_org_id: null,
    }));

    const preview = await service.preview(1, 4);

    expect(preview.kind).toBe('downgrade');
    expect(preview.proration_amount).toBe('50.00');
    expect(preview.credit_to_apply_next_cycle).toBe('0.00');
    expect(preview.invoice_to_issue?.total).toBe('50.00');
  });

  it.each<[string, string, number]>([
    ['monthly', '200000', 29],
    ['quarterly', '450000', 89],
    ['semiannual', '780000', 179],
    ['annual', '1290000', 364],
    ['lifetime', '5000000', 36500],
  ])(
    'preview %s to monthly downgrade charges the monthly target price',
    async (sourceCycle, sourcePrice, daysRemaining) => {
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(
        subFixture({
          paid_plan_id: 10,
          plan_id: 10,
          current_period_start: new Date(Date.now() - 86400000),
          current_period_end: new Date(Date.now() + daysRemaining * 86400000),
          plan: {
            id: 10,
            code: `pro_${sourceCycle}`,
            name: `Pro ${sourceCycle}`,
            base_price: new Prisma.Decimal(sourcePrice),
            max_partner_margin_pct: null,
            billing_cycle: sourceCycle,
          },
        }),
      );
      prismaMock.subscription_plans.findUnique.mockImplementation(
        async ({ where }: any) => {
          if (where.id === 10) {
            return {
              id: 10,
              code: `pro_${sourceCycle}`,
              base_price: new Prisma.Decimal(sourcePrice),
              max_partner_margin_pct: null,
              billing_cycle: sourceCycle,
            };
          }
          return {
            id: 20,
            code: 'pro_monthly',
            name: 'Pro_monthly',
            base_price: new Prisma.Decimal('119000'),
            max_partner_margin_pct: null,
            billing_cycle: 'monthly',
          };
        },
      );
      billingMock.computePricing.mockImplementation((input: any) => ({
        base_price: input.plan.base_price,
        margin_pct: new Prisma.Decimal(0),
        margin_amount: new Prisma.Decimal(0),
        fixed_surcharge: new Prisma.Decimal(0),
        effective_price: input.plan.base_price,
        partner_org_id: null,
      }));

      const preview = await service.preview(1, 20);

      expect(preview.kind).toBe('downgrade');
      expect(preview.proration_amount).toBe('119000.00');
      expect(preview.credit_to_apply_next_cycle).toBe('0.00');
      expect(preview.invoice_to_issue?.total).toBe('119000.00');
      expect(preview.invoice_to_issue?.line_items[0].meta.plan_id).toBe(20);
      expect(preview.invoice_to_issue?.line_items[0].meta.billing_cycle).toBe(
        'monthly',
      );
    },
  );

  it('calculateProration clamps direction correctly for same-price diff=0', () => {
    const res = service.calculateProration(
      { effective_price: new Prisma.Decimal(100) },
      { effective_price: new Prisma.Decimal(100) },
      15,
      30,
    );
    expect(res.prorationAmount.toFixed(2)).toBe('0.00');
    // diff=0 returns 'credit' (not > 0)
    expect(res.direction).toBe('credit');
  });

  // S3.4 — Trial → free plan swap (targetIsFree=true). It is immediate and
  // starts a fresh free cycle; remaining trial days are not carried over.
  it('preview during active trial to free is immediate with proration_amount=0', async () => {
    const trialEndsAt = new Date(Date.now() + 5 * 86400000); // +5d
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      subFixture({ state: 'trial', trial_ends_at: trialEndsAt }),
    );
    prismaMock.subscription_plans.findUnique.mockResolvedValue({
      id: 6,
      code: 'free',
      name: 'Free',
      base_price: new Prisma.Decimal(0),
      is_free: true,
      max_partner_margin_pct: null,
      billing_cycle: 'monthly',
    });
    // Target is a free plan → computePricing returns effective_price=0.
    billingMock.computePricing.mockReturnValueOnce({
      base_price: new Prisma.Decimal(0),
      margin_pct: new Prisma.Decimal(0),
      margin_amount: new Prisma.Decimal(0),
      fixed_surcharge: new Prisma.Decimal(0),
      effective_price: new Prisma.Decimal(0),
      partner_org_id: null,
    });

    const preview = await service.preview(1, 6);

    expect(preview.kind).toBe('trial_plan_swap');
    expect(preview.mode).toBe('trial_plan_swap');
    expect(preview.proration_amount).toBe('0.00');
    expect(preview.invoice_to_issue).toBeNull();
    expect(preview.applies_immediately).toBe(true);
    expect(preview.credit_to_apply_next_cycle).toBe('0.00');
    expect(preview.days_remaining).toBe(0);
    expect(preview.cycle_days).toBe(30);
    expect(preview.trial_swap).toBeUndefined();
    expect(new Date(preview.effective_at ?? '').getTime()).toBeLessThan(
      trialEndsAt.getTime(),
    );
  });

  it('preview when state=active does NOT enter trial_plan_swap branch', async () => {
    const trialEndsAt = new Date(Date.now() + 5 * 86400000);
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      subFixture({ state: 'active', trial_ends_at: trialEndsAt }),
    );
    prismaMock.subscription_plans.findUnique.mockResolvedValue({
      id: 6,
      code: 'business',
      name: 'Business',
      base_price: new Prisma.Decimal(200),
      max_partner_margin_pct: null,
      billing_cycle: 'monthly',
    });
    // ADR-3: one computePricing call (new plan). Baseline=100 from defaultPaidInvoice.
    billingMock.computePricing.mockReturnValueOnce({
      base_price: new Prisma.Decimal(200),
      margin_pct: new Prisma.Decimal(0),
      margin_amount: new Prisma.Decimal(0),
      fixed_surcharge: new Prisma.Decimal(0),
      effective_price: new Prisma.Decimal(200),
      partner_org_id: null,
    });

    const preview = await service.preview(1, 6);

    expect(preview.kind).toBe('upgrade');
    expect(preview.kind).not.toBe('trial_plan_swap');
    expect(Number(preview.proration_amount)).toBeGreaterThan(0);
  });

  it('preview when trial_ends_at expired falls back to regular kind (not trial_plan_swap)', async () => {
    const trialEndsAt = new Date(Date.now() - 86400000); // -1d (already ended)
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      subFixture({ state: 'trial', trial_ends_at: trialEndsAt }),
    );
    prismaMock.subscription_plans.findUnique.mockResolvedValue({
      id: 6,
      code: 'free',
      name: 'Free',
      base_price: new Prisma.Decimal(0),
      is_free: true, // even with is_free=true, expired trial → not trial_plan_swap
      max_partner_margin_pct: null,
      billing_cycle: 'monthly',
    });
    // ADR-3: one computePricing call.
    billingMock.computePricing.mockReturnValueOnce({
      base_price: new Prisma.Decimal(0),
      margin_pct: new Prisma.Decimal(0),
      margin_amount: new Prisma.Decimal(0),
      fixed_surcharge: new Prisma.Decimal(0),
      effective_price: new Prisma.Decimal(0),
      partner_org_id: null,
    });

    const preview = await service.preview(1, 6);
    expect(preview.kind).not.toBe('trial_plan_swap');
  });

  it('apply on trial_plan_swap activates free plan with a fresh cycle and skips invoice', async () => {
    const trialEndsAt = new Date(Date.now() + 5 * 86400000);
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(
      subFixture({ state: 'trial', trial_ends_at: trialEndsAt }),
    );
    prismaMock.subscription_plans.findUnique.mockResolvedValue({
      id: 6,
      code: 'free',
      name: 'Free',
      base_price: new Prisma.Decimal(0),
      is_free: true,
      max_partner_margin_pct: null,
      billing_cycle: 'monthly',
    });
    // Free plan → effective_price=0, margin_amount=0 → targetIsFree=true → trial_plan_swap path.
    billingMock.computePricing.mockReturnValue({
      base_price: new Prisma.Decimal(0),
      margin_pct: new Prisma.Decimal(0),
      margin_amount: new Prisma.Decimal(0),
      fixed_surcharge: new Prisma.Decimal(0),
      effective_price: new Prisma.Decimal(0),
      partner_org_id: null,
    });
    prismaMock.store_subscriptions.update.mockResolvedValue({ id: 1 });

    await service.apply(1, 6);

    // Invoice MUST NOT be issued during trial swap.
    expect(billingMock.issueInvoice).not.toHaveBeenCalled();

    const updateArg = prismaMock.store_subscriptions.update.mock.calls[0][0];
    expect(updateArg.data.state).toBe('active');
    expect(updateArg.data.plan_id).toBe(6);
    expect(updateArg.data.paid_plan_id).toBe(6);
    expect(updateArg.data.trial_ends_at).toBeNull();
    expect(updateArg.data.auto_renew).toBe(false);
    expect(updateArg.data.current_period_start).toBeInstanceOf(Date);
    expect(updateArg.data.current_period_end).toBeInstanceOf(Date);
    expect(updateArg.data.current_period_end.getTime()).toBeGreaterThan(
      updateArg.data.current_period_start.getTime(),
    );

    const transitionArg = prismaMock.subscription_events.create.mock.calls[0][0];
    expect(transitionArg.data.type).toBe('state_transition');
    expect(transitionArg.data.from_state).toBe('trial');
    expect(transitionArg.data.to_state).toBe('active');

    // The plan_changed event must carry mode=trial_plan_swap.
    const evtArg = prismaMock.subscription_events.create.mock.calls[1][0];
    expect(evtArg.data.type).toBe('plan_changed');
    expect(evtArg.data.payload.mode).toBe('trial_plan_swap');
    expect(evtArg.data.payload.proration_amount).toBe('0.00');
    expect(evtArg.data.payload.applies_immediately).toBe(true);

    // Bus event mirrors the kind.
    const [eventName, eventPayload] = eventEmitterMock.emit.mock.calls[0];
    expect(eventName).toBe('subscription.plan.changed');
    expect(eventPayload.kind).toBe('trial_plan_swap');
    expect(eventPayload.mode).toBe('trial_plan_swap');
    expect(eventPayload.appliesImmediately).toBe(true);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // ADR-3: getPaidBaseline
  // ──────────────────────────────────────────────────────────────────────────

  describe('getPaidBaseline', () => {
    it('returns computed effectivePrice/basePrice/marginAmount from the paid plan', async () => {
      prismaMock.subscription_plans.findUnique.mockResolvedValue({
        id: 5,
        code: 'pro',
        name: 'Pro',
        base_price: new Prisma.Decimal(100),
        max_partner_margin_pct: null,
        billing_cycle: 'monthly',
      });
      billingMock.computePricing.mockReturnValue({
        base_price: new Prisma.Decimal(100),
        margin_pct: new Prisma.Decimal(20),
        margin_amount: new Prisma.Decimal(20),
        fixed_surcharge: new Prisma.Decimal(0),
        effective_price: new Prisma.Decimal(120),
        partner_org_id: 7,
      });

      const baseline = await service.getPaidBaseline(1, 5);

      expect(baseline).not.toBeNull();
      expect(baseline!.effectivePrice.toFixed(2)).toBe('120.00');
      expect(baseline!.basePrice.toFixed(2)).toBe('100.00');
      expect(baseline!.marginAmount.toFixed(2)).toBe('20.00');
      expect(baseline!.planId).toBe(5);
    });

    it('returns null when no paid plan id exists', async () => {
      const baseline = await service.getPaidBaseline(1, null);

      expect(baseline).toBeNull();
    });

    it('returns null when the paid plan row no longer exists', async () => {
      prismaMock.subscription_plans.findUnique.mockResolvedValue(null);

      const baseline = await service.getPaidBaseline(1, 5);

      expect(baseline).toBeNull();
    });

    it('uses the paid plan base price when there is no partner override', async () => {
      prismaMock.subscription_plans.findUnique.mockResolvedValue({
        id: 5,
        code: 'starter',
        name: 'Starter',
        base_price: new Prisma.Decimal(80),
        max_partner_margin_pct: null,
        billing_cycle: 'monthly',
      });
      billingMock.computePricing.mockReturnValue({
        base_price: new Prisma.Decimal(80),
        margin_pct: new Prisma.Decimal(0),
        margin_amount: new Prisma.Decimal(0),
        fixed_surcharge: new Prisma.Decimal(0),
        effective_price: new Prisma.Decimal(80),
        partner_org_id: null,
      });

      const baseline = await service.getPaidBaseline(1, 5);

      expect(baseline!.basePrice.toFixed(2)).toBe('80.00');
      expect(baseline!.marginAmount.toFixed(2)).toBe('0.00');
    });
  });

  describe('preview uses paid baseline (ADR-3)', () => {
    it('upgrade proration uses paid_plan_id pricing as baseline', async () => {
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(
        subFixture({ paid_plan_id: 5 }),
      );
      prismaMock.subscription_plans.findUnique.mockImplementation(
        async ({ where }: any) => {
          if (where.id === 5) {
            return {
              id: 5,
              code: 'pro',
              name: 'Pro',
              base_price: new Prisma.Decimal(100),
              max_partner_margin_pct: null,
              billing_cycle: 'monthly',
            };
          }
          return {
            id: 6,
            code: 'business',
            name: 'Business',
            base_price: new Prisma.Decimal(200),
            max_partner_margin_pct: null,
            billing_cycle: 'monthly',
          };
        },
      );
      billingMock.computePricing.mockImplementation((input: any) => ({
        base_price: input.plan.base_price,
        margin_pct: new Prisma.Decimal(0),
        margin_amount: new Prisma.Decimal(0),
        fixed_surcharge: new Prisma.Decimal(0),
        effective_price: input.plan.base_price,
        partner_org_id: null,
      }));

      const preview = await service.preview(1, 6);

      expect(preview.kind).toBe('upgrade');
      // proration_amount must be > 0 (diff between $200 and $100 prorated)
      expect(Number(preview.proration_amount)).toBeGreaterThan(0);
      expect(preview.old_effective_price).toBe('100.00');
    });

    // QUI-1531: given days are time, not money.
    it.each([
      ['1 paid day + 30 given', 1, [30], 'upgrade', 6, '196666.67', 1],
      ['1 paid day + 15 + 30 given', 1, [15, 30], 'upgrade', 6, '196666.67', 1],
      ['20 paid days + 15 given', 20, [15], 'upgrade', 6, '133333.33', 20],
      ['only given days left', -5, [30], 'upgrade', 6, '200000.00', 0],
      ['20 paid days, nothing given', 20, [], 'upgrade', 6, '133333.33', 20],
      ['a cheaper plan', 1, [30], 'downgrade', 4, '50000.00', 30],
    ])(
      '%s: the credit only counts the paid days',
      async (_label, paidDays, gifts, kind, target, charge, daysRemaining) => {
        const DAY = 86_400_000;
        const now = new Date('2026-12-30T15:00:00Z');
        jest.useFakeTimers({ now });
        try {
          let end = new Date(now.getTime() + paidDays * DAY);
          const rewards = gifts.map((days) => {
            end = new Date(end.getTime() + days * DAY);
            return { days, valid_until: end, created_at: now };
          });
          prismaMock.store_subscription_rewards.findMany.mockResolvedValue(rewards);
          prismaMock.store_subscriptions.findUnique.mockResolvedValue(
            subFixture({
              paid_plan_id: 5,
              current_period_start: new Date(now.getTime() - 40 * DAY),
              current_period_end: end,
            }),
          );
          const prices: Record<number, number> = { 4: 50_000, 5: 100_000, 6: 200_000 };
          prismaMock.subscription_plans.findUnique.mockImplementation(
            async ({ where }: any) => ({
              id: where.id,
              code: `plan-${where.id}`,
              name: `Plan ${where.id}`,
              base_price: new Prisma.Decimal(prices[where.id]),
              max_partner_margin_pct: null,
              billing_cycle: 'monthly',
            }),
          );
          billingMock.computePricing.mockImplementation((input: any) => ({
            base_price: input.plan.base_price,
            margin_pct: new Prisma.Decimal(0),
            margin_amount: new Prisma.Decimal(0),
            fixed_surcharge: new Prisma.Decimal(0),
            effective_price: input.plan.base_price,
            partner_org_id: null,
          }));

          const preview = await service.preview(1, target);

          expect(preview.kind).toBe(kind);
          expect(preview.proration_amount).toBe(charge);
          expect(preview.invoice_to_issue?.total).toBe(charge);
          expect(preview.days_remaining).toBe(daysRemaining);
        } finally {
          jest.useRealTimers();
        }
      },
    );

    // 30 days paid and 30 given on the same day: the paid ones wait.
    it.each([
      ['plan_upgrade', 10, '100000.00', 30],
      ['plan_upgrade', 31, '103333.33', 29],
      ['plan_upgrade', 45, '150000.00', 15],
      ['plan_days', 31, '103333.33', 29],
    ])('%s, day %i of the gift: charges %s', async (kind, day, charge, own) => {
      const DAY = 86_400_000;
      const given = new Date('2026-12-30T15:00:00Z');
      const end = new Date(given.getTime() + 60 * DAY);
      jest.useFakeTimers({ now: new Date(given.getTime() + day * DAY) });
      try {
        prismaMock.store_subscription_rewards.findMany.mockResolvedValue([
          {
            kind,
            days: 30,
            created_at: given,
            valid_until:
              kind === 'plan_upgrade' ? new Date(given.getTime() + 30 * DAY) : end,
            period_end: kind === 'plan_upgrade' ? end : null,
          },
        ]);
        prismaMock.store_subscriptions.findUnique.mockResolvedValue(
          subFixture({
            paid_plan_id: 5,
            current_period_start: given,
            current_period_end: end,
          }),
        );
        prismaMock.subscription_plans.findUnique.mockImplementation(
          async ({ where }: any) => ({
            id: where.id,
            code: `plan-${where.id}`,
            name: `Plan ${where.id}`,
            base_price: new Prisma.Decimal(where.id === 5 ? 100_000 : 200_000),
            max_partner_margin_pct: null,
            billing_cycle: 'monthly',
          }),
        );
        billingMock.computePricing.mockImplementation((input: any) => ({
          base_price: input.plan.base_price,
          margin_pct: new Prisma.Decimal(0),
          margin_amount: new Prisma.Decimal(0),
          fixed_surcharge: new Prisma.Decimal(0),
          effective_price: input.plan.base_price,
          partner_org_id: null,
        }));

        const preview = await service.preview(1, 6);

        expect(preview.proration_amount).toBe(charge);
        expect(preview.days_remaining).toBe(own);
      } finally {
        jest.useRealTimers();
      }
    });

    it('1 paid day + a coupon of 60 days: the credit only counts the paid day', async () => {
      const DAY = 86_400_000;
      const now = new Date('2026-12-30T15:00:00Z');
      jest.useFakeTimers({ now });
      try {
        const paidEnd = new Date(now.getTime() + DAY);
        const end = new Date(now.getTime() + 60 * DAY);
        prismaMock.subscription_events.findMany.mockResolvedValue([
          {
            created_at: now,
            payload: couponExtensionPayload(
              { start: new Date(now.getTime() - 29 * DAY), end: paidEnd },
              end,
            ),
          },
        ]);
        prismaMock.store_subscriptions.findUnique.mockResolvedValue(
          subFixture({ paid_plan_id: 5, current_period_start: now, current_period_end: end }),
        );
        prismaMock.subscription_plans.findUnique.mockImplementation(
          async ({ where }: any) => ({
            id: where.id,
            code: `plan-${where.id}`,
            name: `Plan ${where.id}`,
            base_price: new Prisma.Decimal(where.id === 5 ? 100_000 : 200_000),
            max_partner_margin_pct: null,
            billing_cycle: 'monthly',
          }),
        );
        billingMock.computePricing.mockImplementation((input: any) => ({
          base_price: input.plan.base_price,
          margin_pct: new Prisma.Decimal(0),
          margin_amount: new Prisma.Decimal(0),
          fixed_surcharge: new Prisma.Decimal(0),
          effective_price: input.plan.base_price,
          partner_org_id: null,
        }));

        const preview = await service.preview(1, 6);

        expect(preview.proration_amount).toBe('196666.67');
        expect(preview.days_remaining).toBe(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('preview with no paid plan treats origin as free (proration_amount = full new price)', async () => {
      prismaMock.store_subscriptions.findUnique.mockResolvedValue(subFixture());
      prismaMock.subscription_plans.findUnique.mockResolvedValue({
        id: 6,
        code: 'business',
        name: 'Business',
        base_price: new Prisma.Decimal(200),
        max_partner_margin_pct: null,
        billing_cycle: 'monthly',
      });
      prismaMock.subscription_invoices = {
        findFirst: jest.fn().mockResolvedValue(null),
      };

      billingMock.computePricing.mockReturnValueOnce({
        base_price: new Prisma.Decimal(200),
        margin_pct: new Prisma.Decimal(0),
        margin_amount: new Prisma.Decimal(0),
        fixed_surcharge: new Prisma.Decimal(0),
        effective_price: new Prisma.Decimal(200),
        partner_org_id: null,
      });

      const preview = await service.preview(1, 6);

      // No paid baseline → treated as free origin → full price is prorated
      expect(Number(preview.proration_amount)).toBeGreaterThan(0);
    });
  });

  it('apply emits subscription.plan.changed event', async () => {
    prismaMock.store_subscriptions.findUnique.mockResolvedValue(subFixture());
    prismaMock.subscription_plans.findUnique.mockResolvedValue({
      id: 6,
      code: 'business',
      name: 'Business',
      base_price: new Prisma.Decimal(200),
      max_partner_margin_pct: null,
      billing_cycle: 'monthly',
    });

    billingMock.computePricing.mockReturnValue({
      base_price: new Prisma.Decimal(200),
      margin_pct: new Prisma.Decimal(0),
      margin_amount: new Prisma.Decimal(0),
      fixed_surcharge: new Prisma.Decimal(0),
      effective_price: new Prisma.Decimal(200),
      partner_org_id: null,
    });

    prismaMock.store_subscriptions.update.mockResolvedValue({ id: 1 });

    await service.apply(1, 6);

    expect(eventEmitterMock.emit).toHaveBeenCalled();
    const [eventName, eventPayload] = eventEmitterMock.emit.mock.calls[0];
    expect(eventName).toBe('subscription.plan.changed');
    expect(eventPayload.subscriptionId).toBe(1);
    expect(eventPayload.fromPlanId).toBe(5);
    expect(eventPayload.toPlanId).toBe(6);

    const evtArg = prismaMock.subscription_events.create.mock.calls[0][0];
    expect(evtArg.data.type).toBe('plan_changed');
  });
});
