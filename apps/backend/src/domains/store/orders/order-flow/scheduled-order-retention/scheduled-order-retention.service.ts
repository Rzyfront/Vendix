import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { SettingsService } from '../../../settings/settings.service';
import type {
  ScheduledOrderCancellationPolicy,
  ScheduledOrderRefundDestination,
} from '../../../settings/interfaces/store-settings.interface';
import { WalletService } from '../../../wallet/wallet.service';
import { ShippingTaxService } from '../../../shipping/services/shipping-tax.service';
import { SessionsService } from '../../../cash-registers/sessions/sessions.service';
import { MovementsService } from '../../../cash-registers/movements/movements.service';
import { shouldRecordCashMovement } from '../../../cash-registers/movements/cash-movement-policy.util';
import { OrderHistoryService } from '../../order-history/order-history.service';
import {
  buildSessionTaxedLine,
  writeSessionOrderTotals,
} from '../../../service-sessions/utils/session-order-lines.util';
import { resolvePaymentReceivedSaleFields } from '../../../payments/utils/payment-sale-share.util';
import { buildOrderSaleTaxPayload } from '../../../payments/utils/order-sale-tax-payload.util';
import {
  buildPaymentReceivedEvents,
  type PaymentReceivedEventPaymentInput,
} from '../../../payments/utils/payment-received-event.util';
import { OrderFlowService } from '../order-flow.service';
import { CancelOrderDto } from '../dto/cancel-order.dto';
import { CANCELABLE_ORDER_STATES } from '../order-cancellation-policy.util';
import { API_REVERSIBLE_REFUND_PROCESSORS, resolveEffectiveRefundChannel } from '../services/refund-channel.util';
import {
  allocateRetentionToLegs,
  computeSuggestedRetentionCents,
  isWithinRetentionWindow,
  policyIsActive,
  readCancellationPolicy,
  toCents,
  type RetentionLeg,
} from './retention.util';

export const OVERRIDE_RETENTION_PERMISSION = 'store:scheduled_orders:override_retention';
const RECEIVED_STATES = ['succeeded', 'captured', 'partially_refunded'] as const;
/** Only fully received payments can be retained; a partially refunded one is returned as today. */
const RETAINABLE_STATES: readonly string[] = ['succeeded', 'captured'];

/** Authenticated user as the JWT strategy puts it on the request. */
export interface RetentionUser {
  id?: number;
  roles?: string[];
  permissions?: Array<{ name?: string; status?: string }>;
}

/** Same rule as the POS (`PaymentsService.hasActivePermission`). */
function hasActivePermission(user: RetentionUser | undefined, name: string): boolean {
  const roles = user?.roles ?? [];
  if (roles.includes('super_admin') || roles.includes('SUPER_ADMIN')) return true;
  return (user?.permissions ?? []).some((p) => p?.name === name && p?.status === 'active');
}

interface ReceivedLeg {
  payment_id: number;
  cents: number;
  store_payment_method_id: number | null;
  /** Bank account of the advance: the retained portion is debited to the same one. */
  bank_account_id: number | null;
  method_type: string | null;
  accounting_method: string | null;
  /**
   * Never retained, the cancellation returns it as today: the customer's credit
   * (same rule as Estaciones), a gateway leg the cancellation reverses by API, a
   * payment collected on delivery, or a partially refunded payment.
   */
  not_retainable: boolean;
  /** The original payment entered the drawer: a retained portion re-enters it. */
  entered_drawer: boolean;
}

interface RetentionContext {
  applies: boolean;
  order: { id: number; order_number: string; store_id: number; customer_id: number | null; currency: string | null } | null;
  policy: ScheduledOrderCancellationPolicy;
  paid_cents: number;
  retainable_cents: number;
  suggested_cents: number;
  legs: ReceivedLeg[];
  /** S2 — the cancellation happens inside the policy's time window (or no show). */
  within_window: boolean;
  scheduled_start: Date | null;
  /** S1 — store credit needs a customer; without one it falls back to the original payment. */
  store_credit_available: boolean;
  /** Policy destination, after the customer fallback. */
  destination: ScheduledOrderRefundDestination;
}

export interface CancellationPreview {
  applies: boolean;
  paid_amount: number;
  retainable_amount: number;
  mode: ScheduledOrderCancellationPolicy['mode'];
  percent: number | null;
  fixed_amount: number | null;
  suggested_retention: number;
  refund_amount: number;
  can_override: boolean;
  /** S1 — where the part that is not retained goes by default. */
  refund_destination: ScheduledOrderRefundDestination;
  store_credit_available: boolean;
  /** S1 — of `refund_amount`, what would go to the customer's wallet by default. */
  store_credit_amount: number;
  /** S2 — time rule of the policy and whether this cancellation falls inside it. */
  retain_within_hours: number | null;
  within_window: boolean;
  scheduled_start: string | null;
}

interface FeePaymentRecord {
  id: number;
  amount: number;
  accounting_method: string | null;
  sale_share: PaymentReceivedEventPaymentInput['sale_share'];
}

/**
 * Fee line identity, single-sourced from Estaciones. Resolved lazily: a static
 * import would drag the whole reservations graph (notifications, SES...) into
 * every consumer of the order-flow controller, specs included.
 */
const feeLine = () =>
  (require('../../../reservations/reservation-deposits.service') as typeof import('../../../reservations/reservation-deposits.service'));

const amount = (cents: number): number => Math.round(cents) / 100;

/** S1 — what is left of each retainable leg after its retained portion. */
function creditPerLeg(legs: RetentionLeg[], portions: RetentionLeg[]): RetentionLeg[] {
  const retained = new Map(portions.map((p) => [p.payment_id, p.cents]));
  return legs
    .map((leg) => ({ payment_id: leg.payment_id, cents: leg.cents - (retained.get(leg.payment_id) ?? 0) }))
    .filter((leg) => leg.cents > 0);
}

interface WalletCredit {
  wallet_id: number;
  /** El movimiento de la billetera: identifica su asiento (QUI-1499). */
  wallet_transaction_id: number;
  amount: number;
  /** Lo que venía de cada medio: vuelve a la cuenta de la que salió al cancelar. */
  payment_parts: Array<{ payment_method?: string; amount: number }>;
}

/**
 * QUI-1015 — what happens with the advance of a scheduled order when it is
 * cancelled. A store policy suggests how much of the received money is
 * retained; the retained part is billed as the same "Gastos de reserva" line
 * Estaciones uses, in a paid `GR-<orderId>` order born inside the cancellation
 * transaction. Everything that is not applicable falls through to the plain
 * `OrderFlowService.cancelOrder`, untouched.
 */
@Injectable()
export class ScheduledOrderRetentionService {
  private readonly logger = new Logger(ScheduledOrderRetentionService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly orderFlowService: OrderFlowService,
    private readonly settingsService: SettingsService,
    private readonly shippingTax: ShippingTaxService,
    private readonly sessionsService: SessionsService,
    private readonly movementsService: MovementsService,
    private readonly orderHistory: OrderHistoryService,
    private readonly eventEmitter: EventEmitter2,
    private readonly walletService: WalletService,
  ) {}

  // ---------------------------------------------------------------- preview

  async preview(orderId: number, user?: RetentionUser): Promise<CancellationPreview> {
    const ctx = await this.evaluate(orderId);
    const suggested = ctx.applies ? ctx.suggested_cents : 0;
    return {
      applies: ctx.applies,
      paid_amount: amount(ctx.paid_cents),
      retainable_amount: amount(ctx.retainable_cents),
      mode: ctx.policy.mode,
      percent: ctx.policy.percent,
      fixed_amount: ctx.policy.fixed_amount,
      suggested_retention: amount(suggested),
      refund_amount: amount(ctx.paid_cents - suggested),
      can_override: hasActivePermission(user, OVERRIDE_RETENTION_PERMISSION),
      refund_destination: ctx.destination,
      store_credit_available: ctx.store_credit_available,
      store_credit_amount: amount(
        ctx.applies && ctx.destination === 'store_credit' ? ctx.retainable_cents - suggested : 0,
      ),
      retain_within_hours: ctx.policy.retain_within_hours ?? null,
      within_window: ctx.within_window,
      scheduled_start: ctx.scheduled_start ? ctx.scheduled_start.toISOString() : null,
    };
  }

  // ----------------------------------------------------------------- cancel

  async cancel(orderId: number, dto: CancelOrderDto, user?: RetentionUser): Promise<any> {
    const { retention_amount, retention_reason, refund_destination, ...cancelDto } = dto;
    const ctx = await this.evaluate(orderId);

    if (!ctx.applies || !ctx.order) {
      if ((retention_amount ?? 0) > 0 || refund_destination === 'store_credit') {
        throw new VendixHttpException(ErrorCodes.SCHED_RETENTION_NOT_APPLICABLE);
      }
      // Exactly today's call and payload.
      return this.orderFlowService.cancelOrder(orderId, cancelDto as CancelOrderDto);
    }

    // P1-2 — retention needs the client's explicit confirmation: only the order
    // detail shows the preview and sends `retention_amount`. Every other caller
    // (POS, mobile app, list with credit note) sends `{ reason }` and its
    // operator hands back the whole advance, so it stays today's cancellation.
    if (retention_amount === undefined) {
      this.logger.log(
        `Order ${orderId}: retention policy "${ctx.policy.mode}" applies but no retention_amount was sent; refunding everything.`,
      );
      return this.orderFlowService.cancelOrder(orderId, cancelDto as CancelOrderDto);
    }

    const retained = toCents(retention_amount);
    if (retained > ctx.retainable_cents) {
      throw new VendixHttpException(ErrorCodes.SCHED_RETENTION_EXCEEDS);
    }
    // S1 — omitted destination = the policy's (after the no-customer fallback).
    const destination: ScheduledOrderRefundDestination = refund_destination ?? ctx.destination;
    if (destination === 'store_credit' && !ctx.store_credit_available) {
      throw new VendixHttpException(ErrorCodes.SCHED_RETENTION_STORE_CREDIT_NO_CUSTOMER);
    }
    const overridden = retained !== ctx.suggested_cents || destination !== ctx.destination;
    const reason = (retention_reason ?? '').trim();
    if (overridden) {
      if (!hasActivePermission(user, OVERRIDE_RETENTION_PERMISSION)) {
        throw new VendixHttpException(ErrorCodes.SCHED_RETENTION_OVERRIDE_FORBIDDEN);
      }
      if (!reason) throw new VendixHttpException(ErrorCodes.SCHED_RETENTION_REASON_REQUIRED);
    }

    const userId = user?.id ?? RequestContextService.getUserId() ?? null;
    const refundCents = ctx.paid_cents - retained;
    const retainableLegs = ctx.legs
      .filter((leg) => !leg.not_retainable)
      .map((leg): RetentionLeg => ({ payment_id: leg.payment_id, cents: leg.cents }));
    // Portions are fixed BEFORE cancelling: the cancellation flips these payments to `cancelled`.
    const portions = allocateRetentionToLegs(retained, retainableLegs);
    // S1 — what is left of each retainable leg goes to the wallet; the rest of the
    // legs (wallet, gateway, cash on delivery...) are returned exactly as today.
    const credits = destination === 'store_credit' ? creditPerLeg(retainableLegs, portions) : [];
    const creditCents = credits.reduce((sum, leg) => sum + leg.cents, 0);
    const base = {
      amount: amount(retained),
      suggested: amount(ctx.suggested_cents),
      refund_amount: amount(refundCents),
      refund_destination: destination,
      store_credit_amount: amount(creditCents),
      within_window: ctx.within_window,
      mode: ctx.policy.mode,
      overridden,
      reason: overridden ? reason : null,
      user_id: userId,
    };

    const legById = new Map(ctx.legs.map((leg) => [leg.payment_id, leg]));

    // Cash gate: a portion that re-enters the drawer needs the acting user's open session.
    let session: { id: number } | null = null;
    if ([...portions, ...credits].some((p) => legById.get(p.payment_id)?.entered_drawer)) {
      // Without an acting user `getActiveSession` would pick any open session of the store.
      session = userId
        ? ((await this.sessionsService.getActiveSession(userId)) as { id: number } | null)
        : null;
      if (!session) throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
    }

    let fee: { order_id: number; order_number: string; payments: FeePaymentRecord[]; currency: string } | null = null;
    let walletCredit: WalletCredit | null = null;
    const afterStateWrite = async (tx: Prisma.TransactionClient): Promise<void> => {
      fee = null;
      walletCredit = null;
      const now = new Date();
      if (retained > 0) {
        fee = await this.createFeeOrder(tx, {
          source: ctx.order!,
          policy: ctx.policy,
          retained_cents: retained,
          portions,
          legById,
          session,
          user_id: userId,
          now,
        });
      }
      if (creditCents > 0) {
        walletCredit = await this.creditStoreCredit(tx, {
          source: ctx.order!,
          credits,
          legById,
          user_id: userId,
        });
      }
      if (fee || walletCredit) {
        await this.annotatePendingRefunds(tx, orderId, portions, credits, legById, fee?.order_number ?? null);
      }
      await this.writeRetentionMetadata(tx, orderId, {
        ...base,
        fee_order_id: fee?.order_id ?? null,
        fee_order_number: fee?.order_number ?? null,
        wallet_id: (walletCredit as { wallet_id: number } | null)?.wallet_id ?? null,
        at: now.toISOString(),
      });
    };

    const cancelled = await this.orderFlowService.cancelOrder(orderId, cancelDto as CancelOrderDto, false, {
      afterStateWrite,
    });

    const created = fee as { order_id: number; order_number: string; payments: FeePaymentRecord[]; currency: string } | null;
    if (created) {
      await this.emitPaymentReceived(created, userId);
      await this.invoiceFeeOrder(created.order_id);
    }
    const credited = walletCredit as WalletCredit | null;
    if (credited) this.emitWalletCredited(ctx.order, credited, userId);

    return {
      ...(cancelled as object),
      retention: {
        amount: base.amount,
        refund_amount: base.refund_amount,
        fee_order_id: created?.order_id ?? null,
        fee_order_number: created?.order_number ?? null,
        refund_destination: destination,
        store_credit_amount: base.store_credit_amount,
        overridden,
      },
    };
  }

  // ---------------------------------------------------------------- context

  private async evaluate(orderId: number): Promise<RetentionContext> {
    const none = (policy: ScheduledOrderCancellationPolicy): RetentionContext => ({
      applies: false,
      order: null,
      policy,
      paid_cents: 0,
      retainable_cents: 0,
      suggested_cents: 0,
      legs: [],
      within_window: true,
      scheduled_start: null,
      store_credit_available: false,
      destination: 'original_payment',
    });
    const settings = (await this.settingsService.getSettings()) as { scheduled_orders?: Parameters<typeof readCancellationPolicy>[0] };
    const policy = readCancellationPolicy(settings?.scheduled_orders);
    // P3-1 — a policy that changes nothing (the default) costs no extra reads.
    if (!policyIsActive(policy)) return none(policy);

    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: { id: true, order_number: true, store_id: true, customer_id: true, currency: true, state: true },
    });
    if (!order) return none(policy);

    const payments = await this.prisma.payments.findMany({
      where: { order_id: orderId, state: { in: [...RECEIVED_STATES] as any } },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        amount: true,
        state: true,
        bank_account_id: true,
        store_payment_method_id: true,
        store_payment_method: {
          select: { system_payment_method: { select: { type: true, display_name: true, processing_mode: true } } },
        },
      },
    });
    const received = payments.filter((p) => toCents(p.amount) > 0);
    const movementRows = received.length
      ? await this.prisma.cash_register_movements.findMany({
          where: { payment_id: { in: received.map((p) => p.id) }, type: 'sale' },
          select: { payment_id: true },
        })
      : [];
    const inDrawer = new Set(movementRows.map((row) => row.payment_id));

    const legs: ReceivedLeg[] = received.map((p) => {
      const system = p.store_payment_method?.system_payment_method;
      const type = system?.type ?? null;
      return {
        payment_id: p.id,
        cents: toCents(p.amount),
        store_payment_method_id: p.store_payment_method_id ?? null,
        bank_account_id: p.bank_account_id ?? null,
        method_type: type,
        accounting_method: system?.display_name ?? null,
        not_retainable: this.isExcludedFromRetention(p.state, type, system?.processing_mode),
        entered_drawer: this.enteredDrawer(type, system?.processing_mode, inDrawer.has(p.id)),
      };
    });
    const paid_cents = legs.reduce((sum, leg) => sum + leg.cents, 0);
    const retainable_cents = legs.filter((leg) => !leg.not_retainable).reduce((sum, leg) => sum + leg.cents, 0);

    let applies = false;
    let schedule: { scheduled_start: Date; status: string } | null = null;
    if (policyIsActive(policy) && retainable_cents > 0 && (CANCELABLE_ORDER_STATES as readonly string[]).includes(order.state)) {
      schedule = await this.prisma.order_fulfillment_schedules.findFirst({
        where: { order_id: orderId },
        select: { scheduled_start: true, status: true },
      });
      applies = !!schedule;
    }
    const store_credit_available = order.customer_id != null;
    const destination: ScheduledOrderRefundDestination =
      policy.refund_destination === 'store_credit' && store_credit_available ? 'store_credit' : 'original_payment';
    // S2 — outside the time window the suggestion is to retain nothing.
    const within_window = isWithinRetentionWindow(policy, schedule);
    // A store-credit-only policy (refund_all + store_credit) without a customer changes nothing.
    if (applies && policy.mode === 'refund_all' && destination === 'original_payment') applies = false;
    return {
      applies,
      order,
      policy,
      paid_cents,
      retainable_cents,
      suggested_cents: within_window ? computeSuggestedRetentionCents(policy, retainable_cents) : 0,
      legs,
      within_window,
      scheduled_start: schedule?.scheduled_start ?? null,
      store_credit_available,
      destination,
    };
  }

  private isExcludedFromRetention(state: string, type: string | null, mode: string | null | undefined): boolean {
    if (!RETAINABLE_STATES.includes(state)) return true;
    if (mode === 'ON_DELIVERY' || type === 'cash_on_delivery') return true;
    if (type && (API_REVERSIBLE_REFUND_PROCESSORS as readonly string[]).includes(type)) return true;
    return resolveEffectiveRefundChannel('original_payment', type) === 'store_credit';
  }

  private enteredDrawer(type: string | null, mode: string | null | undefined, hasMovement: boolean): boolean {
    if (!hasMovement || !type) return false;
    try {
      return shouldRecordCashMovement(type, mode);
    } catch {
      return false;
    }
  }

  /**
   * P2-1 — the cancellation documents a pending refund for each non-cash leg by
   * its gross amount (the GR order nets it). The operator who processes it from
   * the refunds list must know how much actually goes back: say it in the notes.
   * Amounts are untouched, so the accounting stays as the cancellation wrote it.
   */
  private async annotatePendingRefunds(
    tx: Prisma.TransactionClient,
    orderId: number,
    portions: RetentionLeg[],
    credits: RetentionLeg[],
    legById: Map<number, ReceivedLeg>,
    feeOrderNumber: string | null,
  ): Promise<void> {
    const retainedBy = new Map(portions.map((p) => [p.payment_id, p.cents]));
    const creditBy = new Map(credits.map((c) => [c.payment_id, c.cents]));
    for (const paymentId of new Set([...retainedBy.keys(), ...creditBy.keys()])) {
      const leg = legById.get(paymentId);
      const retainedCents = retainedBy.get(paymentId) ?? 0;
      const creditCents = creditBy.get(paymentId) ?? 0;
      if (!leg || leg.entered_drawer || retainedCents + creditCents <= 0) continue;
      const refunds = await tx.refunds.findMany({
        where: { order_id: orderId, payment_id: paymentId, state: { in: ['requested', 'processing'] } },
        select: { id: true, amount: true, notes: true },
      });
      for (const refund of refunds) {
        const net = Math.max(0, toCents(refund.amount) - retainedCents - creditCents);
        const parts: string[] = [];
        if (retainedCents > 0) {
          parts.push(`${amount(retainedCents)} de este pago se cobró como gastos de reserva (orden ${feeOrderNumber})`);
        }
        if (creditCents > 0) parts.push(`${amount(creditCents)} quedó como saldo a favor del cliente`);
        const note = `Retención del anticipo: ${parts.join('; ')}. Devolver al cliente ${amount(net)}.`;
        await tx.refunds.update({
          where: { id: refund.id },
          data: { notes: refund.notes ? `${refund.notes}\n${note}` : note, updated_at: new Date() },
        });
      }
    }
  }

  // ------------------------------------------------------------ fee order

  private async createFeeOrder(
    tx: Prisma.TransactionClient,
    input: {
      source: NonNullable<RetentionContext['order']>;
      policy: ScheduledOrderCancellationPolicy;
      retained_cents: number;
      portions: RetentionLeg[];
      legById: Map<number, ReceivedLeg>;
      session: { id: number } | null;
      user_id: number | null;
      now: Date;
    },
  ) {
    const { source, policy, now } = input;
    const store_id = source.store_id;
    const currency = source.currency ?? 'COP';
    const retained = amount(input.retained_cents);
    // A reactivated-then-cancelled order must not collide with its earlier fee order.
    const earlier = await tx.orders.count({
      where: {
        store_id,
        OR: [{ order_number: `GR-${source.id}` }, { order_number: { startsWith: `GR-${source.id}-` } }],
      },
    });
    const suffix = earlier > 0 ? `-${earlier + 1}` : '';
    const order_number = `GR-${source.id}${suffix}`;

    const feeOrder = await tx.orders.create({
      data: {
        store_id,
        created_by_user_id: input.user_id,
        customer_id: source.customer_id,
        order_number,
        state: 'finished',
        channel: 'pos',
        delivery_type: 'direct_delivery',
        currency,
        subtotal_amount: 0,
        tax_amount: 0,
        shipping_cost: 0,
        discount_amount: 0,
        grand_total: 0,
        total_paid: 0,
        remaining_balance: 0,
        internal_notes: JSON.stringify({
          _flow_metadata: { source_order_id: source.id, source_order_number: source.order_number },
          notes: '',
        }),
        updated_at: now,
      },
      select: { id: true },
    });
    // The fee line's tax is always inclusive; no category = no tax.
    const rows = await this.shippingTax.taxRowsForCategory(tx, {
      tax_category_id: policy.tax_category_id,
      tax_is_inclusive: true,
      store_id,
    });
    await tx.order_items.create({
      data: {
        order_id: feeOrder.id,
        product_id: null,
        product_name: feeLine().RESERVATION_FEE_LINE_NAME,
        quantity: 1,
        item_type: 'service',
        service_line_kind: feeLine().RESERVATION_FEE_LINE_KIND,
        updated_at: now,
        ...buildSessionTaxedLine(retained, 1, rows),
      },
    });
    await writeSessionOrderTotals(tx, feeOrder.id, now);

    const payments: FeePaymentRecord[] = [];
    for (const portion of input.portions) {
      const leg = input.legById.get(portion.payment_id)!;
      const portionAmount = amount(portion.cents);
      const payment = await tx.payments.create({
        data: {
          order_id: feeOrder.id,
          customer_id: source.customer_id,
          amount: portionAmount,
          currency,
          state: 'succeeded',
          paid_at: now,
          store_payment_method_id: leg.store_payment_method_id,
          bank_account_id: leg.bank_account_id,
          // Quien retiene: es en su caja donde vuelve a entrar el dinero.
          collected_by_user_id: input.user_id ?? null,
          transaction_id: `GR-${source.id}-${portion.payment_id}${suffix}`,
          gateway_response: {
            scheduled_order_retention: {
              source_order_id: source.id,
              source_payment_id: portion.payment_id,
              created_by_user_id: input.user_id,
            },
          },
          updated_at: now,
        },
        select: { id: true },
      });
      // Sequential share of the sale for THIS portion (the entry balances per payment).
      const sale_share = await resolvePaymentReceivedSaleFields(tx as any, {
        order_id: feeOrder.id,
        payment_id: payment.id,
        amount: portionAmount,
      });
      if (leg.entered_drawer && input.session && leg.method_type) {
        await this.movementsService.recordSaleMovement(
          input.session.id,
          {
            store_id,
            user_id: input.user_id!,
            amount: portionAmount,
            payment_method: leg.method_type,
            order_id: feeOrder.id,
            payment_id: payment.id,
          },
          tx,
        );
      }
      await this.orderHistory.record(tx, {
        orderId: feeOrder.id,
        storeId: store_id,
        type: 'payment_registered',
        paymentId: payment.id,
        amount: portionAmount,
      });
      payments.push({ id: payment.id, amount: portionAmount, accounting_method: leg.accounting_method, sale_share });
    }
    await tx.orders.update({
      where: { id: feeOrder.id },
      data: { total_paid: retained, remaining_balance: 0, updated_at: now },
    });
    return { order_id: feeOrder.id, order_number, payments, currency };
  }

  /**
   * S1 — the part that is not retained stays as the customer's store credit.
   * Same gross shape as the fee order: the cancellation returned each leg in
   * full (cash out / pending refund), and here that money re-enters as a
   * wallet credit — a drawer leg re-enters the acting user's session, like a
   * wallet top-up — so cash, bank and the 2805 advance balance net correctly.
   */
  private async creditStoreCredit(
    tx: Prisma.TransactionClient,
    input: {
      source: NonNullable<RetentionContext['order']>;
      credits: RetentionLeg[];
      legById: Map<number, ReceivedLeg>;
      user_id: number | null;
    },
  ): Promise<WalletCredit> {
    const { source } = input;
    const totalCents = input.credits.reduce((sum, leg) => sum + leg.cents, 0);
    const credited = await this.walletService.creditInTransaction(tx, source.customer_id!, amount(totalCents), {
      reference_type: 'scheduled_order_cancellation',
      reference_id: source.id,
      description: `Saldo a favor por cancelación del pedido ${source.order_number}`,
      created_by: input.user_id ?? undefined,
    });
    if (input.user_id) {
      for (const credit of input.credits) {
        const leg = input.legById.get(credit.payment_id);
        if (!leg?.entered_drawer) continue;
        await this.movementsService.recordModuleCashMovement(tx, {
          store_id: source.store_id,
          user_id: input.user_id,
          direction: 'in',
          amount: amount(credit.cents),
          payment_method: leg.method_type,
          // One movement per returned leg: the idempotency key is (source_type, source_id, type).
          source_type: 'scheduled_order_store_credit',
          source_id: credit.payment_id,
          reference: `Saldo a favor por cancelación ${source.order_number}`,
          include_non_cash: true,
        });
      }
    }
    const centsByMethod = new Map<string | undefined, number>();
    for (const credit of input.credits) {
      const method = input.legById.get(credit.payment_id)?.method_type ?? undefined;
      centsByMethod.set(method, (centsByMethod.get(method) ?? 0) + credit.cents);
    }
    return {
      wallet_id: credited.wallet_id,
      wallet_transaction_id: credited.transaction.id,
      amount: amount(totalCents),
      payment_parts: [...centsByMethod].map(([payment_method, cents]) => ({ payment_method, amount: amount(cents) })),
    };
  }

  /** Merges the decision into the cancelled order's `_flow_metadata.retention`, never touching other keys. */
  private async writeRetentionMetadata(
    tx: Prisma.TransactionClient,
    orderId: number,
    retention: Record<string, unknown>,
  ): Promise<void> {
    const row = await tx.orders.findUnique({ where: { id: orderId }, select: { internal_notes: true } });
    let notes: Record<string, any> = {};
    if (row?.internal_notes) {
      try {
        const parsed = JSON.parse(row.internal_notes);
        notes = parsed && typeof parsed === 'object' ? parsed : { notes: row.internal_notes };
      } catch {
        notes = { notes: row.internal_notes };
      }
    }
    notes._flow_metadata = { ...(notes._flow_metadata ?? {}), retention };
    await tx.orders.update({ where: { id: orderId }, data: { internal_notes: JSON.stringify(notes) } });
  }

  // ----------------------------------------------------------- after commit

  /** `payment.received` of each fee payment, with its own share of the sale. */
  private async emitPaymentReceived(
    fee: { order_id: number; payments: FeePaymentRecord[]; currency: string },
    userId: number | null,
  ): Promise<void> {
    try {
      const order = await this.prisma.orders.findFirst({ where: { id: fee.order_id } });
      if (!order) return;
      const items = await this.prisma.order_items.findMany({
        where: { order_id: fee.order_id, cancelled_at: null },
        select: {
          total_price: true,
          quantity: true,
          tax_amount_item: true,
          weight: true,
          price_unit_quantity: true,
          item_type: true,
          order_item_taxes: { select: { tax_type: true, tax_amount: true, tax_rate: true } },
        },
      });
      const sale_tax = buildOrderSaleTaxPayload({
        product_tax_rows: items.flatMap((item) =>
          (item.order_item_taxes || []).map((tax) => ({ ...tax, taxable_amount: Number(item.total_price || 0) })),
        ),
        order,
        order_items: items,
      });
      const payloads = buildPaymentReceivedEvents({
        order: {
          id: order.id,
          order_number: order.order_number,
          store_id: order.store_id,
          organization_id: RequestContextService.getContext()?.organization_id ?? null,
          customer_id: order.customer_id,
          subtotal_amount: order.subtotal_amount,
          tip_amount: order.tip_amount,
        },
        sale_tax,
        payments: fee.payments.map((p) => ({
          id: p.id,
          amount: p.amount,
          currency: fee.currency,
          accounting_method: p.accounting_method,
          sale_share: p.sale_share,
        })),
        currency: fee.currency,
        user_id: userId,
      });
      for (const payload of payloads) this.eventEmitter.emit('payment.received', payload);
    } catch (error) {
      // The cancellation is committed: the entry can be regenerated, the decision cannot be undone.
      this.logger.error(`[retention payment.received] order=${fee.order_id}: ${(error as Error).message}`);
    }
  }

  /**
   * S1 — the store credit is booked through the wallet top-up lane (DR cash/bank,
   * CR customer advances 2805): the money the cancellation returned came back in.
   */
  private emitWalletCredited(
    order: RetentionContext['order'],
    credit: WalletCredit,
    userId: number | null,
  ): void {
    try {
      this.eventEmitter.emit('wallet.credited', {
        wallet_id: credit.wallet_id,
        wallet_transaction_id: credit.wallet_transaction_id,
        store_id: order?.store_id,
        organization_id: RequestContextService.getContext()?.organization_id ?? null,
        amount: credit.amount,
        payment_parts: credit.payment_parts,
        reference_type: 'scheduled_order_cancellation',
        user_id: userId ?? undefined,
      });
    } catch (error) {
      this.logger.error(`[retention wallet.credited] order=${order?.id}: ${(error as Error).message}`);
    }
  }

  /** The fee order is born paid: hand it to the POS invoice emitter; a failure is only logged. */
  private async invoiceFeeOrder(orderId: number): Promise<void> {
    try {
      await this.orderFlowService.invoicePaidReservationFeeOrder(orderId);
    } catch (error) {
      this.logger.error(`[retention fee invoice] order=${orderId}: ${(error as Error).message}`);
    }
  }
}
