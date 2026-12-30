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
