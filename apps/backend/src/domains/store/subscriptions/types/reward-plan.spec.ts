import {
  couponExtensionPayload,
  GivenTime,
  monthlyPlanPrice,
  paidPeriod,
  prepaidRenewal,
  readPaidPeriod,
  rewardPlanInForce,
} from './reward-plan';

const now = new Date('2026-12-30T15:00:00Z');
const later = new Date('2027-01-14T15:00:00Z');
const pro = { id: 1, base_price: 60_000, billing_cycle: 'monthly' };
const turbo = { id: 2, base_price: 100_000, billing_cycle: 'monthly' };
const sub = {
  state: 'active',
  paid_plan: pro,
  reward_plan: turbo,
  reward_plan_until: later,
};

describe('plan de regalo (QUI-1531)', () => {
  it('compara los ciclos por su precio mensual', () => {
    expect(monthlyPlanPrice({ base_price: '600000', billing_cycle: 'annual' })).toBe(50_000);
    expect(monthlyPlanPrice({ base_price: 1, billing_cycle: 'lifetime' })).toBe(Infinity);
  });

  it('vale mientras dura y termina solo', () => {
    expect(rewardPlanInForce(sub, now)).toBe(turbo);
    expect(rewardPlanInForce(sub, later)).toBeNull();
  });

  it('nunca tapa un plan igual o mejor que la tienda ya paga', () => {
    expect(rewardPlanInForce({ ...sub, paid_plan: turbo }, now)).toBeNull();
    expect(
      rewardPlanInForce({ ...sub, paid_plan: { ...pro, billing_cycle: 'lifetime' } }, now),
    ).toBeNull();
  });

  it('no aplica en prueba, sin plan pagado ni sin regalo', () => {
    expect(rewardPlanInForce({ ...sub, state: 'trial' }, now)).toBeNull();
    expect(rewardPlanInForce({ ...sub, paid_plan: null }, now)).toBeNull();
    expect(rewardPlanInForce({ state: 'active', paid_plan: pro }, now)).toBeNull();
  });
});

describe('días regalados (QUI-1531)', () => {
  const DAY = 86_400_000;
  const start = new Date('2026-12-01T15:00:00Z');
  const paid = new Date('2026-12-31T15:00:00Z');
  const plus = (days: number) => new Date(paid.getTime() + days * DAY);
  const gift = (days: number, until: Date, created_at = now) => ({
    days,
    valid_until: until,
    created_at,
  });
  const period = (end: Date | null) => ({
    current_period_start: start,
    current_period_end: end,
  });

  const paidPeriodEnd = (sub: ReturnType<typeof period>, given: GivenTime[], at = now) =>
    paidPeriod(sub, given, at)?.end ?? null;

  it('lo pagado termina antes de los días regalados, sean uno o varios', () => {
    expect(paidPeriodEnd(period(paid), [])).toEqual(paid);
    expect(paidPeriodEnd(period(plus(30)), [gift(30, plus(30))])).toEqual(paid);
    expect(
      paidPeriodEnd(period(plus(45)), [gift(30, plus(30)), gift(15, plus(45))]),
    ).toEqual(paid);
  });

  // 30 days paid and, at the same time, a gift of 30: the paid ones wait.
  it.each([
    [0, 30],
    [10, 30],
    [29, 30],
    [30, 30],
    [31, 29],
    [45, 15],
    [60, 0],
  ])('el día %i todavía quedan %i días propios', (day, own) => {
    const at = new Date(start.getTime() + day * DAY);
    const result = paidPeriod(period(plus(30)), [gift(30, plus(30), start)], at)!;
    expect((result.end.getTime() - at.getTime()) / DAY).toBe(own);
    // What was paid is still worth 30 days, whenever it is used.
    expect(result.end.getTime() - result.start!.getTime()).toBe(30 * DAY);
  });

  it('con dos regalos seguidos los días propios esperan a los dos', () => {
    const on = (day: number) => new Date(start.getTime() + day * DAY);
    // 30 paid, 15 given on day 0 and 30 more on day 5.
    const gifts = [gift(15, plus(15), start), gift(30, plus(45), on(5))];
    const left = (day: number) =>
      (paidPeriodEnd(period(plus(45)), gifts, on(day))!.getTime() - on(day).getTime()) / DAY;
    expect([5, 20, 45, 46, 75].map(left)).toEqual([30, 30, 30, 29, 0]);
    // The second one given when the first was over: 5 own days used between.
    const apart = [gift(15, plus(15), start), gift(30, plus(45), on(20))];
    const leftApart = (day: number) =>
      (paidPeriodEnd(period(plus(45)), apart, on(day))!.getTime() - on(day).getTime()) / DAY;
    expect([15, 20, 50, 60].map(leftApart)).toEqual([30, 25, 25, 15]);
  });

  it('un regalo a un periodo ya vencido no deja días pagados', () => {
    const at = plus(5);
    const sub = period(plus(35));
    for (const day of [5, 20, 35]) {
      const end = paidPeriodEnd(sub, [gift(30, plus(35), at)], plus(day))!;
      expect(end.getTime()).toBeLessThanOrEqual(plus(day).getTime());
    }
  });

  it('un periodo cobrado después ya no lleva los días de antes', () => {
    expect(paidPeriodEnd(period(plus(60)), [gift(30, plus(30))])).toEqual(plus(60));
    const before = new Date(start.getTime() - DAY);
    expect(paidPeriodEnd(period(plus(30)), [gift(30, plus(30), before)])).toEqual(plus(30));
  });

  it('un cupón que recorta otro no convierte en pagados los días del primero', () => {
    const coupon = (from: Date, valid_until: Date, created_at: Date) => ({
      valid_until,
      created_at,
      previous: { start, end: from },
    });
    const first = coupon(paid, plus(60), start);
    const second = coupon(plus(60), plus(30), now);
    expect(paidPeriodEnd(period(plus(30)), [first, second])).toEqual(paid);
    // One that cut paid days: never more than the days left.
    expect(paidPeriodEnd(period(plus(-5)), [coupon(paid, plus(-5), now)])).toEqual(plus(-5));
  });

  it('la renovación cobrada por adelantado cuenta entera, con días regalados o sin ellos', () => {
    const prepaid = 30 * DAY;
    const end = (until: Date, given: GivenTime[], at = now) =>
      paidPeriod({ ...period(until), prepaid }, given, at)?.end;
    // 1 day left and the next 30 paid.
    expect(end(paid, [])).toEqual(plus(30));
    // Days given after the charge do not count as paid...
    expect(end(plus(15), [gift(15, plus(15))])).toEqual(plus(30));
    // ...nor the ones given before it: the day that waited and the paid month
    // are still whole.
    expect(end(plus(15), [gift(15, plus(15))], plus(10))).toEqual(plus(41));
    // The new month already started.
    expect(end(paid, [], plus(3))).toEqual(plus(30));
  });

  it('sin renovación pagada por adelantado no se cuenta nada de más', async () => {
    const read = (invoice: object | null) =>
      prepaidRenewal(
        { subscription_invoices: { findFirst: async () => invoice } } as any,
        { id: 1, current_period_end: paid, next_billing_at: plus(30) },
      );
    const renewal = { state: 'paid', period_start: paid, period_end: plus(30) };
    expect(await read(renewal)).toBe(30 * DAY);
    expect(await read({ ...renewal, state: 'issued' })).toBe(0);
    expect(await read({ ...renewal, period_end: plus(90) })).toBe(0);
    expect(await read(null)).toBe(0);
  });

  it('sin fin de periodo no hay nada que restar', () => {
    expect(paidPeriodEnd(period(null), [])).toBeNull();
  });

  it('los días de un cupón tampoco son dinero, con recompensas antes y después', async () => {
    const couponStart = new Date(start.getTime() + 20 * DAY);
    const read = (end: Date, rewards: object[], at = now) =>
      readPaidPeriod(
        {
          store_subscription_rewards: { findMany: async () => rewards },
          subscription_events: {
            findMany: async () => [
              { created_at: now, payload: null },
              {
                created_at: now,
                payload: couponExtensionPayload({ start, end: plus(15) }, plus(60)),
              },
            ],
          },
        } as any,
        { id: 1, current_period_start: couponStart, current_period_end: end },
        at,
      );
    // The 15 given on day 1 were over before the coupon: the paid days waited.
    const waited = { start: plus(-15), end: plus(15) };
    const before = gift(15, plus(15), new Date(start.getTime() + DAY));
    expect(await read(plus(60), [before])).toEqual(waited);
    expect(await read(plus(75), [before, gift(15, plus(75))])).toEqual(waited);
    // The days that waited for a better plan are not money either...
    const better = {
      kind: 'plan_upgrade',
      days: 15,
      valid_until: later,
      period_end: plus(75),
      created_at: now,
    };
    expect(await read(plus(75), [before, better])).toEqual(waited);
    // ...but the paid ones waited for it too.
    expect(await read(plus(75), [before, better], plus(20))).toEqual({
      start: paid,
      end: plus(30),
    });
    // ...and one given before they waited never moved the period.
    expect(await read(plus(60), [before, { ...better, period_end: null }])).toEqual(waited);
    // A period charged later ends elsewhere: all of it is paid.
    expect(await read(plus(90), [before])).toEqual({ start: couponStart, end: plus(90) });
  });
});
