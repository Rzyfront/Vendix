import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';

const ACTIVE_STATES: Prisma.store_subscriptionsWhereInput['state'] = {
  in: ['active', 'trial', 'grace_soft', 'grace_hard'],
};

const CHURN_STATES = ['cancelled', 'expired'] as const;

/**
 * A subscription counts as paid when it has at least one paid invoice with a
 * total above $0. Trials and $0 plans (acceso exclusivo, promotional) never
 * reach that, so they stay out of the paid churn (OPS-37: the panel showed
 * 69 % churn in November because expiring trials were counted).
 */
export const PAID_SUBSCRIPTION_WHERE: Prisma.store_subscriptionsWhereInput = {
  invoices: { some: { state: 'paid', total: { gt: 0 } } },
};

export interface MRRResult {
  value: Prisma.Decimal;
  currency: string;
  monthly_avg: Prisma.Decimal;
}

export interface ChurnCounts {
  rate_pct: number;
  cancelled_count: number;
  active_at_start: number;
}

/**
 * Headline fields are the paid churn (subscriptions with a paid invoice above
 * $0). `all` keeps the previous definition (every subscription, trials and $0
 * plans included) so both can be shown side by side.
 */
export interface ChurnResult extends ChurnCounts {
  all: ChurnCounts;
}

export interface ARPUResult {
  value: Prisma.Decimal;
  currency: string;
  active_subs: number;
}

export interface LTVResult {
  value: Prisma.Decimal | null;
  currency: string;
}

export interface ActiveBreakdownResult {
  by_state: Record<string, number>;
  by_plan: Array<{ plan_id: number; plan_name: string; count: number }>;
  by_billing_cycle: Array<{ billing_cycle: string; count: number }>;
}

export interface SignupSourcesResult {
  total: number;
  /** Signups whose organization has a stored source. */
  with_source: number;
  /** channel → count; organizations without data land in `sin_dato`. */
  by_channel: Array<{ channel: string; count: number }>;
}

export interface MRREvolutionPoint {
  month: string; // YYYY-MM
  mrr: Prisma.Decimal;
}

/**
 * SaaS metrics for superadmin dashboard.
 *
 * MRR: paid invoice revenue recognized in the period / months in period. Each
 *      invoice counts only for the share of its service period that overlaps the
 *      window (an annual invoice adds 1/12 per month), so quarterly and annual
 *      subscriptions are not dropped because their period ends after the window.
 * Churn: cancellations in period / active subs at period start, over paid
 *        subscriptions (headline) and over every subscription (`all`).
 * ARPU: MRR (monthly) / active subs at period start.
 * LTV: ARPU / churn_rate (null when churn=0).
 *
 * All money math via Prisma.Decimal (vendix-saas-billing skill).
 * Period boundaries assumed UTC-safe (vendix-date-timezone).
 */
@Injectable()
export class SubscriptionMetricsService {
  private readonly currency = 'COP';

  constructor(private readonly prisma: GlobalPrismaService) {}

  // ─── MRR ───────────────────────────────────────────────────────────
  async getMRR(periodStart: Date, periodEnd: Date): Promise<MRRResult> {
    // Overlap, not containment: an invoice whose service period runs past the
    // window (every annual and quarterly one, and most monthly ones) used to be
    // excluded, which left MRR, ARPU and LTV at $0 with paid invoices on file.
    const invoices = await this.prisma.subscription_invoices.findMany({
      where: {
        state: 'paid',
        period_start: { lt: periodEnd },
        // gte: an empty period (start == end == periodStart) is counted by
        // recognizedShare, so the query must not drop it.
        period_end: { gte: periodStart },
      },
      select: {
        total: true,
        period_start: true,
        period_end: true,
        issued_at: true,
        metadata: true,
      },
    });

    const total = invoices
      .reduce(
        (sum, inv) =>
          sum.add(this.recognizedShare(inv, periodStart.getTime(), periodEnd.getTime())),
        new Prisma.Decimal(0),
      )
      .toDecimalPlaces(2);
    const months = this.monthsBetween(periodStart, periodEnd);
    const monthlyAvg = total
      .div(new Prisma.Decimal(Math.max(1, months)))
      .toDecimalPlaces(2);

    return {
      value: total,
      currency: this.currency,
      monthly_avg: monthlyAvg,
    };
  }

  // ─── Churn ─────────────────────────────────────────────────────────
  async getChurnRate(periodStart: Date, periodEnd: Date): Promise<ChurnResult> {
    const [paid, all] = await Promise.all([
      this.countChurn(periodStart, periodEnd, PAID_SUBSCRIPTION_WHERE),
      this.countChurn(periodStart, periodEnd),
    ]);
    return { ...paid, all };
  }

  private async countChurn(
    periodStart: Date,
    periodEnd: Date,
    subscriptionWhere?: Prisma.store_subscriptionsWhereInput,
  ): Promise<ChurnCounts> {
    // Cancellations within the period via subscription_events
    const cancelledEvents = await this.prisma.subscription_events.findMany({
      where: {
        created_at: { gte: periodStart, lte: periodEnd },
        OR: [
          { type: 'cancelled' },
          {
            type: 'state_transition',
            to_state: { in: [...CHURN_STATES] },
          },
        ],
        ...(subscriptionWhere
          ? { store_subscription: subscriptionWhere }
          : {}),
      },
      select: { store_subscription_id: true },
      distinct: ['store_subscription_id'],
    });
    const cancelledCount = cancelledEvents.length;

    // Active subs at period start: subs created before periodStart and
    // still alive at periodStart (i.e. not yet cancelled/expired before that).
    // Approximation: subs in active/trial/grace_* whose started_at < periodStart,
    // OR subs currently in cancelled/expired but whose cancelled_at >= periodStart.
    const activeAtStart = await this.prisma.store_subscriptions.count({
      where: {
        ...(subscriptionWhere ?? {}),
        OR: [
          {
            state: { in: ['active', 'trial', 'grace_soft', 'grace_hard'] },
            started_at: { lt: periodStart },
          },
          {
            state: { in: [...CHURN_STATES] },
            started_at: { lt: periodStart },
            cancelled_at: { gte: periodStart },
          },
        ],
      },
    });

    const ratePct =
      activeAtStart > 0
        ? Math.round((cancelledCount / activeAtStart) * 10000) / 100
        : 0;

    return {
      rate_pct: ratePct,
      cancelled_count: cancelledCount,
      active_at_start: activeAtStart,
    };
  }

  // ─── ARPU ──────────────────────────────────────────────────────────
  async getARPU(periodStart: Date, periodEnd: Date): Promise<ARPUResult> {
    const [mrr, activeSubs] = await Promise.all([
      this.getMRR(periodStart, periodEnd),
      this.prisma.store_subscriptions.count({
        where: {
          state: 'active',
          started_at: { lt: periodStart },
        },
      }),
    ]);

    const denom = new Prisma.Decimal(Math.max(1, activeSubs));
    const arpu = mrr.monthly_avg.div(denom).toDecimalPlaces(2);

    return {
      value: arpu,
      currency: this.currency,
      active_subs: activeSubs,
    };
  }

  // ─── LTV ───────────────────────────────────────────────────────────
  async getLTV(periodStart: Date, periodEnd: Date): Promise<LTVResult> {
    const [arpu, churn] = await Promise.all([
      this.getARPU(periodStart, periodEnd),
      this.getChurnRate(periodStart, periodEnd),
    ]);

    if (!churn.rate_pct || churn.rate_pct <= 0) {
      return { value: null, currency: this.currency };
    }

    // LTV = ARPU / (churn_rate / 100)
    const churnDecimal = new Prisma.Decimal(churn.rate_pct).div(100);
    const ltv = arpu.value.div(churnDecimal);

    return { value: ltv, currency: this.currency };
  }

  // ─── Active Breakdown ──────────────────────────────────────────────
  async getActiveBreakdown(): Promise<ActiveBreakdownResult> {
    const [byStateRows, byPlanRows] = await Promise.all([
      this.prisma.store_subscriptions.groupBy({
        by: ['state'],
        _count: { _all: true },
      }),
      this.prisma.store_subscriptions.groupBy({
        by: ['plan_id'],
        where: { state: { in: ['active', 'trial', 'grace_soft'] } },
        _count: { _all: true },
      }),
    ]);

    const by_state: Record<string, number> = {};
    for (const row of byStateRows) {
      by_state[String(row.state)] = row._count._all;
    }

    // RNC-39: plan_id may be null (no_plan rows). Filter those out — they
    // are surfaced separately via the by_state breakdown and have no plan
    // metadata to display.
    const planIds = byPlanRows
      .map((r) => r.plan_id)
      .filter((id): id is number => id !== null);
    const plans = planIds.length
      ? await this.prisma.subscription_plans.findMany({
          where: { id: { in: planIds } },
          select: { id: true, name: true, billing_cycle: true },
        })
      : [];
    const planById = new Map(plans.map((p) => [p.id, p] as const));

    const cycleCounts: Record<string, number> = {};

    const by_plan = byPlanRows
      .filter(
        (row): row is typeof row & { plan_id: number } => row.plan_id !== null,
      )
      .map((row) => {
        const plan = planById.get(row.plan_id);
        const cycle = plan?.billing_cycle ?? 'monthly';
        cycleCounts[cycle] = (cycleCounts[cycle] ?? 0) + row._count._all;

        return {
          plan_id: row.plan_id,
          plan_name: plan?.name ?? `Plan #${row.plan_id}`,
          count: row._count._all,
        };
      })
      .sort((a, b) => b.count - a.count);

    const by_billing_cycle = Object.entries(cycleCounts)
      .map(([billing_cycle, count]) => ({
        billing_cycle,
        count,
      }))
      .sort((a, b) => b.count - a.count);

    return { by_state, by_plan, by_billing_cycle };
  }

  // ─── Signup sources (OPS-37) ───────────────────────────────────────
  /**
   * Organizations created in the window grouped by
   * `signup_attribution.channel`. Signups are a handful per month, so they
   * are grouped in memory instead of with a raw JSON query.
   */
  async getSignupSources(
    periodStart: Date,
    periodEnd: Date,
  ): Promise<SignupSourcesResult> {
    const rows = await this.prisma.organizations.findMany({
      where: { created_at: { gte: periodStart, lt: periodEnd } },
      select: { signup_attribution: true },
    });

    const counts = new Map<string, number>();
    let withSource = 0;
    for (const row of rows) {
      const attribution = row.signup_attribution as { channel?: unknown } | null;
      const channel =
        attribution && typeof attribution.channel === 'string'
          ? attribution.channel
          : null;
      if (channel) withSource += 1;
      const key = channel ?? 'sin_dato';
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    return {
      total: rows.length,
      with_source: withSource,
      by_channel: [...counts.entries()]
        .map(([channel, count]) => ({ channel, count }))
        .sort((a, b) => b.count - a.count || a.channel.localeCompare(b.channel)),
    };
  }

  // ─── MRR Evolution ─────────────────────────────────────────────────
  async getMRREvolution(months = 12): Promise<MRREvolutionPoint[]> {
    const safeMonths = Math.max(1, Math.min(months, 36));
    const now = new Date();
    const buckets: Array<{ start: Date; end: Date; key: string }> = [];

    for (let i = safeMonths - 1; i >= 0; i--) {
      const start = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1, 0, 0, 0, 0),
      );
      const end = new Date(
        Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth() - i + 1,
          1,
          0,
          0,
          0,
          0,
        ),
      );
      const key = `${start.getUTCFullYear()}-${String(
        start.getUTCMonth() + 1,
      ).padStart(2, '0')}`;
      buckets.push({ start, end, key });
    }

    const overallStart = buckets[0].start;
    const overallEnd = buckets[buckets.length - 1].end;

    const invoices = await this.prisma.subscription_invoices.findMany({
      where: {
        state: 'paid',
        period_start: { lt: overallEnd },
        period_end: { gte: overallStart },
      },
      select: {
        total: true,
        period_start: true,
        period_end: true,
        issued_at: true,
        metadata: true,
      },
    });

    // Each month gets the share of every invoice whose service period overlaps
    // it, instead of the whole invoice landing on its first month.
    const totals = new Map<string, Prisma.Decimal>();
    for (const b of buckets) {
      totals.set(
        b.key,
        invoices.reduce(
          (sum, inv) =>
            sum.add(this.recognizedShare(inv, b.start.getTime(), b.end.getTime())),
          new Prisma.Decimal(0),
        ).toDecimalPlaces(2),
      );
    }

    return buckets.map((b) => ({
      month: b.key,
      mrr: totals.get(b.key) ?? new Prisma.Decimal(0),
    }));
  }

  // ─── helpers ───────────────────────────────────────────────────────
  /**
   * Part of an invoice total that belongs to [from, to): total × overlap / service
   * period. A degenerate period (end <= start) counts whole if it starts inside.
   * A prorated upgrade invoice stores the full cycle but its amount only covers
   * the days left, so it is recognized from max(period_start, issued_at).
   */
  private recognizedShare(
    inv: {
      total: Prisma.Decimal;
      period_start: Date;
      period_end: Date;
      issued_at?: Date | null;
      metadata?: unknown;
    },
    from: number,
    to: number,
  ): Prisma.Decimal {
    const prorated =
      (inv.metadata as { prorated?: boolean } | null | undefined)?.prorated ===
      true;
    let start = inv.period_start.getTime();
    if (prorated && inv.issued_at) {
      start = Math.min(
        Math.max(start, inv.issued_at.getTime()),
        inv.period_end.getTime(),
      );
    }
    const end = inv.period_end.getTime();
    const total = new Prisma.Decimal(inv.total);
    if (end <= start) {
      return start >= from && start < to ? total : new Prisma.Decimal(0);
    }
    const overlap = Math.min(end, to) - Math.max(start, from);
    if (overlap <= 0) return new Prisma.Decimal(0);
    if (overlap >= end - start) return total;
    return total.mul(overlap).div(end - start);
  }

  private monthsBetween(start: Date, end: Date): number {
    if (end.getTime() <= start.getTime()) return 1;
    const ms = end.getTime() - start.getTime();
    const days = ms / (1000 * 60 * 60 * 24);
    return Math.max(1, Math.round(days / 30.4375));
  }
}
