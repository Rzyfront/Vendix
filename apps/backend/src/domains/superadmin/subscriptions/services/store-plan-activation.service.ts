import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { SubscriptionBillingService } from '../../../store/subscriptions/services/subscription-billing.service';
import { SubscriptionManualPaymentService } from '../../../store/subscriptions/services/subscription-manual-payment.service';
import { SubscriptionStateService } from '../../../store/subscriptions/services/subscription-state.service';
import { SubscriptionResolverService } from '../../../store/subscriptions/services/subscription-resolver.service';
import { dropTrialConversionSnapshotInTx } from '../../../store/subscriptions/services/trial-conversion-snapshot';
import { ActivateStorePlanDto } from '../dto/activate-store-plan.dto';
import {
  computeActivationQuote,
  computeActivationWindow,
  isActivationStartInRange,
} from './store-plan-activation.helpers';

export interface ActivateStorePlanResult {
  store_id: number;
  subscription_id: number;
  plan_id: number;
  plan_name: string;
  state: string;
  invoice_id: number | null;
  invoice_number: string | null;
  payment_id: number | null;
  amount_paid: string | null;
  period_start: string | null;
  period_end: string | null;
  invoice_total: string | null;
}

type ChangeKind = 'initial' | 'trial_conversion' | 'resubscribe';

/**
 * El superadmin activa un plan SaaS a una tienda que pagó por consignación.
 * Sin bloqueantes: solo tienda y plan (`state='active'`) son obligatorios, y
 * se activa desde cualquier estado de suscripción (o sin fila).
 */
@Injectable()
export class StorePlanActivationService {
  private readonly logger = new Logger(StorePlanActivationService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly billing: SubscriptionBillingService,
    private readonly manualPaymentService: SubscriptionManualPaymentService,
    private readonly stateService: SubscriptionStateService,
    private readonly resolver: SubscriptionResolverService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  async activatePlan(
    storeId: number,
    dto: ActivateStorePlanDto,
    actorUserId: number,
  ): Promise<ActivateStorePlanResult> {
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: { id: true },
    });
    if (!store) {
      throw new VendixHttpException(ErrorCodes.STORE_FIND_001);
    }

    const plan = await this.prisma.subscription_plans.findUnique({
      where: { id: dto.plan_id },
    });
    if (!plan) {
      throw new VendixHttpException(ErrorCodes.PLAN_001, 'Plan not found');
    }
    if (plan.state !== 'active') {
      throw new VendixHttpException(
        ErrorCodes.PLAN_001,
        'Plan is not active for subscriptions',
      );
    }

    if (dto.starts_at && !isActivationStartInRange(dto.starts_at)) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_ACTIVATION_START_RANGE,
      );
    }

    const now = new Date();
    const { periodStart, periodEnd } = computeActivationWindow(
      plan.billing_cycle,
      dto.starts_at,
      now,
    );
    const round2 = (d: Prisma.Decimal) => d.toDecimalPlaces(2, 6);

    // ---- Tx 1: prepare the subscription row -------------------------------
    const prepared = await this.prisma.$transaction(async (tx: any) => {
      const locked = (await tx.$queryRaw(
        Prisma.sql`SELECT id FROM store_subscriptions WHERE store_id = ${storeId} FOR UPDATE`,
      )) as Array<{ id: number }>;

      if (!locked.length) {
        const pricing = this.billing.computePricing({
          plan: {
            id: plan.id,
            base_price: plan.base_price,
            max_partner_margin_pct: plan.max_partner_margin_pct,
          },
        });
        const quote = this.assertPaymentAllowed(pricing, undefined, dto);
        const created = await tx.store_subscriptions.create({
          data: {
            store_id: storeId,
            plan_id: plan.id,
            paid_plan_id: plan.id,
            state: 'pending_payment',
            effective_price: round2(pricing.effective_price),
            vendix_base_price: round2(pricing.base_price),
            partner_margin_amount: round2(pricing.margin_amount),
            currency: plan.currency,
            resolved_features:
              (plan.ai_feature_flags as Prisma.InputJsonValue) ??
              Prisma.JsonNull,
            current_period_start: periodStart,
            current_period_end: periodEnd,
            next_billing_at: periodEnd,
          },
        });
        await this.createPlanChangedEvent(tx, created.id, actorUserId, dto, {
          from: null,
          to: plan.id,
        });
        return {
          subscriptionId: created.id as number,
          oldPlanId: null as number | null,
          oldState: null as string | null,
          quote,
        };
      }

      const sub = await tx.store_subscriptions.findUniqueOrThrow({
        where: { id: locked[0].id },
        include: { partner_override: { include: { base_plan: true } } },
      });

      const pricing = this.billing.computePricing({
        plan: {
          id: plan.id,
          base_price: plan.base_price,
          max_partner_margin_pct: plan.max_partner_margin_pct,
        },
        partner_override: sub.partner_override as any,
      });

      const quote = this.assertPaymentAllowed(pricing, sub.metadata, dto);

      // Void open invoices (and their pending payments) of this subscription.
      const openInvoices = await tx.subscription_invoices.findMany({
        where: { store_subscription_id: sub.id, state: 'issued' },
      });
      for (const inv of openInvoices) {
        const invMeta =
          inv.metadata && typeof inv.metadata === 'object'
            ? (inv.metadata as Record<string, unknown>)
            : {};
        await tx.subscription_invoices.update({
          where: { id: inv.id },
          data: {
            state: 'void',
            metadata: {
              ...invMeta,
              void_reason: 'superadmin_plan_activation',
              voided_at: now.toISOString(),
            } as Prisma.InputJsonValue,
            updated_at: now,
          },
        });
        const pendingPayments = await tx.subscription_payments.findMany({
          where: { invoice_id: inv.id, state: 'pending' },
          select: { id: true, metadata: true },
        });
        for (const pp of pendingPayments) {
          const ppMeta =
            pp.metadata && typeof pp.metadata === 'object'
              ? (pp.metadata as Record<string, unknown>)
              : {};
          await tx.subscription_payments.update({
            where: { id: pp.id },
            data: {
              state: 'failed',
              metadata: {
                ...ppMeta,
                cancellation_reason: 'invoice_voided_superadmin_activation',
                cancelled_at: now.toISOString(),
              } as Prisma.InputJsonValue,
              updated_at: now,
            },
          });
        }
        await tx.partner_commissions.updateMany({
          where: { invoice_id: inv.id, state: 'accrued' },
          data: { state: 'reversed' },
        });
      }

      const updateData: Prisma.store_subscriptionsUncheckedUpdateInput = {
        plan_id: plan.id,
        paid_plan_id: plan.id,
        effective_price: round2(pricing.effective_price),
        vendix_base_price: round2(pricing.base_price),
        partner_margin_amount: round2(pricing.margin_amount),
        currency: plan.currency,
        resolved_features: (plan.ai_feature_flags ??
          {}) as Prisma.InputJsonValue,
        resolved_at: now,
        pending_plan_id: null,
        pending_change_invoice_id: null,
        pending_change_kind: null,
        pending_change_started_at: null,
        pending_revert_state: null,
        scheduled_plan_id: null,
        scheduled_plan_change_at: null,
        current_period_start: periodStart,
        current_period_end: periodEnd,
        next_billing_at: periodEnd,
        updated_at: now,
      };
      if (sub.state === 'trial') {
        updateData.trial_ends_at = null;
      }
      // `trial` counts as already operational for the reactivation seam, so
      // park it in `pending_payment` first; the payment / free activation
      // then walks it to `active`.
      if (sub.state === 'trial') {
        await this.stateService.transitionInTx(tx, storeId, 'pending_payment', {
          reason: 'superadmin_plan_activation',
          triggeredByUserId: actorUserId || undefined,
          payload: { source: 'superadmin_activation', to_plan_id: plan.id },
        });
      }
      await tx.store_subscriptions.update({
        where: { id: sub.id },
        data: updateData,
      });
      // The manual activation clears every pending_* column, so a kept trial
      // snapshot would be orphaned and could later send this paying store
      // back to an expired trial (release review P1-2).
      await dropTrialConversionSnapshotInTx(tx, sub.id);

      await this.createPlanChangedEvent(tx, sub.id, actorUserId, dto, {
        from: sub.plan_id ?? null,
        to: plan.id,
      });

      return {
        subscriptionId: sub.id as number,
        oldPlanId: (sub.plan_id ?? null) as number | null,
        oldState: sub.state as string,
        quote,
      };
    });

    const { subscriptionId, oldPlanId, oldState, quote } = prepared;
    const partialAccepted =
      dto.accept_partial_payment === true &&
      !quote.is_free &&
      new Prisma.Decimal(quote.shortfall).greaterThan(0);
    const changeKind: ChangeKind =
      oldPlanId == null
        ? 'initial'
        : oldState === 'trial'
          ? 'trial_conversion'
          : 'resubscribe';

    // ---- Invoice + payment / free activation ------------------------------
    // Not atomic with Tx 1: a failure here leaves the plan assigned.
    let invoice: Awaited<ReturnType<SubscriptionBillingService['issueInvoice']>>;
    try {
      invoice = await this.billing.issueInvoice(subscriptionId, {
        fromPlanId: oldPlanId,
        toPlanId: plan.id,
        changeKind,
      });

      const extraMetadata: Record<string, unknown> = {
        source: 'superadmin_activation',
        payment_method: dto.payment_method ?? null,
        notes: dto.notes ?? null,
      };
      if (partialAccepted) {
        extraMetadata.partial_payment = true;
        extraMetadata.shortfall = quote.shortfall;
        extraMetadata.invoice_total_expected = quote.invoice_total;
      }

      if (invoice) {
        await this.manualPaymentService.recordManualPayment(invoice.id, {
          bankReference: dto.reference?.trim() || `SA-${storeId}-${Date.now()}`,
          paidAt: this.parsePaidAt(dto.paid_at),
          amount:
            dto.amount != null
              ? new Prisma.Decimal(dto.amount)
              : new Prisma.Decimal(invoice.total),
          recordedByUserId: actorUserId,
          periodEnd: invoice.period_end,
          ...(dto.starts_at ? { periodStart } : {}),
          planId: plan.id,
          extraMetadata,
        });
      } else {
        await this.stateService.ensureOperational(storeId, {
          reason: 'superadmin_plan_activation',
          triggeredByUserId: actorUserId,
          periodEnd,
          ...(dto.starts_at ? { periodStart } : {}),
          giftFirst: true,
          planId: plan.id,
          payload: { ...extraMetadata, reference: dto.reference ?? null },
        });
      }
    } catch (e: any) {
      this.logger.error(
        `Plan activation failed after plan assignment: store=${storeId} subscription=${subscriptionId} plan=${plan.id}: ${e?.message ?? e}`,
        e?.stack,
      );
      if (
        e instanceof VendixHttpException &&
        e.errorCode === ErrorCodes.SUBSCRIPTION_010.code
      ) {
        throw new VendixHttpException(
          ErrorCodes.SUBSCRIPTION_010,
          'Esta activación ya se registró (solicitud duplicada). No la repitas: revisa la factura y el pago de la tienda.',
        );
      }
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_INTERNAL_ERROR,
        'El plan quedó asignado pero el pago no se registró. Reintenta la activación: es seguro, anula la factura pendiente y vuelve a emitir.',
      );
    }

    // ---- Post-commit side effects -----------------------------------------
    try {
      await this.resolver.invalidate(storeId);
    } catch (e: any) {
      this.logger.warn(
        `resolver.invalidate failed for store ${storeId}: ${e?.message ?? e}`,
      );
    }
    try {
      this.eventEmitter.emit('subscription.plan.changed', {
        storeId,
        subscriptionId,
        fromPlanId: oldPlanId,
        toPlanId: plan.id,
        kind: changeKind,
        mode: 'committed',
        invoiceId: invoice?.id ?? null,
        source: 'superadmin_activation',
      });
    } catch (e: any) {
      this.logger.warn(
        `subscription.plan.changed emit failed for store ${storeId}: ${e?.message ?? e}`,
      );
    }

    // ---- Response -----------------------------------------------------------
    const finalSub = await this.prisma.store_subscriptions.findUniqueOrThrow({
      where: { id: subscriptionId },
    });
    let payment: { id: number; amount: Prisma.Decimal } | null = null;
    let finalInvoice: {
      id: number;
      invoice_number: string;
      amount_paid: Prisma.Decimal | null;
    } | null = null;
    if (invoice) {
      finalInvoice = await this.prisma.subscription_invoices.findUnique({
        where: { id: invoice.id },
        select: { id: true, invoice_number: true, amount_paid: true },
      });
      payment = await this.prisma.subscription_payments.findFirst({
        where: { invoice_id: invoice.id, state: 'succeeded' },
        orderBy: { id: 'desc' },
        select: { id: true, amount: true },
      });
    }

    return {
      store_id: storeId,
      subscription_id: subscriptionId,
      plan_id: plan.id,
      plan_name: plan.name,
      state: finalSub.state,
      invoice_id: invoice?.id ?? null,
      invoice_number:
        finalInvoice?.invoice_number ?? invoice?.invoice_number ?? null,
      payment_id: payment?.id ?? null,
      amount_paid: payment
        ? new Prisma.Decimal(payment.amount).toFixed(2)
        : null,
      period_start: finalSub.current_period_start
        ? new Date(finalSub.current_period_start).toISOString()
        : null,
      period_end: finalSub.current_period_end
        ? new Date(finalSub.current_period_end).toISOString()
        : null,
      invoice_total: invoice
        ? new Prisma.Decimal(invoice.total).toFixed(2)
        : null,
    };
  }

  /**
   * Date-only `YYYY-MM-DD` -> noon UTC, so the day does not slip back in
   * Bogota (UTC-5). Full ISO timestamps are parsed as given.
   */
  private parsePaidAt(value?: string): Date {
    if (!value) return new Date();
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return new Date(`${value}T12:00:00Z`);
    }
    return new Date(value);
  }

  private async createPlanChangedEvent(
    tx: any,
    subscriptionId: number,
    actorUserId: number,
    dto: ActivateStorePlanDto,
    plans: { from: number | null; to: number },
  ): Promise<void> {
    await tx.subscription_events.create({
      data: {
        store_subscription_id: subscriptionId,
        type: 'plan_changed',
        payload: {
          source: 'superadmin_activation',
          from_plan_id: plans.from,
          to_plan_id: plans.to,
          payment_method: dto.payment_method ?? null,
          reference: dto.reference ?? null,
          notes: dto.notes ?? null,
        } as Prisma.InputJsonValue,
        triggered_by_user_id: actorUserId || null,
      },
    });
  }

  /**
   * Valida el monto contra el total a cobrar (antes de cualquier escritura).
   * Un faltante solo pasa con `accept_partial_payment` y una nota.
   */
  private assertPaymentAllowed(
    pricing: { effective_price: Prisma.Decimal; margin_amount: Prisma.Decimal },
    subscriptionMetadata: unknown,
    dto: ActivateStorePlanDto,
  ) {
    const quote = computeActivationQuote({
      pricing,
      subscriptionMetadata,
      amount: dto.amount,
    });
    if (!quote.is_free && new Prisma.Decimal(quote.shortfall).greaterThan(0)) {
      if (dto.accept_partial_payment !== true) {
        throw new VendixHttpException(
          ErrorCodes.SUBSCRIPTION_ACTIVATION_UNDERPAYMENT,
          `El monto recibido (${quote.amount_received}) es menor que el total a cobrar (${quote.invoice_total}); faltan ${quote.shortfall}. Marca "Aceptar pago parcial" e indica una nota.`,
        );
      }
      if (!dto.notes?.trim()) {
        throw new VendixHttpException(
          ErrorCodes.SUBSCRIPTION_ACTIVATION_UNDERPAYMENT,
          'Indica en las notas por qué se acepta un pago parcial',
        );
      }
    }
    return quote;
  }
}
