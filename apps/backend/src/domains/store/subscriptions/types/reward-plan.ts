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

/** The only way the super admin has to settle an open subscription invoice. */
export const OPEN_INVOICE_HELP =
  'La tienda tiene una factura de suscripción por pagar. Usa «Vender, renovar o cambiar plan» en su ficha: anula esa factura y registra el pago del plan.';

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
  /** The period a coupon replaced. */
  previous?: Period;
}

/**
 * QUI-1531 — what the store really paid. Given time is not money: it never
 * counts as balance in favour. Each reward or coupon ends exactly where it left
 * the period, so going back from the current end finds the ones still in it; a
 * period charged or rebuilt later ends elsewhere and keeps none. A coupon can
 * also have cut what was paid: never more than the days the store has left.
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
    const [{ days, previous }] = left.splice(last, 1);
    period = previous ?? {
      start: period.start,
      end: new Date(period.end.getTime() - days! * 86_400_000),
    };
  }
  return period.end > sub.current_period_end
    ? { start: period.start, end: sub.current_period_end }
    : period;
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
    ...(openInvoiceIds.length ? { open_invoice_ids: openInvoiceIds } : {}),
  },
});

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
  const owed = coupons.flatMap(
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
  return paidPeriod(sub, [
    ...rewards,
    ...coupons.flatMap((event) => couponExtension(event, paidInvoices)),
  ]);
}
