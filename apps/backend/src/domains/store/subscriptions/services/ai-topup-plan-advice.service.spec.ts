import { AiTopupOffer } from './ai-topup-offers.service';
import { AiTopupPlanAdviceService } from './ai-topup-plan-advice.service';
import { SubscriptionBillingService } from './subscription-billing.service';
import { SubscriptionProrationService } from './subscription-proration.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-28T12:00:00.000Z');

/**
 * QUI-1475 — «subir de plan te da más tokens». The real proration service runs
 * here: what the notice says is what the checkout would charge.
 */
describe('AiTopupPlanAdviceService', () => {
  const offer = (code: string, tokens: number, price: number): AiTopupOffer => ({
    code,
    name: code,
    tokens,
    price,
    currency: 'COP',
    validity_days: 30,
    version: 1,
  });
  const OFFERS = [
    offer('small', 40_000_000, 12_000),
    offer('medium', 100_000_000, 25_000),
    offer('large', 250_000_000, 55_000),
  ];
  const plan = (id: number, price: number, tokens: number, extra: Record<string, unknown> = {}) => ({
    id,
    code: `plan-${id}`,
    name: `Plan ${id}`,
    base_price: price,
    tax_rate_pct: 0,
    max_partner_margin_pct: null,
    billing_cycle: 'monthly',
    ai_tier: 'esencial',
    ai_monthly_tokens: tokens,
    is_api_plan: false,
    ...extra,
  });
  const CURRENT = plan(1, 60_000, 50_000_000);

  beforeEach(() => jest.useFakeTimers({ now: NOW }));
  afterEach(() => jest.useRealTimers());

  function setup(
    plans: any[],
    sub: Record<string, unknown> = {},
    opts: { tokens?: number; partner?: boolean; overrides?: any[]; daysLeft?: number } = {},
  ) {
    const daysLeft = opts.daysLeft ?? 28;
    const row: Record<string, any> = {
      id: 9,
      state: 'active',
      pending_plan_id: null,
      trial_ends_at: null,
      current_period_end: new Date(NOW.getTime() + daysLeft * DAY_MS),
      paid_plan: CURRENT,
      plan: CURRENT,
      partner_override: null,
      store: { organization_id: 5, organizations: { is_partner: !!opts.partner } },
      ...sub,
    };
    row.plan_id = row.plan?.id ?? null;
    row.paid_plan_id = row.paid_plan?.id ?? null;
    // Ids are unique in the catalog: the plans of the row win over CURRENT.
    const known = [row.plan, row.paid_plan, CURRENT, ...plans].filter(Boolean);
    const prisma: any = {
      store_subscriptions: { findUnique: jest.fn(async () => row) },
      store_subscription_rewards: { findMany: jest.fn(async () => []) },
      subscription_events: { findMany: async () => [] },
      partner_plan_overrides: { findMany: jest.fn(async () => opts.overrides ?? []) },
      subscription_plans: {
        findMany: jest.fn(async () => plans),
        findUnique: jest.fn(async ({ where }: any) => known.find((p) => p.id === where.id) ?? null),
      },
    };
    const resolver = {
      resolveSubscription: jest.fn(async () => ({
        aiPool: { monthly_tokens: opts.tokens ?? 50_000_000 },
      })),
    };
    const service = new AiTopupPlanAdviceService(
      prisma,
      new SubscriptionProrationService(
        prisma,
        new SubscriptionBillingService(prisma),
        {} as any,
        {} as any,
        {} as any,
      ),
      resolver as any,
    );
    return { service, prisma };
  }

  it('shows what is paid today, later and in tokens, only where the plan gives more', async () => {
    // +$20.000 and +200 M: beats the medium size, not the small nor the large.
    // Today: 80.000 minus 28 of the 30 days of the 60.000 already paid.
    const { service } = setup([plan(2, 80_000, 250_000_000)]);
    expect(await service.forOffers(1, OFFERS)).toEqual({
      medium: {
        plan_code: 'plan-2',
        plan_name: 'Plan 2',
        billing_cycle: 'monthly',
        today_price: 24_000,
        extra_price: 20_000,
        extra_tokens: 200_000_000,
        price_saved: 1_000,
        tokens_gained: 100_000_000,
      },
    });
  });

  // Emprendedor -> Empresarial Pro against the medium size ($25.000).
  it.each([
    ['at the start of the cycle', 28, 24_660, 340],
    ['one day later', 27, 26_990, 0],
    ['halfway', 15, 54_950, 0],
    ['at the end', 3, 82_910, 0],
    ['on the last day', 0, 89_900, 0],
  ])('%s it says what the checkout charges that day', async (_label, daysLeft, today, saved) => {
    const starter = plan(1, 69_900, 50_000_000);
    const { service } = setup(
      [plan(2, 89_900, 250_000_000)],
      { plan: starter, paid_plan: starter },
      { daysLeft },
    );
    expect((await service.forOffers(1, [OFFERS[1]])).medium).toMatchObject({
      today_price: today,
      extra_price: 20_000,
      price_saved: saved,
    });
  });

  // The invoice of the change is issued before the plan changes: the 14.000 of
  // the difference (70.000 - 56.000) carry the tax of the CURRENT plan.
  it.each([
    ['only the new plan has tax', 0, 19, 14_000, 23_300],
    ['both plans have the same tax', 19, 19, 16_660, 11_900],
    ['the current plan has more tax', 19, 5, 16_660, 2_100],
  ])('when %s it says what the invoice charges', async (_label, now, next, today, later) => {
    const current = plan(1, 60_000, 50_000_000, { tax_rate_pct: now });
    const { service } = setup([plan(2, 70_000, 250_000_000, { tax_rate_pct: next })], {
      plan: current,
      paid_plan: current,
    });
    expect((await service.forOffers(1, [OFFERS[1]])).medium).toMatchObject({
      today_price: today,
      extra_price: later,
    });
  });

  it('a trial is invoiced on the new plan, with its tax', async () => {
    const { service } = setup([plan(2, 20_000, 250_000_000, { tax_rate_pct: 19 })], {
      state: 'trial',
      paid_plan: null,
      trial_ends_at: new Date(NOW.getTime() + 5 * DAY_MS),
    });
    expect((await service.forOffers(1, [OFFERS[1]])).medium).toMatchObject({
      today_price: 23_800,
      extra_price: 23_800,
    });
  });

  it('same price or same tokens is not «more for less»', async () => {
    const { service } = setup([plan(2, 85_000, 400_000_000), plan(3, 70_000, 150_000_000)]);
    const advice = await service.forOffers(1, [OFFERS[1]]);
    expect(advice).toEqual({});
  });

  it('among several better plans it shows the cheapest', async () => {
    const { service } = setup([plan(2, 80_000, 500_000_000), plan(3, 75_000, 250_000_000)]);
    expect((await service.forOffers(1, [OFFERS[1]])).medium.plan_code).toBe('plan-3');
  });

  it('only looks at the public plans of the same billing cycle', async () => {
    const { service, prisma } = setup([]);
    await service.forOffers(1, OFFERS);
    expect(prisma.subscription_plans.findMany.mock.calls[0][0].where.AND).toEqual([
      { state: 'active', archived_at: null, resellable: true, is_promotional: false },
      { billing_cycle: 'monthly', id: { not: 1 } },
    ]);
  });

  it('counts the tokens of a promotion in force and the tax the plan charges', async () => {
    const promo = setup([plan(2, 80_000, 250_000_000)], {}, { tokens: 200_000_000 });
    expect(await promo.service.forOffers(1, [OFFERS[1]])).toEqual({});
    const taxed = setup([plan(2, 80_000, 250_000_000, { tax_rate_pct: 19 })]);
    expect(await taxed.service.forOffers(1, [OFFERS[1]])).toEqual({});
  });

  it('a trial pays the full price of the plan, not a difference', async () => {
    const trial = {
      state: 'trial',
      paid_plan: null,
      trial_ends_at: new Date(NOW.getTime() + 5 * DAY_MS),
    };
    const expensive = setup([plan(2, 80_000, 250_000_000)], trial);
    expect(await expensive.service.forOffers(1, OFFERS)).toEqual({});
    const cheap = setup([plan(2, 20_000, 250_000_000)], trial);
    expect((await cheap.service.forOffers(1, [OFFERS[1]])).medium).toMatchObject({
      today_price: 20_000,
      extra_price: 20_000,
    });
  });

  it('a partner store sees the name its partner sells and the price its checkout charges', async () => {
    const overrides = [
      {
        base_plan_id: 2,
        organization_id: 5,
        is_active: true,
        margin_pct: 0,
        fixed_surcharge: 3_000,
        custom_code: 'aliado-2',
        custom_name: 'Plan del aliado',
        base_plan: { max_partner_margin_pct: null },
      },
    ];
    const { service, prisma } = setup(
      [plan(2, 80_000, 250_000_000)],
      { partner_override: { ...overrides[0], base_plan_id: 1 } },
      { partner: true, overrides },
    );
    expect((await service.forOffers(1, [OFFERS[1]])).medium).toMatchObject({
      plan_code: 'aliado-2',
      plan_name: 'Plan del aliado',
      // 83.000 minus 28 of the 30 days of the 63.000 already paid.
      today_price: 24_200,
      extra_price: 20_000,
    });
    expect(prisma.subscription_plans.findMany.mock.calls[0][0].where.AND[0].id).toEqual({ in: [2] });
  });

  it.each([
    ['a plan change waiting for payment', { pending_plan_id: 2 }],
    ['a plan change at the end of the period', { scheduled_plan_id: 2 }],
    ['a cancellation on its way', { scheduled_cancel_at: new Date() }],
    ['an overdue subscription', { state: 'grace_soft' }],
    ['a plan paid only once', { plan: plan(1, 60_000, 50_000_000, { billing_cycle: 'lifetime' }), paid_plan: null }],
    ['no plan', { paid_plan: null, plan: null }],
  ])('says nothing with %s', async (_label, sub) => {
    const { service } = setup([plan(2, 80_000, 250_000_000)], sub);
    expect(await service.forOffers(1, OFFERS)).toEqual({});
  });

  it('a plan that cannot be quoted does not hide the others', async () => {
    const { service, prisma } = setup([plan(2, 80_000, 500_000_000), plan(3, 75_000, 250_000_000)]);
    const find = prisma.subscription_plans.findUnique.getMockImplementation();
    prisma.subscription_plans.findUnique.mockImplementation(async (args: any) => {
      if (args.where.id === 3) throw new Error('down');
      return find(args);
    });
    expect((await service.forOffers(1, [OFFERS[1]])).medium.plan_code).toBe('plan-2');
  });

  it('a failure never blocks the purchase', async () => {
    const { service, prisma } = setup([]);
    prisma.subscription_plans.findMany.mockRejectedValue(new Error('down'));
    expect(await service.forOffers(1, OFFERS)).toEqual({});
  });
});
