import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { listedPlansWhere } from '../contracts/listed-plans.contract';
import { aiPoolLimitsFromPlan } from '../types/ai-pool';
import { AiTopupOffer } from './ai-topup-offers.service';
import { SubscriptionBillingService } from './subscription-billing.service';
import { SubscriptionResolverService } from './subscription-resolver.service';

/** A plan that gives more tokens for less money than one top-up. */
export interface AiTopupBetterPlan {
  plan_code: string;
  plan_name: string;
  billing_cycle: string;
  /** What the store would pay on top of its plan, per billing cycle. */
  extra_price: number;
  /** Monthly tokens it would get on top of the ones it has today. */
  extra_tokens: number;
  /** Pesos kept by changing plan instead of buying this top-up. */
  price_saved: number;
  /** Tokens gained over the ones of this top-up. */
  tokens_gained: number;
}

type Candidate = { code: string; name: string; price: Prisma.Decimal; tokens: number };

/** States with a plan in force and nothing pending to pay. */
const ADVICE_STATES = new Set(['active', 'trial']);

/**
 * QUI-1475 — «te conviene más subir de plan». Compares each top-up with the
 * plans in the store's own catalog, at today's prices and in the SAME billing
 * cycle, counting the whole cycle the store would pay: the notice never calls
 * cheaper something that costs more today. It only informs; it changes nothing
 * and a failure here never blocks a purchase.
 */
@Injectable()
export class AiTopupPlanAdviceService {
  private readonly logger = new Logger(AiTopupPlanAdviceService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly billing: SubscriptionBillingService,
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
        state: true,
        pending_plan_id: true,
        scheduled_plan_id: true,
        scheduled_cancel_at: true,
        paid_plan: true,
        plan: true,
        partner_override: { include: { base_plan: true } },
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

    // Tokens in force today, promotions included.
    const resolved = await this.resolver.resolveSubscription(storeId);
    const currentTokens =
      resolved.aiPool?.monthly_tokens ?? aiPoolLimitsFromPlan(plan).monthly_tokens;
    // A trial or unpaid plan costs nothing yet: the change costs the full price.
    const currentPrice = sub.paid_plan
      ? this.priceOf(sub.paid_plan, sub.partner_override)
      : new Prisma.Decimal(0);

    const overrides = await this.prisma.partner_plan_overrides.findMany({
      where: { organization_id: sub.store.organization_id, is_active: true },
      include: { base_plan: true },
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
    const candidates: Candidate[] = listed.map((p) => {
      const override = overrides.find((o) => o.base_plan_id === p.id) ?? null;
      return {
        code: override?.custom_code ?? p.code,
        name: override?.custom_name ?? p.name,
        price: this.priceOf(p, override),
        tokens: aiPoolLimitsFromPlan(p).monthly_tokens,
      };
    });

    const better: Record<string, AiTopupBetterPlan> = {};
    for (const offer of offers) {
      const best = candidates
        .map((c) => ({
          ...c,
          extraPrice: c.price.minus(currentPrice),
          extraTokens: c.tokens - currentTokens,
        }))
        // An upgrade (it costs more than today's plan), for less than the
        // top-up and with more tokens than it.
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
        extra_price: best.extraPrice.toNumber(),
        extra_tokens: best.extraTokens,
        price_saved: new Prisma.Decimal(offer.price).minus(best.extraPrice).toNumber(),
        tokens_gained: best.extraTokens - offer.tokens,
      };
    }
    return better;
  }

  /** What the store really pays per cycle: partner margin and tax included. */
  private priceOf(
    plan: {
      id: number;
      base_price: Prisma.Decimal;
      max_partner_margin_pct: Prisma.Decimal | null;
      tax_rate_pct: Prisma.Decimal;
    },
    override: Parameters<SubscriptionBillingService['computePricing']>[0]['partner_override'],
  ): Prisma.Decimal {
    const { effective_price } = this.billing.computePricing({
      plan,
      partner_override: override,
    });
    return effective_price
      .times(new Prisma.Decimal(plan.tax_rate_pct ?? 0).dividedBy(100).plus(1))
      .toDecimalPlaces(2);
  }
}
