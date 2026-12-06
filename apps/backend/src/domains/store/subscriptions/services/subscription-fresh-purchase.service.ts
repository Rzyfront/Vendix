import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { SubscriptionBillingService } from './subscription-billing.service';
import { SubscriptionPaymentService } from './subscription-payment.service';
import { SubscriptionResolverService } from './subscription-resolver.service';
import { PromotionalApplyService } from './promotional-apply.service';

const DECIMAL_ZERO = new Prisma.Decimal(0);
const DAY_MS = 24 * 60 * 60 * 1000;

export interface FreshPurchaseInput {
  storeId: number;
  planId: number;
  userId: number | null;
  couponCode: string | null;
  /** Bloque de aceptación (no-reembolso, términos) que se mergea en la factura. */
  acknowledgmentMetadata: Record<string, unknown>;
  /** URL de retorno ya resuelta por el llamador (`dto.returnUrl ?? default`). */
  redirectUrl: string;
  /** El llamador resuelve el correo del usuario; se invoca solo si hay cobro. */
  resolveCustomerEmail: () => Promise<string | undefined>;
}

export type FreshPurchaseResult =
  | { kind: 'free_plan'; subscription: any }
  | { kind: 'no_invoice'; subscription: any }
  | { kind: 'pending_payment'; subscription: any; widget: any; invoiceId: number };

/**
 * Compra fresca de una tienda sin suscripción: crea la suscripción
 * (`pending_payment`, o `active` si el plan es gratis), emite la primera
 * factura y prepara el widget de Wompi. Extraído tal cual de
 * `SubscriptionCheckoutController.commit` para que el checkout de organización
 * (comercios del aliado, ODD vendix-factura-api S6) lo reutilice. No da prueba
 * gratis: el checkout es una compra explícita.
 */
@Injectable()
export class SubscriptionFreshPurchaseService {
  constructor(
    private readonly billing: SubscriptionBillingService,
    private readonly payment: SubscriptionPaymentService,
    private readonly resolver: SubscriptionResolverService,
    private readonly promotional: PromotionalApplyService,
    private readonly prisma: GlobalPrismaService,
  ) {}

  async commitFreshPurchase(
    input: FreshPurchaseInput,
  ): Promise<FreshPurchaseResult> {
    const { storeId, planId, userId, couponCode } = input;
    const created = await this.createFreshSubscription(
      storeId,
      planId,
      userId,
      couponCode,
    );
    await this.resolver.invalidate(storeId);

    const totalDecimal = new Prisma.Decimal(created.effective_price);
    if (totalDecimal.lessThanOrEqualTo(DECIMAL_ZERO)) {
      // Free plan: subscription is already `active` → apply coupon
      // synchronously so the overlay lands before the response returns.
      if (couponCode) {
        await this.safeApplyCoupon(storeId, couponCode, userId);
      }
      return { kind: 'free_plan', subscription: created };
    }

    const invoice = await this.billing.issueInvoice(created.id, {
      fromPlanId: null,
      toPlanId: planId,
      changeKind: 'initial',
    });
    if (!invoice) {
      return { kind: 'no_invoice', subscription: created };
    }

    // Stamp pending_* fields so confirmPendingChange can mutate plan after gateway confirms.
    await this.prisma.store_subscriptions.update({
      where: { id: created.id },
      data: {
        pending_plan_id: planId,
        pending_change_invoice_id: invoice.id,
        pending_change_kind: 'initial',
        pending_change_started_at: new Date(),
        pending_revert_state: 'no_plan' as any,
      },
    });

    // G8 — persistir aceptación de no-reembolso en metadata de la factura.
    await this.mergeInvoiceAckMetadata(invoice.id, input.acknowledgmentMetadata);

    const customerEmail = await input.resolveCustomerEmail();
    const { widget } = await this.payment.prepareWidgetCharge(invoice.id, {
      customerEmail,
      redirectUrl: input.redirectUrl,
    });

    return {
      kind: 'pending_payment',
      subscription: created,
      widget,
      invoiceId: invoice.id,
    };
  }

  async createFreshSubscription(
    storeId: number,
    planId: number,
    userId: number | null,
    couponCode: string | null = null,
  ) {
    const plan = await this.prisma.subscription_plans.findUnique({
      where: { id: planId },
    });
    if (!plan) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_001,
        'Plan not found',
      );
    }
    if (plan.archived_at || plan.state !== 'active') {
      throw new VendixHttpException(
        ErrorCodes.PLAN_001,
        'Plan no disponible para suscripción',
      );
    }

    const pricing = this.billing.computePricing({ plan });
    const now = new Date();
    const cycleMs = this.billingCycleMs(plan.billing_cycle);
    const periodEnd = new Date(now.getTime() + cycleMs);

    // Paid plans MUST land in `pending_payment` until the Wompi webhook (or
    // POS confirm) reports the charge as APPROVED. Only the SubscriptionState
    // Listener (subscription.payment.succeeded) is allowed to promote them
    // to `active`. No-charge plans skip the invoice/charge cycle and go
    // straight to `active`. The resolved effective price already includes
    // partner surcharges/margins, so base-free plans with a surcharge still
    // remain in the paid pipeline.
    const isFreePlan = pricing.effective_price.lessThanOrEqualTo(DECIMAL_ZERO);
    const initialState = isFreePlan ? 'active' : 'pending_payment';

    return this.prisma.$transaction(async (tx) => {
      const dup = await tx.store_subscriptions.findUnique({
        where: { store_id: storeId },
      });
      if (dup) {
        throw new VendixHttpException(
          ErrorCodes.SUBSCRIPTION_010,
          'Store already has a subscription',
        );
      }

      // S2.1 — Persist the coupon code in metadata so the
      // SubscriptionStateListener can apply it on transition to `active`
      // (pending_payment → active path after the Wompi webhook).
      const subMetadata: Record<string, unknown> | null = couponCode
        ? { pending_coupon_code: couponCode }
        : null;

      const created = await tx.store_subscriptions.create({
        data: {
          store_id: storeId,
          // Bill-against plan must be set even while pending_payment so
          // issueInvoice() can emit the first invoice. The gate blocks by
          // `state` (pending_payment → block) regardless of plan_id, and
          // resolved_features stays empty until confirmPendingChange() runs,
          // so no feature leaks before payment. Mirrors Path D (applyResubscribe).
          plan_id: plan.id,
          paid_plan_id: isFreePlan ? plan.id : null,
          partner_override_id: null,
          state: initialState,
          effective_price: pricing.effective_price,
          vendix_base_price: pricing.base_price,
          partner_margin_amount: pricing.margin_amount,
          currency: 'COP',
          resolved_features: isFreePlan
            ? ((plan.ai_feature_flags as Prisma.InputJsonValue) ?? Prisma.JsonNull)
            : {},
          trial_ends_at: null,
          current_period_start: now,
          current_period_end: periodEnd,
          next_billing_at: periodEnd,
          metadata: subMetadata as Prisma.InputJsonValue,
        },
        include: { plan: true },
      });

      await tx.subscription_events.create({
        data: {
          store_subscription_id: created.id,
          type: 'state_transition',
          from_state: 'draft',
          to_state: initialState,
          payload: {
            reason: isFreePlan
              ? 'checkout_fresh_purchase_free_plan'
              : 'checkout_fresh_purchase_awaiting_payment',
            plan_id: plan.id,
            plan_code: plan.code,
          } as Prisma.InputJsonValue,
          triggered_by_user_id: userId,
        },
      });

      return created;
    });
  }

  private async safeApplyCoupon(
    storeId: number,
    code: string,
    userId: number | null,
  ): Promise<void> {
    try {
      await this.promotional.applyCoupon(storeId, code, userId);
    } catch (err) {
      // Surface as a non-fatal warning. The frontend already validated the
      // coupon; failures here are edge races (e.g. promo expired between
      // preview and commit). Operator can re-apply manually.
      // eslint-disable-next-line no-console
      console.warn(
        `[SubscriptionFreshPurchase] applyCoupon failed for store ${storeId} (${code}): ${(err as Error).message}`,
      );
    }
  }

  /**
   * G8 — Mergea el bloque de aceptación de no-reembolso en
   * subscription_invoices.metadata sin sobrescribir las claves existentes
   * (prorated, credit_applied, etc.).
   */
  private async mergeInvoiceAckMetadata(
    invoiceId: number,
    ack: Record<string, unknown>,
  ): Promise<void> {
    const current = await this.prisma.subscription_invoices.findUnique({
      where: { id: invoiceId },
      select: { metadata: true },
    });
    const existing =
      current?.metadata && typeof current.metadata === 'object'
        ? (current.metadata as Record<string, unknown>)
        : {};
    const merged = { ...existing, ...ack } as Prisma.InputJsonValue;
    await this.prisma.subscription_invoices.update({
      where: { id: invoiceId },
      data: { metadata: merged },
    });
  }

  private billingCycleMs(cycle: string): number {
    switch (cycle) {
      case 'monthly':
        return 30 * DAY_MS;
      case 'quarterly':
        return 90 * DAY_MS;
      case 'semiannual':
        return 180 * DAY_MS;
      case 'annual':
        return 365 * DAY_MS;
      case 'lifetime':
        return 100 * 365 * DAY_MS;
      default:
        return 30 * DAY_MS;
    }
  }
}
