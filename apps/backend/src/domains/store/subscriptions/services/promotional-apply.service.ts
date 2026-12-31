import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  Prisma,
  store_subscription_state_enum,
  store_subscriptions,
  subscription_billing_cycle_enum,
} from '@prisma/client';
import Redis from 'ioredis';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import {
  SubscriptionResolverService,
  computePromoOverlayState,
} from './subscription-resolver.service';
import {
  EnsureOperationalContext,
  SubscriptionStateService,
} from './subscription-state.service';
import {
  AI_FEATURE_KEYS,
  FeatureConfig,
  ResolvedFeatures,
} from '../types/access.types';
import {
  couponExtensionPayload,
  OPEN_INVOICE_HELP,
  prepaidRenewal,
} from '../types/reward-plan';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { PromotionalRulesEvaluator } from '../evaluators/promotional-rules.evaluator';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Fallback promo-window length (in days) derived from the promo plan's
 * billing cycle when `promo_rules.duration_days` is not provided. Lifetime
 * promos never lapse, so their window is anchored ~100 years out.
 */
const BILLING_CYCLE_DAYS: Record<subscription_billing_cycle_enum, number> = {
  monthly: 30,
  quarterly: 90,
  semiannual: 180,
  annual: 365,
  lifetime: 36500,
};

/**
 * Result of a coupon validation request. Distinguishes between a hard "not
 * found" (no plan with that code) and a soft "not eligible" (plan exists but
 * the store fails the promo_rules — expired, max_uses reached, etc.).
 */
export interface CouponValidationResult {
  valid: boolean;
  /** Discriminator codes consumed by the frontend reason mapper. */
  reason?:
    | 'not_found'
    | 'expired'
    | 'already_used'
    | 'not_eligible'
    | 'invalid_state';
  reasons_blocked?: string[];
  plan?: {
    id: number;
    code: string;
    name: string;
    description: string | null;
    plan_type: string;
    base_price: string;
    currency: string;
    promo_priority: number;
  };
  overlay_features?: Record<string, unknown>;
  duration_days?: number | null;
  starts_at?: string | null;
  expires_at?: string | null;
}

export interface CouponApplyOptions {
  /** Never shorten the period of an active store that already paid past the coupon. */
  keepPaidPeriod?: boolean;
  /** Someone else adds it: the store keeps its auto-renewal and its scheduled cancellation. */
  keepRenewalChoice?: boolean;
  /** Reject it if the store owes an invoice: paying it later would add no time. */
  rejectOpenInvoice?: boolean;
  /** Reject it if the coupon the store already has would stay instead. */
  rejectCouponInTheWay?: boolean;
}

/** The coupon a store keeps when a new one does not replace it. */
export interface CouponInTheWay {
  name: string;
  until: Date | null;
}

const longDate = new Intl.DateTimeFormat('es-CO', {
  dateStyle: 'long',
  timeZone: 'America/Bogota',
});

export const couponInTheWayError = ({ name, until }: CouponInTheWay) =>
  new VendixHttpException(
    ErrorCodes.PROMO_001,
    `Esta tienda ya tiene el cupón «${name}»${
      until ? `, vigente hasta el ${longDate.format(until)}` : ''
    }. Mientras siga vigente, este cupón no lo reemplaza.`,
  );

/** What `applyCoupon` adds to `apply`. */
export interface CouponRecord {
  /** Saved together with the coupon and its period, or not at all. */
  record?: (
    tx: Prisma.TransactionClient,
    before: store_subscriptions,
  ) => Promise<void>;
}

/** Dates of a store once a coupon is added. */
export interface CouponDates {
  period_end: Date;
  /** `null` when nothing will be charged. */
  next_billing_at: Date | null;
  /** End of the subscription, if the store asked to cancel. */
  cancels_at: Date | null;
}

@Injectable()
export class PromotionalApplyService {
  private readonly logger = new Logger(PromotionalApplyService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly resolver: SubscriptionResolverService,
    private readonly eventEmitter: EventEmitter2,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly evaluator: PromotionalRulesEvaluator,
    private readonly stateService: SubscriptionStateService,
  ) {}

  /**
   * S2.1 — Validate a redemption code for a given store. Read-only; never
   * mutates state. Returns a discriminator-style result so the frontend can
   * show a precise reason (not_found vs expired vs already_used vs not_eligible).
   */
  async validateCoupon(
    storeId: number,
    code: string,
  ): Promise<CouponValidationResult> {
    const normalized = (code ?? '').trim();
    if (!normalized) {
      return { valid: false, reason: 'not_found' };
    }

    const promoPlan = await this.prisma.subscription_plans.findFirst({
      where: {
        redemption_code: normalized,
      },
    });

    if (!promoPlan) {
      return { valid: false, reason: 'not_found' };
    }

    if (promoPlan.state !== 'active' || promoPlan.archived_at) {
      return { valid: false, reason: 'invalid_state' };
    }

    if (
      (promoPlan.plan_type as unknown as string) !== 'promotional' &&
      !promoPlan.is_promotional
    ) {
      return { valid: false, reason: 'invalid_state' };
    }

    const eligibility = await this.evaluator.evaluate(storeId, promoPlan.id);
    if (!eligibility.eligible) {
      const blocked = eligibility.reasons_blocked;
      let reason: CouponValidationResult['reason'] = 'not_eligible';
      if (blocked.includes('expired') || blocked.includes('not_started')) {
        reason = 'expired';
      } else if (
        blocked.includes('max_uses_reached') ||
        blocked.includes('max_uses_per_org_reached')
      ) {
        reason = 'already_used';
      }
      return {
        valid: false,
        reason,
        reasons_blocked: blocked,
      };
    }

    // S2.1 — Idempotency guard: if the same store already has THIS promo
    // applied, surface as `already_used` so the UI can show "Cupón ya
    // aplicado" instead of letting the user retry.
    const existing = await this.prisma.store_subscriptions.findFirst({
      where: { store_id: storeId, promotional_plan_id: promoPlan.id },
      select: { id: true },
    });
    if (existing) {
      return { valid: false, reason: 'already_used' };
    }

    const rules = (promoPlan.promo_rules ?? {}) as {
      starts_at?: string;
      ends_at?: string;
      duration_days?: number;
    };

    return {
      valid: true,
      plan: {
        id: promoPlan.id,
        code: promoPlan.code,
        name: promoPlan.name,
        description: promoPlan.description,
        plan_type: promoPlan.plan_type as unknown as string,
        base_price: promoPlan.base_price.toFixed(2),
        currency: promoPlan.currency,
        promo_priority: promoPlan.promo_priority,
      },
      overlay_features: this.coerceFeatures(
        promoPlan.ai_feature_flags,
      ) as Record<string, unknown>,
      duration_days:
        typeof rules.duration_days === 'number' ? rules.duration_days : null,
      starts_at: rules.starts_at ?? null,
      expires_at: rules.ends_at ?? null,
    };
  }

  /**
   * S2.1 — Apply a redemption code to an existing store subscription. Wraps
   * `apply()` with the redemption_code lookup + auditable event metadata.
   * Idempotent: re-applying the same coupon to the same store is a no-op
   * (no event duplication, no overwrite of promotional_applied_at).
   */
  async applyCoupon(
    storeId: number,
    code: string,
    triggeredByUserId: number | null,
    options: CouponApplyOptions = {},
  ): Promise<void> {
    const normalized = (code ?? '').trim();
    if (!normalized) {
      throw new VendixHttpException(ErrorCodes.PROMO_001, 'Código inválido');
    }

    const promoPlan = await this.prisma.subscription_plans.findFirst({
      where: { redemption_code: normalized },
    });
    if (!promoPlan) {
      throw new VendixHttpException(
        ErrorCodes.PROMO_001,
        'Cupón no encontrado',
      );
    }

    const sub = await this.prisma.store_subscriptions.findUnique({
      where: { store_id: storeId },
    });
    if (!sub) {
      throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_001);
    }

    // Idempotency: same coupon already applied → no-op.
    if (sub.promotional_plan_id === promoPlan.id) {
      this.logger.log(
        `Coupon ${normalized} already applied to store ${storeId}; skipping`,
      );
      return;
    }

    const rules = (promoPlan.promo_rules ?? {}) as {
      duration_days?: number;
    };

    await this.apply(storeId, promoPlan.id, {
      ...options,
      record: async (tx, before) => {
        const extension = await this.paidPeriodExtended(tx, before);
        await tx.subscription_events.create({
          data: {
            store_subscription_id: sub.id,
            type: 'promotional_applied',
            from_state: null,
            to_state: null,
            payload: {
              redemption_code: normalized,
              promo_plan_id: promoPlan.id,
              promo_plan_code: promoPlan.code,
              duration_days: rules.duration_days ?? null,
              overlay_features: this.coerceFeatures(promoPlan.ai_feature_flags),
              redeemed_by_user_id: triggeredByUserId,
              ...extension,
            } as unknown as Prisma.InputJsonValue,
            triggered_by_user_id: triggeredByUserId,
          },
        });
      },
    });
  }

  /**
   * QUI-1531 — the coupon the store already has, if a new one with this
   * priority would not replace it. `null` when the new one would be used.
   */
  async couponInTheWay(
    storeId: number,
    priority: number,
  ): Promise<CouponInTheWay | null> {
    const sub = await this.prisma.store_subscriptions.findUnique({
      where: { store_id: storeId },
      include: { promotional_plan: true },
    });
    return sub ? this.staysOver(sub, priority) : null;
  }

  /** The coupon in force that a new one with this priority does not replace. */
  private staysOver(
    sub: {
      promotional_plan: {
        name: string;
        promo_priority: number;
        promo_rules: Prisma.JsonValue;
      } | null;
      promotional_applied_at: Date | null;
    },
    priority: number,
  ): CouponInTheWay | null {
    const current = this.promoInForce(sub);
    if (!current || current.promo_priority < priority) return null;
    return {
      name: current.name,
      until: computePromoOverlayState(
        current.promo_rules,
        sub.promotional_applied_at,
      ).overlayExpiresAt,
    };
  }

  /**
   * QUI-1531 — the dates a store would have with this coupon, under the rules
   * of `apply()` with every option on. Throws if the store owes an invoice.
   * Read-only.
   */
  async datesWithCoupon(
    storeId: number,
    promoPlanId: number,
  ): Promise<CouponDates> {
    const [promoPlan, sub] = await Promise.all([
      this.prisma.subscription_plans.findUnique({ where: { id: promoPlanId } }),
      this.prisma.store_subscriptions.findUnique({
        where: { store_id: storeId },
        include: { plan: { select: { is_free: true } } },
      }),
    ]);
    if (!promoPlan) throw new VendixHttpException(ErrorCodes.PROMO_001);
    if (!sub) throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_001);

    const now = new Date();
    const couponEnd = new Date(
      now.getTime() + this.resolvePromoDurationDays(promoPlan) * DAY_MS,
    );
    const prepaid = await prepaidRenewal(this.prisma, sub);
    const { keepsDates, periodEnd } = this.withPaidPeriod(sub, couponEnd, prepaid);
    if (!keepsDates) await this.requireNoOpenInvoice(this.prisma, sub.id);
    const period_end = keepsDates
      ? new Date(
          sub.current_period_end!.getTime() + (sub.scheduled_cancel_at ? 0 : prepaid),
        )
      : this.stateService.computeReactivationWindow({
          now,
          originalPeriodEnd: sub.current_period_end,
          cycleDays: 0,
          requestedPeriodEnd: periodEnd,
        }).periodEnd;
    const staysCancelled =
      (sub.state === 'active' || sub.state === 'trial') &&
      sub.scheduled_cancel_at;
    const cancels_at = !staysCancelled
      ? null
      : keepsDates
        ? sub.scheduled_cancel_at
        : period_end;
    return {
      period_end,
      cancels_at,
      next_billing_at:
        // The daily renewal never bills a trial.
        cancels_at || sub.state === 'trial' || !sub.plan || sub.plan.is_free
          ? null
          : keepsDates
            ? sub.next_billing_at
            : period_end,
    };
  }

  /**
   * A coupon never cuts what an active store already paid, also when it paid
   * the next period ahead (`prepaid`): it keeps its dates. If it asked to cancel,
   * its period goes up to what it paid, and the cancellation with it.
   */
  private withPaidPeriod(
    sub: {
      state: store_subscription_state_enum;
      current_period_end: Date | null;
      scheduled_cancel_at: Date | null;
    },
    couponEnd: Date,
    prepaid: number,
  ): { keepsDates: boolean; periodEnd: Date } {
    const end = sub.state === 'active' ? sub.current_period_end : null;
    if (!end) return { keepsDates: false, periodEnd: couponEnd };
    const paidUntil = new Date(end.getTime() + prepaid);
    if (paidUntil <= couponEnd) return { keepsDates: false, periodEnd: couponEnd };
    return {
      keepsDates: end > couponEnd || !sub.scheduled_cancel_at,
      periodEnd: paidUntil,
    };
  }

  /** The coupon of the store, unless its days are over. */
  private promoInForce<T extends { promo_rules: Prisma.JsonValue }>(sub: {
    promotional_plan: T | null;
    promotional_applied_at: Date | null;
  }): T | null {
    if (!sub.promotional_plan) return null;
    const { overlayActive, overlayExpiresAt } = computePromoOverlayState(
      sub.promotional_plan.promo_rules,
      sub.promotional_applied_at,
    );
    return overlayExpiresAt && !overlayActive ? null : sub.promotional_plan;
  }

  /**
   * QUI-1531 — writes down what the store had, whatever its state, before the
   * coupon moved the end of its period: the days of a coupon are never money
   * when it upgrades. If that end was already over, nothing is left paid.
   */
  private async paidPeriodExtended(
    tx: Prisma.TransactionClient,
    before: {
      id: number;
      current_period_start: Date | null;
      current_period_end: Date | null;
      next_billing_at: Date | null;
    },
  ): Promise<object> {
    const end = before.current_period_end;
    if (!end) return {};
    const after = await tx.store_subscriptions.findUnique({
      where: { id: before.id },
      select: { current_period_end: true },
    });
    const until = after?.current_period_end;
    if (!until || until.getTime() === end.getTime()) return {};
    return couponExtensionPayload(
      {
        start: before.current_period_start,
        end,
        prepaid: await prepaidRenewal(tx, before),
      },
      until,
      await this.openInvoiceIds(tx, before.id),
    );
  }

  private async openInvoiceIds(
    db: Pick<Prisma.TransactionClient, 'subscription_invoices'>,
    subscriptionId: number,
  ): Promise<number[]> {
    const open = await db.subscription_invoices.findMany({
      where: {
        store_subscription_id: subscriptionId,
        state: { in: ['issued', 'overdue'] },
      },
      select: { id: true },
    });
    return open.map(({ id }) => id);
  }

  /**
   * QUI-1531 — an active store that pays a pending invoice keeps its dates, so
   * after the coupon it would pay a period and receive no days for it.
   */
  private async requireNoOpenInvoice(
    db: Pick<Prisma.TransactionClient, 'subscription_invoices'>,
    subscriptionId: number,
  ): Promise<void> {
    if ((await this.openInvoiceIds(db, subscriptionId)).length) {
      throw new VendixHttpException(
        ErrorCodes.PROMO_001,
        `${OPEN_INVOICE_HELP} Después agrega el cupón.`,
      );
    }
  }

  async apply(
    storeId: number,
    promoPlanId: number,
    options: CouponApplyOptions & CouponRecord = {},
  ): Promise<void> {
    const promoPlan = await this.prisma.subscription_plans.findUnique({
      where: { id: promoPlanId },
    });

    if (!promoPlan || !promoPlan.is_promotional) {
      throw new VendixHttpException(ErrorCodes.PROMO_001);
    }

    // G9 — strict eligibility gate. Read-only; throws on rule violation.
    const eligibility = await this.evaluator.evaluate(storeId, promoPlanId);
    if (!eligibility.eligible) {
      throw new VendixHttpException(
        ErrorCodes.PROMO_NOT_ELIGIBLE,
        `Promo no elegible: ${eligibility.reasons_blocked.join(', ')}`,
      );
    }

    // The lock comes first and the reads after it see what it waited for: days
    // given by someone else at the same time are never cut (QUI-1531).
    const applied = await this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        await tx.$queryRaw`SELECT id FROM store_subscriptions WHERE store_id = ${storeId} FOR UPDATE`;
        const sub = await tx.store_subscriptions.findUnique({
          where: { store_id: storeId },
          include: {
            plan: true,
            promotional_plan: true,
            partner_override: { include: { base_plan: true } },
          },
        });

        if (!sub) {
          throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_001);
        }
        // The same coupon got here first (double redemption).
        if (options.record && sub.promotional_plan_id === promoPlanId) return null;

        // Checked again under the lock: someone may have added one meanwhile.
        if (options.rejectCouponInTheWay) {
          const inTheWay = this.staysOver(sub, promoPlan.promo_priority);
          if (inTheWay) throw couponInTheWayError(inTheWay);
        }

        // QUI-1531: a coupon whose days are over never beats the new one.
        const currentPromo = this.promoInForce(sub);
        const effectivePromoPlan = this.resolveHighestPriorityPromo(
          currentPromo,
          promoPlan,
        );

        // RNC-39: no_plan rows have no base plan to derive features from.
        const baseFeatures = this.coerceFeatures(
          sub.plan?.ai_feature_flags ?? null,
        );
        let resolvedFeatures: ResolvedFeatures = baseFeatures;

        if (sub.partner_override?.feature_overrides) {
          resolvedFeatures = this.applyPartnerRestriction(
            resolvedFeatures,
            this.coerceFeatures(sub.partner_override.feature_overrides),
          );
        }

        const promoFeatures = this.coerceFeatures(
          effectivePromoPlan.ai_feature_flags,
        );
        resolvedFeatures = this.applyOverlayUnion(resolvedFeatures, promoFeatures);

        const now = new Date();
        const currentState = sub.state as store_subscription_state_enum;

        // Derive the promo window from the EFFECTIVE (winning) promo plan so the
        // extension reflects the overlay actually governing features.
        const effectivePromoFull =
          currentPromo && effectivePromoPlan.id === currentPromo.id
            ? currentPromo
            : promoPlan;
        const durationDays = this.resolvePromoDurationDays(effectivePromoFull);
        const couponEnd = new Date(now.getTime() + durationDays * DAY_MS);

        // BUSINESS RULE — applying a free plan or a coupon IS an activation like
        // any other: the store must come out operational no matter which state it
        // came in from.
        //
        // This used to be gated on a local `REACTIVATABLE_STATES` list that
        // deliberately excluded `cancelled` / `expired`. That exclusion WAS the
        // bug: when the gate evaluated to false the method still wrote the feature
        // overlay and returned HTTP 200 without ever calling the state service, so
        // the UI reported "plan activado" while the store stayed degraded — a
        // silent success, the worst failure mode available.
        //
        // Whether a transition is needed, and by which legal route, is no longer
        // decided here. That policy lives in `ensureOperational`, so the call is
        // UNCONDITIONAL: the seam is a no-op when the store is already
        // `active`/`trial`, takes one hop from grace/suspended/blocked/draft/
        // no_plan/pending_payment, and walks `cancelled`/`expired` out through
        // `pending_payment` (never by shortcutting their terminality). Its exit
        // guard re-reads the row and throws if the store did not end up
        // operational, so a 200 from here now means what it says.
        //
        // Everything runs in this transaction, holding the row lock since before
        // the store was read: if anything fails nothing is saved, and the dates
        // that decide are the ones the store really has (QUI-1531).
        //
        // `periodEnd` is passed as the promo window base. The seam owns the whole
        // scheduling cleanup from here on — `scheduled_cancel_at`, `auto_renew`,
        // `suspend_at`, `cancel_at`, `grace_*_until`, `lock_reason` and the
        // `current_period_*` / `next_billing_at` window (minus the grace days the
        // store already consumed) — so none of it is duplicated in the overlay
        // update below. Two writers computing the same window is exactly how they
        // drift apart again.
        //
        // QUI-1531: with `keepPaidPeriod`, a store that already paid past the
        // coupon keeps its dates; the coupon only adds its features.
        const { keepsDates: paidPastCoupon, periodEnd } = options.keepPaidPeriod
          ? this.withPaidPeriod(sub, couponEnd, await prepaidRenewal(tx, sub))
          : { keepsDates: false, periodEnd: couponEnd };
        if (options.rejectOpenInvoice && !paidPastCoupon) {
          await this.requireNoOpenInvoice(tx, sub.id);
        }
        const context: EnsureOperationalContext = {
          reason: 'promotional_coupon_reactivation',
          periodEnd,
          keepRenewalChoice: options.keepRenewalChoice,
          payload: {
            promo_plan_id: effectivePromoPlan.id,
            previous_state: currentState,
            duration_days: durationDays,
            current_period_end: periodEnd.toISOString(),
          },
        };
        const reactivated = paidPastCoupon
          ? null
          : await this.stateService.ensureOperationalInTx(tx, storeId, context);

        await tx.store_subscriptions.update({
          where: { id: sub.id },
          data: {
            promotional_plan_id: effectivePromoPlan.id,
            promotional_applied_at: now,
            resolved_features: resolvedFeatures as unknown as Prisma.InputJsonValue,
            resolved_at: now,
            updated_at: now,
          },
        });
        await options.record?.(tx, sub);

        return {
          promoPlanId: effectivePromoPlan.id,
          previousPromoPlanId: sub.promotional_plan_id,
          reactivated: reactivated && {
            context,
            result: { ...reactivated, fromState: currentState },
          },
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
    if (!applied) return;

    if (applied.reactivated) {
      const { context, result } = applied.reactivated;
      await this.stateService.announceOperational(storeId, context, result);
    }

    // Invalidate AFTER the state transition + overlay write so the next
    // resolve reflects both the new state and the overlay features.
    await this.resolver.invalidate(storeId);
    await this.invalidateRedisCache(storeId);

    this.eventEmitter.emit('subscription.promotional.applied', {
      storeId,
      promoPlanId: applied.promoPlanId,
      previousPromoPlanId: applied.previousPromoPlanId,
    });
  }

  /**
   * Derive the promo window length in days: prefer an explicit
   * `promo_rules.duration_days`, otherwise fall back to the plan's billing
   * cycle. All math is epoch-ms (UTC-safe) per the backend date convention.
   */
  private resolvePromoDurationDays(promoPlan: {
    promo_rules: Prisma.JsonValue | null;
    billing_cycle: subscription_billing_cycle_enum;
  }): number {
    const rules =
      promoPlan.promo_rules && typeof promoPlan.promo_rules === 'object'
        ? (promoPlan.promo_rules as { duration_days?: unknown })
        : {};
    if (typeof rules.duration_days === 'number' && rules.duration_days > 0) {
      return rules.duration_days;
    }
    return BILLING_CYCLE_DAYS[promoPlan.billing_cycle] ?? 30;
  }

  /**
   * Alias for `remove()`.
   */
  async revoke(storeId: number): Promise<void> {
    return this.remove(storeId);
  }

  async remove(storeId: number): Promise<void> {
    const sub = await this.prisma.store_subscriptions.findUnique({
      where: { store_id: storeId },
      include: {
        plan: true,
        partner_override: { include: { base_plan: true } },
      },
    });

    if (!sub) {
      throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_001);
    }

    if (!sub.promotional_plan_id) {
      return;
    }

    // RNC-39: no_plan rows have no base plan to derive features from.
    const baseFeatures = this.coerceFeatures(
      sub.plan?.ai_feature_flags ?? null,
    );
    let resolvedFeatures: ResolvedFeatures = baseFeatures;

    if (sub.partner_override?.feature_overrides) {
      resolvedFeatures = this.applyPartnerRestriction(
        resolvedFeatures,
        this.coerceFeatures(sub.partner_override.feature_overrides),
      );
    }

    await this.prisma.store_subscriptions.update({
      where: { id: sub.id },
      data: {
        promotional_plan_id: null,
        promotional_applied_at: null,
        resolved_features: resolvedFeatures as unknown as Prisma.InputJsonValue,
        resolved_at: new Date(),
        updated_at: new Date(),
      },
    });

    await this.resolver.invalidate(storeId);
    await this.invalidateRedisCache(storeId);

    this.eventEmitter.emit('subscription.promotional.removed', {
      storeId,
      removedPromoPlanId: sub.promotional_plan_id,
    });
  }

  private resolveHighestPriorityPromo(
    currentPromo: { promo_priority: number } | null,
    newPromo: { promo_priority: number },
  ): {
    id: number;
    ai_feature_flags: unknown;
    is_promotional: boolean;
    promo_priority: number;
  } & Record<string, unknown> {
    if (!currentPromo) {
      return newPromo as any;
    }
    return currentPromo.promo_priority >= newPromo.promo_priority
      ? (currentPromo as any)
      : (newPromo as any);
  }

  private coerceFeatures(raw: unknown): ResolvedFeatures {
    const out: ResolvedFeatures = {};
    if (!raw || typeof raw !== 'object') return out;
    const obj = raw as Record<string, unknown>;
    for (const key of AI_FEATURE_KEYS) {
      const value = obj[key];
      if (value && typeof value === 'object') {
        out[key] = value as FeatureConfig;
      }
    }
    return out;
  }

  private applyPartnerRestriction(
    base: ResolvedFeatures,
    override: ResolvedFeatures,
  ): ResolvedFeatures {
    const result: ResolvedFeatures = {};
    for (const key of AI_FEATURE_KEYS) {
      const b = base[key];
      const o = override[key];
      if (!b) continue;

      if (!o) {
        result[key] = { ...b };
        continue;
      }

      const merged: FeatureConfig = {
        enabled: b.enabled && (o.enabled ?? true),
        degradation: b.degradation,
      };

      const capFields: Array<keyof FeatureConfig> = [
        'monthly_tokens_cap',
        'daily_messages_cap',
        'retention_days',
        'indexed_docs_cap',
        'monthly_jobs_cap',
      ];
      for (const f of capFields) {
        const bv = b[f];
        const ov = o[f];
        if (typeof bv === 'number' && typeof ov === 'number') {
          (merged as any)[f] = Math.min(bv, ov);
        } else if (typeof bv === 'number') {
          (merged as any)[f] = bv;
        }
      }

      if (b.period) merged.period = b.period;

      result[key] = merged;
    }
    return result;
  }

  private applyOverlayUnion(
    base: ResolvedFeatures,
    overlay: ResolvedFeatures,
  ): ResolvedFeatures {
    const result: ResolvedFeatures = {};
    for (const key of AI_FEATURE_KEYS) {
      const b = base[key];
      const o = overlay[key];

      if (!b && !o) continue;

      if (b && !o) {
        result[key] = { ...b };
        continue;
      }

      if (!b && o) {
        result[key] = { ...o };
        continue;
      }

      const merged: FeatureConfig = {
        enabled: (b!.enabled ?? false) || (o!.enabled ?? false),
        degradation: b!.degradation ?? o!.degradation,
      };

      const capFields: Array<keyof FeatureConfig> = [
        'monthly_tokens_cap',
        'daily_messages_cap',
        'retention_days',
        'indexed_docs_cap',
        'monthly_jobs_cap',
      ];
      for (const f of capFields) {
        const bv = b![f];
        const ov = o![f];
        if (typeof bv === 'number' && typeof ov === 'number') {
          (merged as any)[f] = Math.max(bv, ov);
        } else if (typeof bv === 'number') {
          (merged as any)[f] = bv;
        } else if (typeof ov === 'number') {
          (merged as any)[f] = ov;
        }
      }

      if (b!.period || o!.period) merged.period = b!.period ?? o!.period;

      result[key] = merged;
    }
    return result;
  }

  private async invalidateRedisCache(storeId: number): Promise<void> {
    try {
      await this.redis.del(`sub:features:${storeId}`);
    } catch (err) {
      this.logger.warn(
        `Failed to invalidate Redis cache for store ${storeId}: ${(err as Error).message}`,
      );
    }
  }
}
