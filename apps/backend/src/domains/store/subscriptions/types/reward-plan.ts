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

/** Days of its own plan given to a store: they sit at the end of its period. */
export interface GivenDays {
  days: number | null;
  valid_until: Date | null;
  created_at: Date;
}

export const GIVEN_DAYS_SELECT = {
  days: true,
  valid_until: true,
  created_at: true,
} as const;

/** Rewards that may have moved the end of the current period. */
export const givenDaysWhere = (subscriptionId: number) => ({
  store_subscription_id: subscriptionId,
  kind: 'plan_days',
});

/**
 * QUI-1531 — end of what the store really paid. Given days are time, not
 * money: they never count as balance in favour. Each reward ends exactly where
 * it left the period, so going back from the current end finds the ones still
 * in it; a period charged or rebuilt later ends elsewhere and keeps none.
 */
export function paidPeriodEnd(
  period: { current_period_start?: Date | null; current_period_end: Date | null },
  given: GivenDays[],
): Date | null {
  let end = period.current_period_end;
  if (!end) return null;
  const start = period.current_period_start?.getTime() ?? 0;
  const newestFirst = [...given].sort(
    (a, b) => (b.valid_until?.getTime() ?? 0) - (a.valid_until?.getTime() ?? 0),
  );
  for (const { days, valid_until, created_at } of newestFirst) {
    if (!days || valid_until?.getTime() !== end.getTime()) continue;
    if (created_at.getTime() < start) break;
    end = new Date(end.getTime() - days * 86_400_000);
  }
  return end;
}
