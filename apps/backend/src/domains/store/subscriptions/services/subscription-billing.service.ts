import { Injectable, Logger } from '@nestjs/common';
import {
  Prisma,
  subscription_billing_cycle_enum,
  subscription_change_kind_enum,
  subscription_invoices,
} from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  ComputedPricing,
  InvoiceLineItem,
  InvoicePreview,
  InvoiceSplitBreakdown,
} from '../types/billing.types';
import {
  buildSubscriptionItemCode,
  buildSubscriptionLineDescription,
  dianUnitCodeForBillingCycle,
} from '../types/subscription-invoice-fiscal.contract';
import { shouldLapseFreePlanAtPeriodEnd } from '../contracts/free-plan-lapse.contract';

/**
 * Advisory lock key (int4) for invoice numbering sequence.
 *
 * Postgres advisory locks take a bigint or two int4. We use a fixed namespace
 * int4 to serialize sequential `invoice_number` generation across processes.
 */
const ADVISORY_LOCK_KEY_INVOICE_NUMBER = 0x5341_4153; // "SAAS" ASCII nibbles

const DECIMAL_ZERO = new Prisma.Decimal(0);
const DECIMAL_ONE = new Prisma.Decimal(1);
const DECIMAL_100 = new Prisma.Decimal(100);

/**
 * Issues SaaS subscription invoices with correct revenue split between Vendix
 * and resellers.
 *
 * CRITICAL — Money math:
 *   - ALL arithmetic uses Prisma.Decimal (wraps decimal.js). No JS Number.
 *   - Rounding: HALF_EVEN (banker's rounding) at the storage boundary (2dp).
 *   - The `effective_price` seen by the store INCLUDES the partner margin +
 *     fixed surcharge; partner commission is computed from the same row so
 *     Vendix + partner share = store total by construction.
 *
 * CRITICAL — Partner margin bypass protection:
 *   On every invoice emission we re-read `base_plan.max_partner_margin_pct`
 *   and clamp `partner_override.margin_pct` at emission time. We never trust
 *   the snapshot in `store_subscriptions.partner_margin_amount` alone — that
 *   column is the resolver snapshot and may be stale vs. live plan edits.
 *
 * CRITICAL — Free-plan guard:
 *   When `effective_price = 0` AND partner share is 0 (no partner or fully
 *   subsidized), we SKIP invoice emission and silently advance the billing
 *   window + write a `renewed` event with `skipped_reason='zero_price'`.
 *   This keeps `core-free` plans from generating invoices.
 *   EXCEPTION: a zero-price plan that is promotional OR has `auto_renew=false`
 *   (and is not a fresh initial/resubscribe/trial_conversion) does NOT advance:
 *   we log FREE_PLAN_LAPSE_SKIP and return null so the state engine expires it
 *   at period end (see free-plan-lapse.contract.ts).
 *
 * CRITICAL — Race conditions:
 *   Invoice number sequence uses a Postgres advisory lock inside the issuing
 *   transaction. A concurrent issuing attempt on the same subscription is
 *   prevented by the FOR UPDATE lock on `store_subscriptions` at the start
 *   of the tx.
 */
@Injectable()
export class SubscriptionBillingService {
  private readonly logger = new Logger(SubscriptionBillingService.name);

  constructor(private readonly prisma: GlobalPrismaService) {}

  // ------------------------------------------------------------------
  // Public API
  // ------------------------------------------------------------------

  /**
   * Issue a new invoice for the current (or prorated) billing cycle.
   *
   * Returns either the newly created invoice or `null` when free-plan skip
   * kicked in (caller should treat as a no-op renewal).
   */
  async issueInvoice(
    storeSubscriptionId: number,
    opts: {
      prorated?: boolean;
      proratedAmount?: Prisma.Decimal;
      fromPlanId?: number | null;
      toPlanId?: number | null;
      changeKind?: subscription_change_kind_enum | null;
      invoicePreview?: InvoicePreview;
      skipPendingCredit?: boolean;
      /** Renewal cron: bill only if the next charge is still due by then. */
      dueBefore?: Date;
    } = {},
  ): Promise<subscription_invoices | null> {
    if (!Number.isInteger(storeSubscriptionId) || storeSubscriptionId <= 0) {
      throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_INTERNAL_ERROR);
    }

    return this.prisma.$transaction(
      async (tx: any) => {
        const locked = (await tx.$queryRaw(
          Prisma.sql`SELECT id FROM store_subscriptions WHERE id = ${storeSubscriptionId} FOR UPDATE`,
        )) as Array<{ id: number }>;
        if (!locked.length) {
          throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_001);
        }

        const sub = await tx.store_subscriptions.findUniqueOrThrow({
          where: { id: storeSubscriptionId },
          include: {
            plan: true,
            partner_override: { include: { base_plan: true } },
          },
        });

        // QUI-1531: days given after the cron made its list moved the charge.
        if (
          opts.dueBefore &&
          !(sub.next_billing_at && sub.next_billing_at <= opts.dueBefore)
        ) {
          this.logger.log(
            `INVOICE_SKIPPED_NOT_DUE sub=${sub.id} next=${sub.next_billing_at?.toISOString() ?? 'none'}`,
          );
          return null;
        }

        // QUI-1531: the store leaves before the period this would charge.
        if (
          opts.dueBefore &&
          sub.scheduled_cancel_at &&
          sub.scheduled_cancel_at <= opts.dueBefore
        ) {
          this.logger.log(
            `INVOICE_SKIPPED_SCHEDULED_CANCEL sub=${sub.id} cancels=${sub.scheduled_cancel_at.toISOString()}`,
          );
          return null;
        }

        // RNC-39: subscriptions in 'no_plan' have no plan_id. They MUST NOT
        // emit invoices — there is nothing to bill. Log and bail.
        if (!sub.plan_id || !sub.plan) {
          this.logger.warn(
            JSON.stringify({
              event: 'INVOICE_SKIPPED_NO_PLAN',
              subscription_id: sub.id,
              store_id: sub.store_id,
              state: sub.state,
              prorated: !!opts.prorated,
            }),
          );
          return null;
        }

        // Idempotent reuse / void of an existing pending invoice for this
        // subscription. Prevents duplicate billing rows when the user retries
        // checkout (closed widget, re-open) or changes plan while pending:
        //   - Same plan, still `issued`  → reuse the row (no new number, no
        //     duplicate partner commission). Caller treats as a no-op emission.
        //   - Different plan, still `issued` → void the old one and metadata
        //     mark it as `replaced_by_plan_change`; commission accrual on the
        //     old row gets cleaned up by the void path so there's no rev-share
        //     leak. Continue and emit a fresh invoice for the new plan.
        // Only runs for non-prorated emissions; proration emits its own
        // delta invoice and never collides with a pending full-period one.
        if (!opts.prorated) {
          const existingPending = await tx.subscription_invoices.findFirst({
            where: {
              store_subscription_id: sub.id,
              state: 'issued',
            },
            orderBy: { created_at: 'desc' },
          });
          if (existingPending) {
            // Resolve the plan_id this pending invoice was issued against so
            // we can detect a plan change. Line items carry plan_id in `meta`.
            const lineItems = Array.isArray(existingPending.line_items)
              ? (existingPending.line_items as unknown as InvoiceLineItem[])
              : [];
            const invoicePlanId = lineItems[0]?.meta?.plan_id ?? null;
            const samePlan =
              invoicePlanId === null || invoicePlanId === sub.plan_id;

            if (samePlan) {
              this.logger.log(
                JSON.stringify({
                  event: 'INVOICE_REUSED',
                  subscription_id: sub.id,
                  invoice_id: existingPending.id,
                  invoice_number: existingPending.invoice_number,
                  plan_id: sub.plan_id,
                }),
              );
              return existingPending;
            }

            // Plan changed since the previous emission. Void the old invoice
            // and any pending payments under it, then continue to emit a new
            // one for the current plan. Commission accrual: when `state` flips
            // off `issued` the partner_commissions row stays in `accrued` —
            // we mark it `voided` so the monthly batch skips it.
            const existingMeta =
              existingPending.metadata &&
              typeof existingPending.metadata === 'object'
                ? (existingPending.metadata as Record<string, unknown>)
                : {};
            await tx.subscription_invoices.update({
              where: { id: existingPending.id },
              data: {
                state: 'void',
                metadata: {
                  ...existingMeta,
                  void_reason: 'replaced_by_plan_change',
                  voided_at: new Date().toISOString(),
                  previous_plan_id: invoicePlanId,
                  new_plan_id: sub.plan_id,
                } as Prisma.InputJsonValue,
                updated_at: new Date(),
              },
            });

            // Cancel any pending payments tied to the voided invoice. There's
            // no `cancelled` state in subscription_payment_state_enum, so we
            // mark them `failed` with reason in metadata.
            const pendingPayments = await tx.subscription_payments.findMany({
              where: { invoice_id: existingPending.id, state: 'pending' },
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
                    cancellation_reason: 'invoice_voided_plan_change',
                    cancelled_at: new Date().toISOString(),
                  } as Prisma.InputJsonValue,
                  updated_at: new Date(),
                },
              });
            }

            // Reverse the partner commission row for the voided invoice so
            // the monthly payout batch ignores it. We use `reversed` (the
            // canonical terminal-failure state in partner_commission_state_enum).
            await tx.partner_commissions.updateMany({
              where: {
                invoice_id: existingPending.id,
                state: 'accrued',
              },
              data: { state: 'reversed' },
            });

            this.logger.warn(
              JSON.stringify({
                event: 'INVOICE_VOIDED_PLAN_CHANGE',
                subscription_id: sub.id,
                old_invoice_id: existingPending.id,
                old_invoice_number: existingPending.invoice_number,
                old_plan_id: invoicePlanId,
                new_plan_id: sub.plan_id,
              }),
            );
          }
        }

        const pricing = this.computePricing(sub);
        const cycleMs = this.billingCycleMs(sub.plan.billing_cycle);
        const previewTotal = opts.invoicePreview
          ? new Prisma.Decimal(opts.invoicePreview.total)
          : null;

        // Determine period window. On prorated upgrades we keep the current
        // period window (the upgrade applies immediately to the existing
        // cycle). On regular renewals we advance forward from current end.
        //
        // BUGFIX (Loki — re-subscribe / trial → free plan): when issueInvoice
        // runs as part of a fresh re-subscribe (changeKind ∈ initial |
        // resubscribe | trial_conversion), applyResubscribe/createFresh has
        // ALREADY reset the period to [now, now + cycle]. Advancing forward
        // from `current_period_end` here would push the new period a full
        // cycle into the future and leave the UI showing "active but starts
        // on <future date>" (Loki: state=active, current_period_start = old
        // trial_ends_at + cycle). For these change kinds we anchor to the
        // freshly-reset window starting at `current_period_start`.
        const now = new Date();
        const isFreshChange =
          opts.changeKind === 'initial' ||
          opts.changeKind === 'resubscribe' ||
          opts.changeKind === 'trial_conversion';
        const basePeriodStart = opts.invoicePreview
          ? new Date(opts.invoicePreview.period_start)
          : opts.prorated
            ? (sub.current_period_start ?? now)
            : isFreshChange
              ? (sub.current_period_start ?? now)
              : (sub.current_period_end ?? now);
        const basePeriodEnd = opts.invoicePreview
          ? new Date(opts.invoicePreview.period_end)
          : opts.prorated
            ? (sub.current_period_end ?? new Date(now.getTime() + cycleMs))
            : isFreshChange
              ? (sub.current_period_end ?? new Date(now.getTime() + cycleMs))
              : new Date((sub.current_period_end ?? now).getTime() + cycleMs);

        const quantity = 1;
        const unitPrice =
          previewTotal ??
          (opts.prorated && opts.proratedAmount
            ? opts.proratedAmount
            : pricing.effective_price);

        // Free-plan skip (non-prorated only).
        if (
          !opts.prorated &&
          unitPrice.lessThanOrEqualTo(DECIMAL_ZERO) &&
          pricing.margin_amount.lessThanOrEqualTo(DECIMAL_ZERO)
        ) {
          if (
            !isFreshChange &&
            !opts.invoicePreview &&
            shouldLapseFreePlanAtPeriodEnd({
              effectivePrice: unitPrice,
              marginAmount: pricing.margin_amount,
              isPromotional: sub.plan.is_promotional,
              autoRenew: sub.auto_renew,
            })
          ) {
            this.logger.log(
              JSON.stringify({
                event: 'FREE_PLAN_LAPSE_SKIP',
                subscription_id: sub.id,
                store_id: sub.store_id,
                plan_id: sub.plan_id,
                is_promotional: sub.plan.is_promotional,
                auto_renew: sub.auto_renew,
                current_period_end: sub.current_period_end,
              }),
            );
            return null;
          }
          await tx.store_subscriptions.update({
            where: { id: sub.id },
            data: {
              current_period_start: basePeriodStart,
              current_period_end: basePeriodEnd,
              next_billing_at: basePeriodEnd,
              updated_at: now,
            },
          });
          await tx.subscription_events.create({
            data: {
              store_subscription_id: sub.id,
              type: 'renewed',
              payload: {
                skipped_reason: 'zero_price',
                period_start: basePeriodStart.toISOString(),
                period_end: basePeriodEnd.toISOString(),
              } as Prisma.InputJsonValue,
              triggered_by_job: 'subscription-renewal-billing',
            },
          });
          this.logger.log(
            `Skipped invoice emission for free-plan sub ${sub.id}; advanced period`,
          );
          return null;
        }

        // Apply pending downgrade credit, if any (stored in metadata).
        // CRITICAL: if pending_credit > subtotal, cap applied at subtotal
        // and ROLL OVER the remainder to the next cycle (persist in metadata).
        // Previous bug: any credit excess over subtotal was silently lost.
        const pendingCredit = this.extractPendingCredit(sub.metadata);
        let subtotal = unitPrice.times(quantity);
        let creditApplied = DECIMAL_ZERO;
        let remainingCredit = DECIMAL_ZERO;
        if (
          pendingCredit.greaterThan(DECIMAL_ZERO) &&
          !opts.prorated &&
          !opts.skipPendingCredit
        ) {
          // Cap credit so subtotal_after >= 0
          creditApplied = Prisma.Decimal.min(pendingCredit, subtotal);
          remainingCredit = pendingCredit.minus(creditApplied);
          subtotal = subtotal.minus(creditApplied);
        }
        const total = this.round2(subtotal);

        if (total.lessThan(DECIMAL_ZERO)) {
          throw new VendixHttpException(
            ErrorCodes.SUBSCRIPTION_INTERNAL_ERROR,
            'Invoice total computed < 0 (credit capping bug)',
          );
        }

        const invoiceNumber = await this.allocateInvoiceNumber(tx);

        const planLabel = this.planDisplayName(sub.plan);

        const baseLineItems: InvoiceLineItem[] =
          opts.invoicePreview?.line_items ?? [
            {
              // Descripción canónica en español, con plan, ciclo y PERÍODO
              // facturado. Antes decía `Plan pro (monthly)`: ni nombraba el
              // servicio prestado ni declaraba el período, que en una factura de
              // ciclo es el dato que dice qué se prestó.
              description: buildSubscriptionLineDescription({
                planName: planLabel,
                billingCycle: sub.plan.billing_cycle,
                periodStart: basePeriodStart,
                periodEnd: basePeriodEnd,
                prorated: !!opts.prorated,
              }),
              quantity,
              unit_price: unitPrice.toFixed(2),
              total: unitPrice.times(quantity).toFixed(2),
              // Código de catálogo estable por plan (`schemeID="999"`). Sin él el
              // XML publica el NÚMERO DE LÍNEA como identificación del ítem.
              item_code: buildSubscriptionItemCode(sub.plan.code),
              // Unidad que califica la cantidad: mes `LUN` / año `ANA`. Ver la
              // nota del mapeo: NO son `MON`/`ANN`.
              unit_code: dianUnitCodeForBillingCycle(sub.plan.billing_cycle),
              // El servicio de computación en la nube está EXCLUIDO del IVA
              // (art. 476 num. 21 ET). Excluido ≠ exento: la bandera hace que la
              // línea NO emita `cac:TaxTotal` (FAX01), en vez de emitirlo en cero.
              vat_excluded: true,
              meta: {
                plan_id: sub.plan.id,
                plan_code: sub.plan.code,
                margin_pct: pricing.margin_pct.toFixed(2),
                billing_cycle: sub.plan.billing_cycle,
                prorated: !!opts.prorated,
              },
            },
          ];

        // S13 (H3, K3, K4): el impuesto sale del plan (`tax_rate_pct`). En 0 —el
        // valor de todos los planes hoy— la línea sigue EXCLUIDA del IVA y la
        // factura sale con `tax_amount` 0, exactamente como antes. Con una tarifa
        // mayor la línea pasa a gravada y el impuesto se suma al total.
        // Copia, no mutación: las líneas pueden venir del preview del llamador.
        const taxRatePct = this.planTaxRatePct(sub.plan);
        const lineItems: InvoiceLineItem[] = taxRatePct.greaterThan(DECIMAL_ZERO)
          ? baseLineItems.map((item) => ({
              ...item,
              vat_excluded: false,
              tax_rate_pct: taxRatePct.toFixed(2),
            }))
          : baseLineItems;

        // EL CRÉDITO POR CAMBIO A PLAN INFERIOR ES UN DESCUENTO DE DOCUMENTO,
        // NO UNA LÍNEA NEGATIVA.
        //
        // Antes se empujaba como `lineItems.push({ unit_price: -crédito })`. La
        // DIAN RECOMPONE el bruto, la base imponible y el total desde las líneas,
        // así que una línea negativa descuadra los tres a la vez — es la familia
        // de rechazos DAU02 / DAU04 / DAU06 que devolvió el set de pruebas.
        //
        // El importe se DERIVA del cierre aritmético (`Σ líneas − descuento =
        // total`) en lugar de copiar `creditApplied`, para que el descuento que
        // viaja al XML no pueda diferir en un centavo del que el cliente ve
        // descontado. `total` ya está redondeado a 2 decimales y las líneas se
        // serializan a 2, así que la resta es exacta por construcción.
        //
        // Se recorta en cero por defensa: un preview cuyas líneas sumen menos que
        // su propio total sería un defecto de quien lo armó, y un descuento
        // negativo es rechazo seguro (la DIAN no admite `AllowanceCharge`
        // negativo). Se registra para que el defecto no pase inadvertido.
        const lineItemsGross = lineItems.reduce((acc, item) => {
          try {
            return acc.plus(new Prisma.Decimal(item.total));
          } catch {
            return acc;
          }
        }, DECIMAL_ZERO);
        const rawDocumentDiscount = this.round2(lineItemsGross).minus(total);
        const documentDiscount = Prisma.Decimal.max(
          rawDocumentDiscount,
          DECIMAL_ZERO,
        );
        if (rawDocumentDiscount.lessThan(DECIMAL_ZERO)) {
          this.logger.warn(
            JSON.stringify({
              event: 'INVOICE_LINE_TOTALS_BELOW_DOCUMENT_TOTAL',
              subscription_id: sub.id,
              line_items_gross: this.round2(lineItemsGross).toFixed(2),
              invoice_total: total.toFixed(2),
              credit_applied: creditApplied.toFixed(2),
            }),
          );
        }

        const splitBreakdown: InvoiceSplitBreakdown =
          opts.invoicePreview?.split_breakdown ?? {
            vendix_share: this.round2(
              pricing.base_price.times(quantity),
            ).toFixed(2),
            partner_share: this.round2(
              pricing.margin_amount.times(quantity),
            ).toFixed(2),
            margin_pct_used: pricing.margin_pct.toFixed(2),
            partner_org_id: pricing.partner_org_id,
          };
        const partnerOrgId = splitBreakdown.partner_org_id;
        const partnerShare = this.round2(
          new Prisma.Decimal(splitBreakdown.partner_share),
        );

        const dueAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000); // +7d

        // Base gravable = subtotal neto del crédito. El descuento de documento se
        // calculó arriba contra `total` SIN impuesto, así que el impuesto solo se
        // suma aquí, al total que se cobra.
        const taxAmount = this.round2(
          subtotal.times(taxRatePct).dividedBy(100),
        );
        const totalWithTax = this.round2(total.plus(taxAmount));

        const invoice = await tx.subscription_invoices.create({
          data: {
            store_subscription_id: sub.id,
            store_id: sub.store_id,
            partner_organization_id: partnerOrgId,
            invoice_number: invoiceNumber,
            state: 'issued',
            issued_at: now,
            due_at: dueAt,
            period_start: basePeriodStart,
            period_end: basePeriodEnd,
            subtotal: subtotal,
            tax_amount: taxAmount,
            total: totalWithTax,
            amount_paid: DECIMAL_ZERO,
            currency: sub.currency,
            line_items: lineItems as unknown as Prisma.InputJsonValue,
            split_breakdown: splitBreakdown as unknown as Prisma.InputJsonValue,
            metadata: {
              prorated: !!opts.prorated,
              // Llave HISTÓRICA, se conserva tal cual: la leen facturas y specs
              // anteriores a este contrato.
              credit_applied: creditApplied.toFixed(2),
              // La MISMA cifra con el nombre de lo que es fiscalmente. Es la que
              // el emisor fiscal pone en `ProviderInvoiceData.discount_amount`
              // (vía `resolveSubscriptionDocumentDiscount`) para que salga como
              // `cac:AllowanceCharge` de documento.
              document_discount: documentDiscount.toFixed(2),
            } as Prisma.InputJsonValue,
            from_plan_id: opts.fromPlanId ?? null,
            to_plan_id: opts.toPlanId ?? null,
            change_kind: opts.changeKind ?? null,
          },
        });

        // Reset / rollover pending credit if used.
        // - applied >= original pending_credit: clear key entirely.
        // - applied < pending_credit (subtotal too small): persist remainder
        //   as string Decimal under metadata.pending_credit so it rolls over
        //   to the next cycle. Operates inside the SAME tx as the invoice.
        if (creditApplied.greaterThan(DECIMAL_ZERO)) {
          const nextMeta = {
            ...(sub.metadata && typeof sub.metadata === 'object'
              ? (sub.metadata as Record<string, unknown>)
              : {}),
          };
          if (remainingCredit.greaterThan(DECIMAL_ZERO)) {
            const roundedRemaining = this.round2(remainingCredit);
            nextMeta['pending_credit'] = roundedRemaining.toFixed(2);
            this.logger.log(
              JSON.stringify({
                event: 'PENDING_CREDIT_ROLLOVER',
                subscription_id: sub.id,
                applied: this.round2(creditApplied).toFixed(2),
                remaining: roundedRemaining.toFixed(2),
                invoice_id: invoice.id,
              }),
            );
          } else {
            delete nextMeta['pending_credit'];
          }
          await tx.store_subscriptions.update({
            where: { id: sub.id },
            data: { metadata: nextMeta as Prisma.InputJsonValue },
          });
        }

        // Accrue partner commission (state=accrued) when applicable.
        // RNC-41: promotional plans NEVER accrue commission.
        const isPromotionalPlan =
          sub.plan.plan_type === 'promotional' || sub.plan.is_promotional;
        if (
          partnerOrgId !== null &&
          partnerShare.greaterThan(DECIMAL_ZERO) &&
          !isPromotionalPlan
        ) {
          await tx.partner_commissions.create({
            data: {
              partner_organization_id: partnerOrgId,
              invoice_id: invoice.id,
              amount: partnerShare,
              currency: sub.currency,
              state: 'accrued',
              accrued_at: now,
            },
          });
        }

        return invoice;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  /**
   * Compute a read-only preview of the next invoice without issuing it.
   */
  async previewNextInvoice(
    storeSubscriptionId: number,
  ): Promise<InvoicePreview> {
    const sub = await this.prisma.store_subscriptions.findUnique({
      where: { id: storeSubscriptionId },
      include: {
        plan: true,
        partner_override: { include: { base_plan: true } },
      },
    });
    if (!sub) {
      throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_001);
    }

    // RNC-39: no_plan stores cannot have an invoice preview (nothing to bill).
    if (!sub.plan_id || !sub.plan) {
      throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_002);
    }

    const pricing = this.computePricing(sub);
    const cycleMs = this.billingCycleMs(sub.plan.billing_cycle);
    const now = new Date();
    const periodStart = sub.current_period_end ?? now;
    const periodEnd = new Date(periodStart.getTime() + cycleMs);

    const lineItem: InvoiceLineItem = {
      description: buildSubscriptionLineDescription({
        planName: this.planDisplayName(sub.plan),
        billingCycle: sub.plan.billing_cycle,
        periodStart,
        periodEnd,
      }),
      quantity: 1,
      unit_price: pricing.effective_price.toFixed(2),
      total: pricing.effective_price.toFixed(2),
      item_code: buildSubscriptionItemCode(sub.plan.code),
      unit_code: dianUnitCodeForBillingCycle(sub.plan.billing_cycle),
      vat_excluded: true,
      meta: {
        plan_id: sub.plan.id,
        plan_code: sub.plan.code,
        margin_pct: pricing.margin_pct.toFixed(2),
        billing_cycle: sub.plan.billing_cycle,
      },
    };
    // S13: misma regla que `issueInvoice`. El `total` del preview sigue SIN
    // impuesto porque `issueInvoice` lo usa como precio de la línea.
    const previewTaxRate = this.planTaxRatePct(sub.plan);
    if (previewTaxRate.greaterThan(DECIMAL_ZERO)) {
      lineItem.vat_excluded = false;
      lineItem.tax_rate_pct = previewTaxRate.toFixed(2);
    }

    const split: InvoiceSplitBreakdown = {
      vendix_share: this.round2(pricing.base_price).toFixed(2),
      partner_share: this.round2(pricing.margin_amount).toFixed(2),
      margin_pct_used: pricing.margin_pct.toFixed(2),
      partner_org_id: pricing.partner_org_id,
    };

    return {
      total: this.round2(pricing.effective_price).toFixed(2),
      period_start: periodStart.toISOString(),
      period_end: periodEnd.toISOString(),
      line_items: [lineItem],
      split_breakdown: split,
      // El crédito pendiente se resuelve al EMITIR, con la fila bloqueada; un
      // preview nunca lo conoce. Declararlo en cero es lo honesto.
      document_discount: '0.00',
    };
  }

  /**
   * Tarifa de impuesto del plan en porcentaje (`subscription_plans.tax_rate_pct`,
   * #1515). Ausente, ilegible o negativa ⇒ 0: la línea queda excluida del IVA,
   * que es como se facturaba antes de que el campo existiera.
   */
  private planTaxRatePct(plan: { tax_rate_pct?: unknown } | null): Prisma.Decimal {
    const raw = plan?.tax_rate_pct;
    if (raw === null || raw === undefined) return DECIMAL_ZERO;
    try {
      const rate = new Prisma.Decimal(raw as Prisma.Decimal.Value);
      return rate.isFinite() && rate.greaterThan(DECIMAL_ZERO)
        ? rate
        : DECIMAL_ZERO;
    } catch {
      return DECIMAL_ZERO;
    }
  }

  async markInvoiceIssued(invoiceId: number): Promise<void> {
    await this.prisma.subscription_invoices.update({
      where: { id: invoiceId },
      data: { state: 'issued', issued_at: new Date(), updated_at: new Date() },
    });
  }

  /**
   * Lista paginada de solo lectura de las facturas SaaS de la tienda — la
   * misma consulta que `GET /store/subscriptions/current/invoices`. Backing de
   * la tool F-73 `list_subscription_invoices` (las tools son wrappers finos y
   * nunca consultan Prisma directo).
   *
   * Sin suscripción lanza `SUBSCRIPTION_001`, igual que el endpoint. La salida
   * viaja sanitizada a JSON plano (Date→ISO, Decimal→string).
   */
  async listStoreInvoices(
    storeId: number,
    query: {
      page?: number;
      limit?: number;
      sort_by?: string;
      sort_order?: 'asc' | 'desc';
    },
  ): Promise<{
    data: unknown[];
    meta: { total: number; page: number; limit: number; total_pages: number };
  }> {
    const sub = await this.prisma.store_subscriptions.findUnique({
      where: { store_id: storeId },
      select: { id: true },
    });
    if (!sub) {
      throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_001);
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = (page - 1) * limit;
    const orderBy = {
      [query.sort_by ?? 'created_at']: query.sort_order ?? 'desc',
    };

    const [data, total] = await Promise.all([
      this.prisma.subscription_invoices.findMany({
        where: { store_subscription_id: sub.id },
        skip,
        take: limit,
        orderBy,
      }),
      this.prisma.subscription_invoices.count({
        where: { store_subscription_id: sub.id },
      }),
    ]);

    return {
      data: JSON.parse(JSON.stringify(data)),
      meta: { total, page, limit, total_pages: Math.ceil(total / limit) },
    };
  }

  /**
   * Detalle de una factura SaaS scoped a la tienda. Espejo de servicio de
   * `GET current/invoices/:invoiceId` (`store-subscriptions.controller.ts`):
   * la misma lectura existe hoy solo en el controller con Prisma directo, y
   * la tool F-74 `get_subscription_invoice` la necesita sin tocar Prisma.
   */
  async getStoreInvoice(
    storeId: number,
    invoiceId: number,
  ): Promise<Record<string, any>> {
    const invoice = await this.prisma.subscription_invoices.findFirst({
      where: {
        id: invoiceId,
        store_subscription: { store_id: storeId },
      },
      include: {
        store_subscription: {
          include: {
            plan: true,
            store: { include: { organizations: true } },
          },
        },
        commission: true,
      },
    });

    if (!invoice) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_001,
        'Invoice not found',
      );
    }

    return JSON.parse(JSON.stringify(invoice));
  }

  /**
   * Precio efectivo de una suscripción nueva SIN persistir nada: valida que
   * el plan exista, no esté archivado y esté activo, y resuelve el margen
   * del partner (si hay override) con el mismo `computePricing` del commit.
   * La tool F-78 `subscribe_plan` lo usa en `preview`; el `handler` vuelve
   * a resolver vía `createStoreSubscription`, nunca confía en este payload.
   */
  async previewNewSubscription(
    planId: number,
    partnerOverrideId?: number,
  ): Promise<{
    plan: {
      id: number;
      code: string;
      name: string;
      billing_cycle: string;
      currency: string;
      is_free: boolean;
    };
    base_price: string;
    margin_pct: string;
    margin_amount: string;
    fixed_surcharge: string;
    effective_price: string;
    partner_org_id: number | null;
  }> {
    const { plan, pricing } = await this.resolveNewSubscriptionPricing(
      planId,
      partnerOverrideId,
    );
    return {
      plan: {
        id: plan.id,
        code: plan.code,
        name: plan.name,
        billing_cycle: plan.billing_cycle,
        currency: plan.currency,
        is_free: plan.is_free,
      },
      base_price: this.round2(pricing.base_price).toFixed(2),
      margin_pct: pricing.margin_pct.toFixed(2),
      margin_amount: this.round2(pricing.margin_amount).toFixed(2),
      fixed_surcharge: this.round2(pricing.fixed_surcharge).toFixed(2),
      effective_price: this.round2(pricing.effective_price).toFixed(2),
      partner_org_id: pricing.partner_org_id,
    };
  }

  /**
   * Crea la suscripción de una tienda sin suscripción previa. Espejo de
   * servicio de `POST subscribe` (`store-subscriptions.controller.ts`): las
   * mismas guardas (ya existe → SUBSCRIPTION_010, plan ausente/archivado/
   * inactivo → SUBSCRIPTION_001/PLAN_001), el mismo precio efectivo y la
   * misma transacción (suscripción + evento `state_transition`).
   *
   * NO invalida el caché `sub:features:{storeId}`: el llamador (controller
   * vía resolver o tool vía `SubscriptionAccessService.invalidateCache`)
   * lo hace post-commit, igual que el HTTP.
   */
  async createStoreSubscription(
    storeId: number,
    input: { planId: number; partnerOverrideId?: number },
    triggeredByUserId?: number,
  ): Promise<Record<string, any>> {
    const existing = await this.prisma.store_subscriptions.findUnique({
      where: { store_id: storeId },
    });
    if (existing) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_010,
        'Store already has a subscription',
      );
    }

    const { plan, pricing, partnerOverrideId } =
      await this.resolveNewSubscriptionPricing(
        input.planId,
        input.partnerOverrideId,
      );

    const now = new Date();
    const cycleMs = this.billingCycleMs(plan.billing_cycle);
    const periodEnd = new Date(now.getTime() + cycleMs);
    const initialState = 'active' as const;

    const subscription = await this.prisma.$transaction(async (tx: any) => {
      const created = await tx.store_subscriptions.create({
        data: {
          store_id: storeId,
          plan_id: plan.id,
          paid_plan_id: plan.id,
          partner_override_id: partnerOverrideId,
          state: initialState,
          effective_price: pricing.effective_price,
          vendix_base_price: pricing.base_price,
          partner_margin_amount: pricing.margin_amount,
          currency: 'COP',
          resolved_features:
            (plan.ai_feature_flags as Prisma.InputJsonValue) ??
            Prisma.JsonNull,
          trial_ends_at: null,
          current_period_start: now,
          current_period_end: periodEnd,
          next_billing_at: periodEnd,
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
            reason: 'subscription_created',
            plan_id: plan.id,
            plan_code: plan.code,
            ...(input.partnerOverrideId
              ? { partner_override_id: input.partnerOverrideId }
              : {}),
          } as Prisma.InputJsonValue,
          triggered_by_user_id: triggeredByUserId ?? null,
        },
      });

      return created;
    });

    return JSON.parse(JSON.stringify(subscription));
  }

  /**
   * Guarda compartida de `previewNewSubscription` y `createStoreSubscription`:
   * plan vendible + precio efectivo con margen del partner clampado al cap
   * vigente. Dinero siempre en `Prisma.Decimal`; el redondeo a 2dp vive en
   * el borde (preview) o en la columna (create, Decimal(12,2)).
   */
  private async resolveNewSubscriptionPricing(
    planId: number,
    partnerOverrideId?: number,
  ): Promise<{
    plan: {
      id: number;
      code: string;
      name: string;
      billing_cycle: subscription_billing_cycle_enum;
      currency: string;
      is_free: boolean;
      base_price: Prisma.Decimal;
      max_partner_margin_pct: Prisma.Decimal | null;
      ai_feature_flags: unknown;
    };
    pricing: ComputedPricing;
    partnerOverrideId: number | null;
  }> {
    const plan = await this.prisma.subscription_plans.findUnique({
      where: { id: planId },
    });
    if (!plan) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_001,
        'Plan not found',
      );
    }
    if (plan.archived_at) {
      throw new VendixHttpException(ErrorCodes.PLAN_001);
    }
    if (plan.state !== 'active') {
      throw new VendixHttpException(
        ErrorCodes.PLAN_001,
        'Plan is not active for subscriptions',
      );
    }

    let overrideId: number | null = null;
    let overrideInput: {
      organization_id: number;
      margin_pct: Prisma.Decimal;
      fixed_surcharge: Prisma.Decimal | null;
      is_active: boolean;
      base_plan: { max_partner_margin_pct: Prisma.Decimal | null };
    } | null = null;

    if (partnerOverrideId) {
      const override =
        await this.prisma.partner_plan_overrides.findUnique({
          where: { id: partnerOverrideId },
          include: { base_plan: true },
        });
      if (!override || !override.is_active) {
        throw new VendixHttpException(
          ErrorCodes.PARTNER_001,
          'Partner override not found or inactive',
        );
      }
      overrideId = override.id;
      overrideInput = {
        organization_id: override.organization_id,
        margin_pct: override.margin_pct,
        fixed_surcharge: override.fixed_surcharge,
        is_active: override.is_active,
        base_plan: {
          max_partner_margin_pct: override.base_plan.max_partner_margin_pct,
        },
      };
    }

    const pricing = this.computePricing({
      plan: {
        id: plan.id,
        base_price: plan.base_price,
        max_partner_margin_pct: plan.max_partner_margin_pct,
      },
      partner_override: overrideInput,
    });

    return { plan, pricing, partnerOverrideId: overrideId };
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  /**
   * Compute live pricing from base plan + (optional) partner override,
   * clamping the override margin at emission time vs. the current plan cap.
   * Never trust `store_subscriptions.partner_margin_amount` alone.
   */
  /**
   * Check whether a plan would result in a zero-charge invoice (free plan).
   * Used by checkout to decide if we can short-circuit the
   * pending_payment → widget flow and activate the subscription synchronously.
   */
  isFreePlan(plan: {
    id?: number;
    base_price: Prisma.Decimal;
    max_partner_margin_pct: Prisma.Decimal | null;
    is_free?: boolean;
  }): boolean {
    const pricing = this.computePricing({
      plan: { id: plan.id ?? 0, ...plan },
    });
    // Authoritative signal is the explicit `is_free` flag on the plan row
    // (added by 20260429235000_add_is_free_to_subscription_plans). The legacy
    // heuristic `effective_price <= 0` failed silently when sub.plan was null
    // and routed paid checkouts through free-plan branches without charging.
    // Margin must also be zero — when a partner override produces a non-zero
    // margin amount on a base-free plan there IS still a charge to collect.
    return (
      plan.is_free === true &&
      pricing.margin_amount.lessThanOrEqualTo(DECIMAL_ZERO)
    );
  }

  computePricing(sub: {
    plan: {
      id: number;
      base_price: Prisma.Decimal;
      max_partner_margin_pct: Prisma.Decimal | null;
    } | null;
    partner_override?: {
      organization_id: number;
      margin_pct: Prisma.Decimal;
      fixed_surcharge: Prisma.Decimal | null;
      is_active: boolean;
      base_plan: { max_partner_margin_pct: Prisma.Decimal | null };
    } | null;
  }): ComputedPricing {
    // RNC-39: no plan -> zero pricing across the board. Caller is expected to
    // short-circuit (e.g. skip invoice emission) before reaching this method;
    // we fail safe to avoid crashes on the no_plan path.
    if (!sub.plan) {
      return {
        base_price: DECIMAL_ZERO,
        margin_pct: DECIMAL_ZERO,
        margin_amount: DECIMAL_ZERO,
        fixed_surcharge: DECIMAL_ZERO,
        effective_price: DECIMAL_ZERO,
        partner_org_id: null,
      };
    }
    const basePrice = new Prisma.Decimal(sub.plan.base_price);

    if (!sub.partner_override || !sub.partner_override.is_active) {
      return {
        base_price: basePrice,
        margin_pct: DECIMAL_ZERO,
        margin_amount: DECIMAL_ZERO,
        fixed_surcharge: DECIMAL_ZERO,
        effective_price: basePrice,
        partner_org_id: null,
      };
    }

    const requestedMargin = new Prisma.Decimal(sub.partner_override.margin_pct);
    const capRaw =
      sub.plan.max_partner_margin_pct ??
      sub.partner_override.base_plan.max_partner_margin_pct;
    const cap = capRaw ? new Prisma.Decimal(capRaw) : null;
    const clampedMargin =
      cap && requestedMargin.greaterThan(cap) ? cap : requestedMargin;

    if (cap && requestedMargin.greaterThan(cap)) {
      this.logger.warn(
        `Partner margin ${requestedMargin.toString()} > cap ${cap.toString()}; clamped at emission for org ${sub.partner_override.organization_id}`,
      );
    }

    // margin_amount = base_price * clamped_margin_pct / 100
    const marginAmount = basePrice.times(clampedMargin).dividedBy(DECIMAL_100);
    const fixedSurcharge = sub.partner_override.fixed_surcharge
      ? new Prisma.Decimal(sub.partner_override.fixed_surcharge)
      : DECIMAL_ZERO;

    const effective = basePrice.plus(marginAmount).plus(fixedSurcharge);

    return {
      base_price: basePrice,
      margin_pct: clampedMargin,
      margin_amount: marginAmount,
      fixed_surcharge: fixedSurcharge,
      effective_price: effective,
      partner_org_id: sub.partner_override.organization_id,
    };
  }

  private billingCycleMs(cycle: subscription_billing_cycle_enum): number {
    const DAY = 24 * 60 * 60 * 1000;
    switch (cycle) {
      case 'monthly':
        return 30 * DAY;
      case 'quarterly':
        return 90 * DAY;
      case 'semiannual':
        return 180 * DAY;
      case 'annual':
        return 365 * DAY;
      case 'lifetime':
        // Treat lifetime as effectively infinite by advancing 100 years.
        return 100 * 365 * DAY;
      default:
        return 30 * DAY;
    }
  }

  private async allocateInvoiceNumber(tx: any): Promise<string> {
    // Advisory xact lock — auto-released at commit.
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_KEY_INVOICE_NUMBER}::int)`,
    );
    const today = new Date();
    const y = today.getUTCFullYear();
    const m = String(today.getUTCMonth() + 1).padStart(2, '0');
    const d = String(today.getUTCDate()).padStart(2, '0');
    const prefix = `SAAS-${y}${m}${d}`;

    const last = (await tx.$queryRaw(
      Prisma.sql`SELECT invoice_number FROM subscription_invoices WHERE invoice_number LIKE ${prefix + '-%'} ORDER BY invoice_number DESC LIMIT 1`,
    )) as Array<{ invoice_number: string }>;

    let seq = 1;
    if (last.length) {
      const tail = last[0].invoice_number.split('-').pop();
      const parsed = parseInt(tail ?? '0', 10);
      if (Number.isFinite(parsed)) seq = parsed + 1;
    }
    return `${prefix}-${String(seq).padStart(5, '0')}`;
  }

  private extractPendingCredit(metadata: unknown): Prisma.Decimal {
    if (!metadata || typeof metadata !== 'object') return DECIMAL_ZERO;
    const raw = (metadata as Record<string, unknown>)['pending_credit'];
    if (typeof raw === 'string' || typeof raw === 'number') {
      try {
        const d = new Prisma.Decimal(raw);
        return d.greaterThan(DECIMAL_ZERO) ? d : DECIMAL_ZERO;
      } catch {
        return DECIMAL_ZERO;
      }
    }
    return DECIMAL_ZERO;
  }

  private round2(d: Prisma.Decimal): Prisma.Decimal {
    // Prisma.Decimal (decimal.js) — ROUND_HALF_EVEN = 6 (banker's rounding).
    return d.toDecimalPlaces(2, 6 /* ROUND_HALF_EVEN */);
  }

  /**
   * Nombre LEGIBLE del plan para el texto que ve el cliente en la factura.
   *
   * `subscription_plans.name` es NOT NULL en el esquema, pero acá llega por
   * `findUniqueOrThrow` sobre un cliente sin tipar (`tx: any`) y también desde
   * fixtures de prueba que sólo pueblan `code`. La comprobación de tipo evita que
   * una emisión real muera con `.trim() of undefined`, que costaría el
   * consecutivo. El `code` (`pro_annual`) es la llave de negocio, no texto de
   * factura: sólo se usa como último recurso.
   */
  private planDisplayName(plan: { name?: unknown; code: string }): string {
    const name = typeof plan.name === 'string' ? plan.name.trim() : '';
    return name || plan.code;
  }
}
