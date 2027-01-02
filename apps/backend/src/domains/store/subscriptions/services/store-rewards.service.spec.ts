import { rewardsInUse, StoreRewardsService } from './store-rewards.service';

const DAY = 86_400_000;
const NOW = new Date('2027-01-02T15:00:00Z');
const plus = (days: number) => new Date(NOW.getTime() + days * DAY);
const PRO = { id: 2, base_price: 60_000, billing_cycle: 'monthly' };
const TURBO = { id: 4, base_price: 100_000, billing_cycle: 'monthly' };

const sub = (over: object = {}): any => ({
  state: 'active',
  current_period_start: plus(-10),
  current_period_end: plus(60),
  paid_plan: { ...PRO, name: 'Pro' },
  reward_plan: null,
  reward_plan_until: null,
  ...over,
});
const row = (id: number, kind: string, over: object): any => ({
  id,
  kind,
  summary: 'Regalo',
  reason: 'Buen cliente',
  days: 15,
  plan_id: PRO.id,
  plan: { name: 'Pro' },
  topup: null,
  created_at: NOW,
  valid_until: plus(60),
  period_end: null,
  seen_at: null,
  ...over,
});
const turbo = (id: number, over: object = {}) =>
  row(id, 'plan_upgrade', {
    plan_id: TURBO.id,
    plan: { name: 'Turbo' },
    valid_until: plus(15),
    period_end: plus(60),
    ...over,
  });
const usingTurbo = (until = plus(15)) => sub({ reward_plan: TURBO, reward_plan_until: until });

describe('recompensas vistas por la tienda', () => {
  it('un plan superior empieza hoy y se gasta día a día', () => {
    expect(rewardsInUse([turbo(1)], usingTurbo(), NOW)[0]).toMatchObject({
      status: 'active',
      from: NOW,
      until: plus(15),
      days_left: 15,
      percent_used: 0,
      pauses_plan: true,
      seen: false,
    });
    expect(rewardsInUse([turbo(1)], usingTurbo(), plus(12))[0]).toMatchObject({
      status: 'active',
      days_left: 3,
      percent_used: 80,
    });
    expect(rewardsInUse([turbo(1)], usingTurbo(), plus(15))[0]).toMatchObject({
      status: 'ended',
      days_left: 0,
    });
  });

  it('un paquete de IA casi gastado no dice que queda el 0 %', () => {
    const topup = (tokens_used: number) =>
      row(1, 'ai_topup', { topup: { state: 'paid', tokens_purchased: 1000, tokens_used } });
    expect(rewardsInUse([topup(996)], sub(), NOW)[0]).toMatchObject({
      status: 'active',
      percent_used: 99,
    });
    expect(rewardsInUse([topup(1000)], sub(), NOW)[0]).toMatchObject({
      status: 'ended',
      percent_used: 100,
    });
  });

  it('los días de su mismo plan también se usan primero, uno tras otro', () => {
    const rows = [row(1, 'plan_days', {}), row(2, 'plan_days', { days: 30 })];
    const [second, first] = rewardsInUse(rows, sub(), plus(5));
    expect(first).toMatchObject({ status: 'active', days_left: 10, until: plus(15) });
    expect(second).toMatchObject({
      status: 'waiting',
      days_left: 30,
      from: plus(15),
      until: plus(45),
    });
  });

  it('mientras dura el plan superior, los días de su plan esperan sin gastarse', () => {
    // 5 days used, then a better plan for 15: 10 are still there.
    const rows = [
      row(1, 'plan_days', { created_at: plus(-5) }),
      turbo(2),
    ];
    const [, days] = rewardsInUse(rows, usingTurbo(), plus(3));
    expect(days).toMatchObject({ status: 'waiting', days_left: 10, until: plus(25) });
    expect(rewardsInUse(rows, usingTurbo(), plus(20))[1]).toMatchObject({
      status: 'active',
      days_left: 5,
    });
  });

  it('otro plan de regalo termina el anterior', () => {
    const rows = [
      turbo(1, { created_at: plus(-5), valid_until: plus(10) }),
      turbo(2, { plan_id: 9, plan: { name: 'Máximo' } }),
    ];
    const state = sub({
      reward_plan: { ...TURBO, id: 9, base_price: 200_000 },
      reward_plan_until: plus(15),
    });
    const [next, before] = rewardsInUse(rows, state, NOW);
    expect(next.status).toBe('active');
    expect(before).toMatchObject({ status: 'ended', until: NOW });
  });

  it('termina si la tienda compra un plan igual o su periodo vuelve a empezar', () => {
    const bought = usingTurbo();
    bought.paid_plan = { ...TURBO, name: 'Turbo' };
    expect(rewardsInUse([turbo(1)], bought, plus(1))[0].status).toBe('ended');
    expect(
      rewardsInUse(
        [row(1, 'plan_days', { created_at: plus(-20) })],
        sub(),
        NOW,
      )[0].status,
    ).toBe('ended');
    expect(
      rewardsInUse([turbo(1)], { ...usingTurbo(), state: 'cancelled' }, NOW)[0].status,
    ).toBe('ended');
  });

  it('un paquete de IA muestra lo usado y termina al gastarse', () => {
    const ai = (tokens_used: number) =>
      row(1, 'ai_topup', {
        days: null,
        valid_until: plus(30),
        topup: { state: 'paid', tokens_purchased: 1_000, tokens_used },
      });
    expect(rewardsInUse([ai(250)], sub(), NOW)[0]).toMatchObject({
      status: 'active',
      percent_used: 25,
      days_left: 30,
    });
    expect(rewardsInUse([ai(1_000)], sub(), NOW)[0].status).toBe('ended');
  });

  it('solo lee y marca recompensas de su tienda, y una ya vista no cambia', async () => {
    const prisma: any = {
      store_subscriptions: { findUnique: jest.fn(async () => sub()) },
      store_subscription_rewards: {
        findMany: jest.fn(async () => []),
        updateMany: jest.fn(async (..._args: any[]) => ({ count: 1 })),
      },
    };
    const service = new StoreRewardsService(prisma);
    expect(await service.list(5)).toMatchObject({ plan_name: 'Pro', rewards: [] });
    expect(prisma.store_subscription_rewards.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { store_id: 5 } }),
    );
    await service.markSeen(5, [1, 2]);
    expect(prisma.store_subscription_rewards.updateMany.mock.calls[0][0].where).toEqual({
      store_id: 5,
      id: { in: [1, 2] },
      seen_at: null,
    });
  });
});
