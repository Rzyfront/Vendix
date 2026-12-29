import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { listedPlansWhere } from '../contracts/listed-plans.contract';
import { aiPoolLimitsFromPlan } from '../types/ai-pool';
import { AiTopupOffer } from './ai-topup-offers.service';
import { SubscriptionProrationService } from './subscription-proration.service';
import { SubscriptionResolverService } from './subscription-resolver.service';

/** A plan whose cycle costs a bit more and gives more tokens than one top-up. */
export interface AiTopupBetterPlan {
  plan_code: string;
  plan_name: string;
  billing_cycle: string;
  /**
   * What the store pays the day it changes: the new plan minus the unused part
   * of the current one, and a new cycle starts. Often more than `extra_price`.
   */
  today_price: number;
  /** From the next cycle on, what it pays on top of today's plan. */
  extra_price: number;
  /** Monthly tokens it would get on top of the ones it has today. */
  extra_tokens: number;
  /** Pesos kept TODAY by changing plan instead; 0 when it costs the same or more. */
  price_saved: number;
  /** Tokens gained over the ones of this top-up. */
  tokens_gained: number;
}

type Candidate = {
  code: string;
  name: string;
  todayPrice: Prisma.Decimal;
  extraPrice: Prisma.Decimal;
  extraTokens: number;
};

/** States with a plan in force and nothing pending to pay. */
const ADVICE_STATES = new Set(['active', 'trial']);

/**
 * QUI-1475 — «te conviene más subir de plan». Compares each top-up with the
 * plans in the store's own catalog, in the SAME billing cycle. Prices come from
 * the same quote the checkout charges (`SubscriptionProrationService.preview`),
 * so the notice tells what is paid today apart from what is paid per cycle, and
 * only claims savings (`price_saved`) when today's payment is really lower than
 * the top-up. It only informs; a failure here never blocks a purchase.
 */
@Injectable()
export class AiTopupPlanAdviceService {
  private readonly logger = new Logger(AiTopupPlanAdviceService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly proration: SubscriptionProrationService,
    private readonly resolver: SubscriptionResolverService,
  ) {}

  /** Better plan per offer code; offers without one are left out. */
  async forOffers(
    storeId: number,
    offers: AiTopupOffer[],
  ): Promise<Record<string, AiTopupBetterPlan>> {
    try {
      return await this.compare(storeId, offers);
    } catch (err) {
      this.logger.warn(
        `AI_TOPUP_PLAN_ADVICE_FAILED storeId=${storeId}: ${err instanceof Error ? err.message : err}`,
      );
      return {};
    }
  }

  private async compare(
    storeId: number,
    offers: AiTopupOffer[],
  ): Promise<Record<string, AiTopupBetterPlan>> {
    if (!offers.length) return {};
    const sub = await this.prisma.store_subscriptions.findUnique({
      where: { store_id: storeId },
      select: {
        id: true,
        state: true,
        pending_plan_id: true,
        scheduled_plan_id: true,
        scheduled_cancel_at: true,
        paid_plan: true,
        plan: true,
        store: {
          select: {
            organization_id: true,
            organizations: { select: { is_partner: true } },
          },
        },
      },
    });
    const plan = sub?.paid_plan ?? sub?.plan;
    // A change or cancellation already on its way: today's plan is not the one
    // to compare with.
    const leaving = sub?.pending_plan_id || sub?.scheduled_plan_id || sub?.scheduled_cancel_at;
    if (!sub || !plan || leaving || !ADVICE_STATES.has(String(sub.state))) {
      return {};
    }
    // Paid only once: there is no «después» to compare per cycle.
    if (plan.billing_cycle === 'lifetime') return {};

    // Tokens in force today, promotions included.
    const resolved = await this.resolver.resolveSubscription(storeId);
    const currentTokens =
      resolved.aiPool?.monthly_tokens ?? aiPoolLimitsFromPlan(plan).monthly_tokens;
    const overrides = await this.prisma.partner_plan_overrides.findMany({
      where: { organization_id: sub.store.organization_id, is_active: true },
    });
    const listed = await this.prisma.subscription_plans.findMany({
      where: {
        AND: [
          listedPlansWhere(
            sub.store.organizations?.is_partner
              ? overrides.map((o) => o.base_plan_id)
              : null,
          ),
          { billing_cycle: plan.billing_cycle, id: { not: plan.id } },
        ],
      },
    });
    const currentTaxRate = sub.paid_plan?.tax_rate_pct;
    // The checkout invoices a change before switching the plan, so today's
    // payment carries the tax of the current one. A trial moves to the new plan
    // first and is invoiced with its tax.
    const invoicedPlan = sub.state === 'trial' ? null : sub.plan;
    const fewestTokens = Math.min(...offers.map((o) => o.tokens));
    const quoted = await Promise.all(
      listed
        .map((p) => ({
          p,
          extraTokens: aiPoolLimitsFromPlan(p).monthly_tokens - currentTokens,
        }))
        .filter(({ extraTokens }) => extraTokens > fewestTokens)
        .map(async ({ p, extraTokens }): Promise<Candidate | null> => {
          const override = overrides.find((o) => o.base_plan_id === p.id);
          // A plan that cannot be quoted is left out; the others still show.
          const quote = await this.proration.preview(sub.id, p.id).catch((err) => {
            this.logger.warn(
              `AI_TOPUP_PLAN_QUOTE_FAILED storeId=${storeId} planId=${p.id}: ` +
                `${err instanceof Error ? err.message : err}`,
            );
            return null;
          });
          if (!quote) return null;
          return {
            code: override?.custom_code ?? p.code,
            name: override?.custom_name ?? p.name,
            todayPrice: this.withTax(
              quote.proration_amount,
              (invoicedPlan ?? p).tax_rate_pct,
            ),
            // A trial or unpaid plan costs nothing yet: old price is zero.
            extraPrice: this.withTax(quote.new_effective_price, p.tax_rate_pct).minus(
              this.withTax(quote.old_effective_price, currentTaxRate),
            ),
            extraTokens,
          };
        }),
    );
    const candidates = quoted.filter((c): c is Candidate => c !== null);

    const better: Record<string, AiTopupBetterPlan> = {};
    for (const offer of offers) {
      const best = candidates
        // An upgrade (it costs more than today's plan) that adds to each cycle
        // less than the top-up and gives more tokens than it.
        .filter(
          (c) =>
            c.extraPrice.greaterThan(0) &&
            c.extraPrice.lessThan(offer.price) &&
            c.extraTokens > offer.tokens,
        )
        .sort(
          (a, b) => a.extraPrice.comparedTo(b.extraPrice) || b.extraTokens - a.extraTokens,
        )[0];
      if (!best) continue;
      better[offer.code] = {
        plan_code: best.code,
        plan_name: best.name,
        billing_cycle: plan.billing_cycle,
        today_price: best.todayPrice.toNumber(),
        extra_price: best.extraPrice.toNumber(),
        extra_tokens: best.extraTokens,
        price_saved: Prisma.Decimal.max(
          new Prisma.Decimal(offer.price).minus(best.todayPrice),
          0,
        ).toNumber(),
        tokens_gained: best.extraTokens - offer.tokens,
      };
    }
    return better;
  }

  /** Invoices add the tax on top of the quoted price. */
  private withTax(
    price: string,
    taxRatePct: Prisma.Decimal | null | undefined,
  ): Prisma.Decimal {
    return new Prisma.Decimal(price)
      .times(new Prisma.Decimal(taxRatePct ?? 0).dividedBy(100).plus(1))
      .toDecimalPlaces(2);
  }
}
