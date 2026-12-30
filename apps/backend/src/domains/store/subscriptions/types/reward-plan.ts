import { Prisma } from '@prisma/client';

/** What is needed to tell which of two plans is better. */
export interface RankedPlan {
  base_price?: Prisma.Decimal | number | string | null;
  billing_cycle?: string | null;
}

export const PLAN_RANK_SELECT = { base_price: true, billing_cycle: true } as const;

const CYCLE_MONTHS: Record<string, number> = {
  monthly: 1,
  quarterly: 3,
  semiannual: 6,
  annual: 12,
};

/** Price per month, to compare cycles. A lifetime plan is above any other. */
export function monthlyPlanPrice(plan: RankedPlan): number {
  if (plan.billing_cycle === 'lifetime') return Number.POSITIVE_INFINITY;
  return Number(plan.base_price ?? 0) / (CYCLE_MONTHS[plan.billing_cycle ?? ''] ?? 1);
}

/**
 * QUI-1531 — the better plan Vendix gave the store, while it lasts; `null`
 * otherwise. It ends by itself at `reward_plan_until` and never hides an equal
 * or better plan the store paid for later. It only decides what the store can
 * use: billing keeps reading `plan_id` and `paid_plan_id`.
 */
export function rewardPlanInForce<T extends RankedPlan>(
  sub: {
    state: string;
    paid_plan?: RankedPlan | null;
    reward_plan?: T | null;
    reward_plan_until?: Date | null;
  },
  now: Date = new Date(),
): T | null {
  const { reward_plan: plan, reward_plan_until: until, paid_plan: paid } = sub;
  if (!plan || !until || !paid || sub.state === 'trial') return null;
  if (until.getTime() <= now.getTime()) return null;
  return monthlyPlanPrice(plan) > monthlyPlanPrice(paid) ? plan : null;
}

/** A billing period. */
export interface Period {
  start: Date | null;
  end: Date;
}

/** Time nobody paid for, at the end of the period of a store. */
export interface GivenTime {
  /** Where it left the end of the period. */
  valid_until: Date | null;
  created_at: Date;
  /** Days of its own plan, given as a reward. */
  days?: number | null;
  /** The period a coupon made longer. */
  previous?: Period;
}

/**
 * QUI-1531 — what the store really paid. Given time is not money: it never
 * counts as balance in favour. Each reward or coupon ends exactly where it left
 * the period, so going back from the current end finds the ones still in it; a
 * period charged or rebuilt later ends elsewhere and keeps none.
 */
export function paidPeriod(
  sub: { current_period_start?: Date | null; current_period_end: Date | null },
  given: GivenTime[],
): Period | null {
  if (!sub.current_period_end) return null;
  let period: Period = {
    start: sub.current_period_start ?? null,
    end: sub.current_period_end,
  };
  const newestFirst = [...given].sort(
    (a, b) => (b.valid_until?.getTime() ?? 0) - (a.valid_until?.getTime() ?? 0),
  );
  for (const { days, valid_until, created_at, previous } of newestFirst) {
    if (valid_until?.getTime() !== period.end.getTime()) continue;
    if (previous) {
      period = previous;
      continue;
    }
    if (!days) continue;
    if (created_at.getTime() < (period.start?.getTime() ?? 0)) break;
    period = {
      start: period.start,
      end: new Date(period.end.getTime() - days * 86_400_000),
    };
  }
  return period;
}

/** Payload of `promotional_applied` when the coupon made a period longer. */
export const couponExtensionPayload = (previous: Period, until: Date) => ({
  extended_period: {
    from_start: previous.start?.toISOString() ?? null,
    from_end: previous.end.toISOString(),
    to_end: until.toISOString(),
  },
});

function couponExtension(event: {
  payload: Prisma.JsonValue;
  created_at: Date;
}): GivenTime[] {
  const extended = (
    event.payload as {
      extended_period?: {
        from_start: string | null;
        from_end: string;
        to_end: string;
      };
    } | null
  )?.extended_period;
  if (!extended) return [];
  return [
    {
      valid_until: new Date(extended.to_end),
      created_at: event.created_at,
      previous: {
        start: extended.from_start ? new Date(extended.from_start) : null,
        end: new Date(extended.from_end),
      },
    },
  ];
}

/** Reads the rewards and coupons of a store to find what it really paid. */
export async function readPaidPeriod(
  db: Pick<
    Prisma.TransactionClient,
    'store_subscription_rewards' | 'subscription_events'
  >,
  sub: {
    id: number;
    current_period_start?: Date | null;
    current_period_end: Date | null;
  },
): Promise<Period | null> {
  const [rewards, coupons] = await Promise.all([
    db.store_subscription_rewards.findMany({
      where: { store_subscription_id: sub.id, kind: 'plan_days' },
      select: { days: true, valid_until: true, created_at: true },
    }),
    db.subscription_events.findMany({
      where: { store_subscription_id: sub.id, type: 'promotional_applied' },
      select: { payload: true, created_at: true },
    }),
  ]);
  return paidPeriod(sub, [...rewards, ...coupons.flatMap(couponExtension)]);
}
