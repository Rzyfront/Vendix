import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { PLAN_RANK_SELECT, rewardPlanInForce } from '../types/reward-plan';

const DAY_MS = 86_400_000;
const REWARDS_SHOWN = 10;
/** In any other state the store is not using its plan, nor the given one. */
const LIVE_STATES = ['active', 'grace_soft', 'grace_hard'];

const SUBSCRIPTION_SELECT = {
  state: true,
  current_period_start: true,
  current_period_end: true,
  reward_plan_until: true,
  reward_plan: { select: { id: true, ...PLAN_RANK_SELECT } },
  paid_plan: { select: { name: true, ...PLAN_RANK_SELECT } },
} as const;

const REWARD_SELECT = {
  id: true,
  kind: true,
  summary: true,
  reason: true,
  days: true,
  plan_id: true,
  valid_until: true,
  period_end: true,
  created_at: true,
  seen_at: true,
  plan: { select: { name: true } },
  topup: {
    select: { state: true, tokens_purchased: true, tokens_used: true },
  },
} as const;

type Subscription = Prisma.store_subscriptionsGetPayload<{
  select: typeof SUBSCRIPTION_SELECT;
}>;
type RewardRow = Prisma.store_subscription_rewardsGetPayload<{
  select: typeof REWARD_SELECT;
}>;

export interface StoreRewardView {
  id: number;
  kind: string;
  summary: string;
  reason: string;
  plan_name: string | null;
  days: number | null;
  from: Date;
  until: Date | null;
  /** `waiting`: it is used when another gift ends. */
  status: 'active' | 'waiting' | 'ended';
  days_left: number;
  /** The days of its own plan wait while it is used. */
  pauses_plan: boolean;
  percent_used: number;
  seen: boolean;
}

/** In ms. */
interface Span {
  from: number;
  until: number;
}

/** Where `length` of time started at `from` ends, without counting `busy`. */
function advance(from: number, length: number, busy: Span[]): number {
  let at = from;
  let left = length;
  for (const span of busy) {
    if (span.until <= at) continue;
    const free = span.from - at;
    if (free > 0 && free >= left) break;
    if (free > 0) left -= free;
    at = span.until;
  }
  return at + left;
}

/** When each better plan is used; another one given later ends it. */
function upgradeSpan(row: RewardRow, rows: RewardRow[]): Span {
  const until = row.valid_until!.getTime();
  const replacedAt = rows
    .filter(
      (other) =>
        other.kind === 'plan_upgrade' &&
        other.plan_id !== row.plan_id &&
        other.id > row.id,
    )
    .map((other) => other.created_at.getTime());
  return {
    from: until - (row.days ?? 0) * DAY_MS,
    until: Math.min(until, ...replacedAt),
  };
}

/**
 * How much of each reward the store has used. What is given is used first: a
 * better plan at once, then the days of its own plan, then the paid ones.
 */
export function rewardsInUse(
  rows: RewardRow[],
  sub: Subscription | null,
  now: Date = new Date(),
): StoreRewardView[] {
  const at = now.getTime();
  const live = !!sub && LIVE_STATES.includes(sub.state);
  const better = live ? rewardPlanInForce(sub, now) : null;
  const ordered = [...rows].sort((a, b) => a.id - b.id);

  const upgrades = new Map<number, Span>();
  for (const row of ordered) {
    if (row.kind !== 'plan_upgrade' || !row.valid_until) continue;
    const span = upgradeSpan(row, ordered);
    // Not in force any more: the store pays the same or a better plan.
    if (span.until > at && better?.id !== row.plan_id) span.until = Math.min(at, span.until);
    upgrades.set(row.id, span);
  }
  const busy = [...upgrades.values()]
    .filter((span) => span.until > span.from)
    .sort((a, b) => a.from - b.from);
  const periodStart = sub?.current_period_start?.getTime() ?? 0;
  const periodEnd = sub?.current_period_end?.getTime() ?? 0;
  let daysUsedUntil = 0;

  return ordered
    .map((row): StoreRewardView => {
      const created = row.created_at.getTime();
      let span: Span = { from: created, until: row.valid_until?.getTime() ?? created };
      let left = Math.max(0, span.until - at);
      let used = 0;
      const total = (row.days ?? 0) * DAY_MS;

      if (row.kind === 'ai_topup') {
        const { topup } = row;
        used = topup?.tokens_purchased ? topup.tokens_used / topup.tokens_purchased : 1;
        if (topup?.state !== 'paid' || used >= 1) left = 0;
      } else if (row.kind === 'plan_upgrade') {
        span = upgrades.get(row.id) ?? span;
        left = live ? Math.min(total, Math.max(0, span.until - at)) : 0;
        used = total ? 1 - left / total : 1;
      } else {
        const from = advance(Math.max(created, daysUsedUntil), 0, busy);
        const until = advance(from, total, busy);
        daysUsedUntil = until;
        span = { from, until };
        // A purchase started another period: those days are not in it.
        const inPeriod = live && created >= periodStart && periodEnd > at;
        const waits = busy.reduce(
          (sum, { from: start, until: end }) =>
            sum + Math.max(0, Math.min(end, until) - Math.max(start, from, at)),
          0,
        );
        left = inPeriod ? Math.max(0, until - Math.max(at, from) - waits) : 0;
        used = total ? 1 - left / total : 1;
      }

      const isWaiting =
        row.kind !== 'ai_topup' &&
        (span.from > at ||
          (row.kind === 'plan_days' &&
            busy.some(({ from, until }) => from <= at && at < until)));
      return {
        id: row.id,
        kind: row.kind,
        summary: row.summary,
        reason: row.reason,
        plan_name: row.plan?.name ?? null,
        days: row.days,
        from: new Date(span.from),
        until: row.valid_until ? new Date(span.until) : null,
        status: left <= 0 ? 'ended' : isWaiting ? 'waiting' : 'active',
        days_left: Math.ceil(left / DAY_MS),
        pauses_plan: row.kind === 'plan_upgrade' && row.period_end !== null,
        // 100 only when nothing is left.
        percent_used:
          used >= 1 ? 100 : Math.min(99, Math.round(Math.max(0, used) * 100)),
        seen: row.seen_at !== null,
      };
    })
    .reverse();
}

/** What Vendix gave to the store, as its owner sees it. */
@Injectable()
export class StoreRewardsService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  async list(storeId: number) {
    const [sub, rows] = await Promise.all([
      this.prisma.store_subscriptions.findUnique({
        where: { store_id: storeId },
        select: SUBSCRIPTION_SELECT,
      }),
      this.prisma.store_subscription_rewards.findMany({
        where: { store_id: storeId },
        select: REWARD_SELECT,
        orderBy: { id: 'asc' },
      }),
    ]);
    return {
      plan_name: sub?.paid_plan?.name ?? null,
      current_period_end: sub?.current_period_end ?? null,
      rewards: rewardsInUse(rows, sub).slice(0, REWARDS_SHOWN),
    };
  }

  /** The owner closed the notice: it is not shown again on any device. */
  async markSeen(storeId: number, ids: number[]): Promise<void> {
    await this.prisma.store_subscription_rewards.updateMany({
      where: { store_id: storeId, id: { in: ids }, seen_at: null },
      data: { seen_at: new Date() },
    });
  }
}
