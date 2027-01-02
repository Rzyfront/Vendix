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

/** Time (ms) left of the better plan given to the store; 0 without one in force. */
export const rewardTimeLeft = (
  sub: Parameters<typeof rewardPlanInForce>[0],
  now: Date = new Date(),
): number =>
  rewardPlanInForce(sub, now) ? sub.reward_plan_until!.getTime() - now.getTime() : 0;

/** The only way the super admin has to settle an open subscription invoice. */
export const OPEN_INVOICE_HELP =
  'La tienda tiene una factura de suscripción por pagar. Usa «Vender, renovar o cambiar plan» en su ficha: anula esa factura y registra el pago del plan.';

/** A billing period. */
export interface Period {
  start: Date | null;
  end: Date;
  /** Length (ms) of a renewal already paid that starts when this one ends. */
  prepaid?: number;
}

/** Time nobody paid for, at the end of the period of a store. */
export interface GivenTime {
  /** Where it left the end of the period. */
  valid_until: Date | null;
  created_at: Date;
  /** Days given as a reward: of its own plan, or of a better one meanwhile. */
  days?: number | null;
  /** The period a coupon replaced. */
  previous?: Period;
}

/**
 * QUI-1531 — what the store really paid. Given time is not money: it never
 * counts as balance in favour, but it is used first: while it lasts, what was
 * paid waits and keeps its value. Each reward or coupon ends exactly where it left
 * the period, so going back from the current end finds the ones still in it; a
 * period charged or rebuilt later ends elsewhere and keeps none. A coupon can
 * also have cut what was paid: never more than the days the store has left.
 */
export function paidPeriod(
  sub: {
    current_period_start?: Date | null;
    current_period_end: Date | null;
    prepaid?: number;
  },
  given: GivenTime[],
  now: Date = new Date(),
): Period | null {
  if (!sub.current_period_end) return null;
  const { current_period_end: end, prepaid = 0 } = sub;
  const { gifts: _gifts, ...paid } = withoutGivenTime(
    { start: sub.current_period_start ?? null, end, prepaid },
    given,
    now,
  );
  const until = new Date(end.getTime() + prepaid);
  return paid.end > until ? { ...paid, end: until } : paid;
}

interface Gift {
  days: number;
  created_at: Date;
}

/** How much (ms) of the given days was used at `at`, one gift after another. */
function giftTimeUsed(gifts: Gift[], at: Date): number {
  let given = 0;
  let unused = 0;
  let clock = 0;
  const moveTo = (time: number) => {
    unused = Math.max(0, unused - (time - clock));
    clock = time;
  };
  for (const { days, created_at } of [...gifts].sort(
    (a, b) => a.created_at.getTime() - b.created_at.getTime(),
  )) {
    if (created_at > at) break;
    moveTo(created_at.getTime());
    given += days * 86_400_000;
    unused += days * 86_400_000;
  }
  moveTo(at.getTime());
  return given - unused;
}

/** What was paid as it stands at `now`, and the gifts that made it wait. */
function withoutGivenTime(
  from: Period,
  given: GivenTime[],
  now: Date,
): Period & { gifts: Gift[] } {
  let gifts: Gift[] = [];
  let waited = 0;
  let period: Period = { start: from.start, end: from.end };
  const left = given
    .filter(({ days, previous }) => previous || days)
    .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
  for (;;) {
    const last = left.findIndex(
      ({ valid_until, created_at, previous }) =>
        valid_until?.getTime() === period.end.getTime() &&
        (previous || created_at.getTime() >= (period.start?.getTime() ?? 0)),
    );
    if (last < 0) break;
    const [{ days, previous, created_at }] = left.splice(last, 1);
    if (previous) {
      const before = withoutGivenTime(previous, left, created_at);
      gifts = [...before.gifts, ...gifts];
      // Until the coupon it is already counted.
      waited = giftTimeUsed(gifts, created_at);
      period = { start: before.start, end: before.end, prepaid: before.prepaid };
      break;
    }
    gifts.push({ days: days!, created_at });
    period = {
      start: period.start,
      end: new Date(period.end.getTime() - Math.round(days! * 86_400_000)),
    };
  }
  const wait = giftTimeUsed(gifts, now) - waited;
  period = {
    ...period,
    start: period.start && new Date(period.start.getTime() + wait),
    end: new Date(period.end.getTime() + wait),
  };
  if (!from.prepaid) return { ...period, gifts };
  // The renewal paid ahead is whole until the current period ends, even if what
  // is left of the current one was given.
  const usedUntil = Math.min(
    Math.max(period.end.getTime(), now.getTime()),
    from.end.getTime(),
  );
  return {
    start: period.start,
    end: new Date(usedUntil + from.prepaid),
    prepaid: from.prepaid,
    gifts,
  };
}

/**
 * QUI-1531 — length (ms) of the renewal the store already paid ahead, or 0. The
 * daily renewal charges the day before and only moves `next_billing_at`; the
 * period stays where it was. Given days move both dates the same, so what is
 * between them is the period of that invoice.
 */
export async function prepaidRenewal(
  db: Pick<Prisma.TransactionClient, 'subscription_invoices'>,
  sub: {
    id: number;
    current_period_end: Date | null;
    next_billing_at?: Date | null;
  },
): Promise<number> {
  if (!sub.current_period_end || !sub.next_billing_at) return 0;
  const ahead = sub.next_billing_at.getTime() - sub.current_period_end.getTime();
  if (ahead <= 0) return 0;
  const renewal = await db.subscription_invoices.findFirst({
    where: {
      store_subscription_id: sub.id,
      // The renewal leaves it empty; plan changes and purchases do not.
      OR: [{ change_kind: null }, { change_kind: 'renewal' }],
    },
    orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    select: { state: true, period_start: true, period_end: true },
  });
  return renewal?.state === 'paid' &&
    renewal.period_end.getTime() - renewal.period_start.getTime() === ahead
    ? ahead
    : 0;
}

/**
 * Payload of `promotional_applied` when the coupon moved the end of a period.
 * `openInvoiceIds`: what the store owed then. Paying it later keeps these dates,
 * so only then the days of the coupon count as paid.
 */
export const couponExtensionPayload = (
  previous: Period,
  until: Date,
  openInvoiceIds: number[] = [],
) => ({
  extended_period: {
    from_start: previous.start?.toISOString() ?? null,
    from_end: previous.end.toISOString(),
    to_end: until.toISOString(),
    ...(previous.prepaid ? { from_prepaid_ms: previous.prepaid } : {}),
    ...(openInvoiceIds.length ? { open_invoice_ids: openInvoiceIds } : {}),
  },
});

/**
 * Payload of the `renewed` event when the store buys a period while it uses a
 * better plan given by Vendix: the new period ends `ms` later, and nobody paid
 * for that time.
 */
export const keptGiftPayload = (ms: number, until: Date) => ({
  kept_gift: { ms, to_end: until.toISOString() },
});

function keptGift(event: CouponEvent): GivenTime[] {
  const kept = (
    event.payload as { kept_gift?: { ms: number; to_end: string } } | null
  )?.kept_gift;
  return kept
    ? [
        {
          valid_until: new Date(kept.to_end),
          created_at: event.created_at,
          days: kept.ms / 86_400_000,
        },
      ]
    : [];
}

interface CouponEvent {
  payload: Prisma.JsonValue;
  created_at: Date;
}

const extendedPeriod = (event: CouponEvent) =>
  (
    event.payload as {
      extended_period?: {
        from_start: string | null;
        from_end: string;
        to_end: string;
        from_prepaid_ms?: number;
        open_invoice_ids?: number[];
      };
    } | null
  )?.extended_period;

function couponExtension(event: CouponEvent, paidInvoices: Set<number>): GivenTime[] {
  const extended = extendedPeriod(event);
  if (!extended) return [];
  if (extended.open_invoice_ids?.some((id) => paidInvoices.has(id))) return [];
  return [
    {
      valid_until: new Date(extended.to_end),
      created_at: event.created_at,
      previous: {
        start: extended.from_start ? new Date(extended.from_start) : null,
        end: new Date(extended.from_end),
        prepaid: extended.from_prepaid_ms,
      },
    },
  ];
}

/** Reads the rewards and coupons of a store to find what it really paid. */
export async function readPaidPeriod(
  db: Pick<
    Prisma.TransactionClient,
    'store_subscription_rewards' | 'subscription_events' | 'subscription_invoices'
  >,
  sub: {
    id: number;
    current_period_start?: Date | null;
    current_period_end: Date | null;
    next_billing_at?: Date | null;
  },
  now: Date = new Date(),
): Promise<Period | null> {
  const [prepaid, rewards, events] = await Promise.all([
    prepaidRenewal(db, sub),
    db.store_subscription_rewards.findMany({
      where: {
        store_subscription_id: sub.id,
        kind: { in: ['plan_days', 'plan_upgrade'] },
      },
      select: {
        kind: true,
        days: true,
        valid_until: true,
        period_end: true,
        created_at: true,
      },
    }),
    db.subscription_events.findMany({
      where: {
        store_subscription_id: sub.id,
        type: { in: ['promotional_applied', 'renewed'] },
      },
      select: { payload: true, created_at: true },
    }),
  ]);
  const owed = events.flatMap(
    (event) => extendedPeriod(event)?.open_invoice_ids ?? [],
  );
  const paid = owed.length
    ? await db.subscription_invoices.findMany({
        where: {
          id: { in: owed },
          store_subscription_id: sub.id,
          state: 'paid',
        },
        select: { id: true },
      })
    : [];
  const paidInvoices = new Set(paid.map(({ id }) => id));
  return paidPeriod(
    { ...sub, prepaid },
    [
      // A better plan makes the own days wait: it also moved the period.
      ...rewards.map(({ kind, days, valid_until, period_end, created_at }) => ({
        days,
        created_at,
        valid_until: kind === 'plan_upgrade' ? period_end : valid_until,
      })),
      ...events.flatMap((event) => [
        ...couponExtension(event, paidInvoices),
        ...keptGift(event),
      ]),
    ],
    now,
  );
}
