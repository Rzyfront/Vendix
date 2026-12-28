import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, type payments_state_enum, refunds_state_enum } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import {
  MANUAL_REFUND_DELIVERY_KEY,
  MANUAL_REFUND_DELIVERY_SOURCE,
  ManualRefundDeliveryService,
  type ManualRefundDeliveryPayload,
} from '../../../accounting/auto-entries/manual-refund-delivery.service';
import { SessionsService } from '../../../cash-registers/sessions/sessions.service';
import {
  belongsToSale,
  creditUnappliedAmount,
  fromCents,
  readSurplusResolutions,
  saleMoneyCents,
  toCents,
} from '../../../payments/utils/credit-payment-legs.util';
import {
  usedAddiRefund,
  voidedPaymentsStillHeld,
} from '../../../payments/utils/gateway-refund-claim.util';
import { lockOrderLifecycle } from '../order-lifecycle-lock.util';
import { isDepositAdvancePayment } from '../../../service-deposits/deposit-advance-payment.util';
import type { PaymentsService } from '../../../payments/payments.service';
import { OrderHistoryService } from '../../order-history/order-history.service';
import {
  type OrderAfterReturn,
  type ReturnedMoneyOrder,
  assertOrderEffectFits,
  closesWholeSale,
  forgiveReturnedMoney,
  hasChargeInProgress,
  hasOpenTable,
  orderEffectData,
  planReturnedMoneyDiscount,
  previewOrderEffects,
  readReturnedMoneyOrder,
  returnedMoneyDebt,
  syncPendingDeliveryCharge,
} from '../../shared/returned-money.util';
import { REFUND_DISCOUNTED_EVENT, type RefundDiscountedEvent } from '../../shared/refund-discounted.event';
import { RefundPayoutChannel } from '../dto/resolve-refund.dto';
import type { CreateMoneyRefundDto, PreviewMoneyRefundDto } from '../dto/refund-money.dto';
import {
  LIVE_DEPOSIT_ADVANCE_REFUND_REASON,
  REFUNDABLE_ORDER_STATES,
} from '../order-action-policy.util';
import { assertNoLiveDepositAdvance } from '../utils/deposit-advance-guard.util';
import { awaitsExternalReversal, resolveEffectiveRefundChannel } from './refund-channel.util';
import { RefundFlowService, paidWithoutCardOnWompi } from './refund-flow.service';
import { type RefundMethodOption, RefundMethodsService } from './refund-methods.service';

const PAYMENTS_SELECT = {
  id: true, state: true, amount: true, withheld_amount: true, paid_at: true,
  transaction_id: true, gateway_reference: true, gateway_response: true,
  store_payment_method: {
    select: {
      display_name: true,
      system_payment_method: { select: { type: true, display_name: true } },
    },
  },
} satisfies Prisma.paymentsSelect;

const REFUNDS_SELECT = {
  id: true, state: true, amount: true, payment_id: true, withholding_reversed: true,
  interest_refund: true, refund_method: true,
} satisfies Prisma.refundsSelect;

type Payment = Prisma.paymentsGetPayload<{ select: typeof PAYMENTS_SELECT }>;
type Refund = Prisma.refundsGetPayload<{ select: typeof REFUNDS_SELECT }>;

type ClaimHook = (tx: Prisma.TransactionClient, refund: { id: number } | null) => Promise<void>;

interface OpenAccountOption {
  openAccount?: boolean;
}

export interface ReturnablePayment {
  id: number;
  label: string;
  /** Dinero de este pago que todavía se puede devolver. */
  available: number;
  /** «Pago original» solo devuelve el pago completo. */
  original_whole_only: boolean;
  methods: RefundMethodOption[];
}

/** Con qué se dibuja la pregunta antes de escribir el valor. */
export interface MoneyRefundOptions {
  now: OrderAfterReturn;
  payments: ReturnablePayment[];
  /** Por qué no se puede devolver dinero sin productos. */
  blocked_reason: string | null;
  /** Devoluciones que dejaron deuda: se pueden dejar como descuento. */
  debts: Array<{ refund_id: number; amount: number; blocked_reason: string | null }>;
}

export interface MoneyRefundPreview {
  now: OrderAfterReturn;
  owed: OrderAfterReturn;
  discount: OrderAfterReturn;
  /** Dinero que sale. */
  cash: number;
  /** Por qué no se puede dejar como descuento. */
  discount_blocked_reason: string | null;
  /** Como descuento, el pedido queda en $0 y se cierra como reembolsado. */
  discount_closes_order: boolean;
}

const RECEIVED: payments_state_enum[] = ['succeeded', 'captured', 'partially_refunded'];
/** La reserva también mueve la mercancía de la devolución (QUI-1402). */
const CLAIM_TX = { timeout: 20_000, maxWait: 5_000 };
const RESERVING: refunds_state_enum[] = ['requested', 'approved', 'pending_approval', 'processing', 'completed'];

/**
 * QUI-1397 — devolver dinero sin que vuelva el producto. La persona elige en cada
 * devolución si el cliente lo sigue debiendo o si queda como descuento. La salida del
 * dinero, la caja, la billetera y el asiento son los de siempre: la pasarela
 * (`refundPayment`) o el cierre de un reembolso (`manuallyResolveRefund`).
 */
@Injectable()
export class ReturnedMoneyService {
  private readonly logger = new Logger(ReturnedMoneyService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly refundFlow: RefundFlowService,
    private readonly refundMethods: RefundMethodsService,
    private readonly sessions: SessionsService,
    private readonly history: OrderHistoryService,
    private readonly delivery: ManualRefundDeliveryService,
    private readonly events: EventEmitter2,
    private readonly moduleRef: ModuleRef,
  ) {}

  /**
   * `openAccount` (QUI-1440): lo pide solo la cancelación de un producto entregado, para
   * resolver el sobrante de una cuenta de mesa o estación que sigue abierta (`draft`).
   */
  async getOptions(
    orderId: number,
    { openAccount = false }: OpenAccountOption = {},
  ): Promise<MoneyRefundOptions> {
    const { sale, payments, refunds, pending_replacements } = await this.read(this.prisma, orderId);
    const { now } = previewOrderEffects(sale, 0);
    let blocked_reason = this.blockedReason(
      sale, payments, refunds, pending_replacements, openAccount,
    );
    if (!blocked_reason) {
      blocked_reason = await assertNoLiveDepositAdvance(
        this.prisma, orderId, LIVE_DEPOSIT_ADVANCE_REFUND_REASON, payments,
      ).then(() => null, (error: Error) => error.message);
    }
    const { methods } = await this.refundMethods.getAvailableMethods(orderId);
    const returnable = blocked_reason
      ? []
      : payments
          .map((payment) => this.toReturnable(payment, payments, refunds, methods))
          .filter((payment) => payment.available > 0);
    return {
      now,
      payments: returnable,
      blocked_reason:
        blocked_reason ?? (returnable.length ? null : 'No hay dinero por devolver en este pedido.'),
      debts: sale.refunds.flatMap((refund) => {
        const debt = returnedMoneyDebt(sale, refund.id);
        if (!debt) return [];
        const block = this.debtBlock(sale, debt);
        return [{
          refund_id: refund.id,
          amount: fromCents(debt.cents),
          blocked_reason: block?.devMessage ?? null,
        }];
      }),
    };
  }

  async preview(orderId: number, dto: PreviewMoneyRefundDto): Promise<MoneyRefundPreview> {
    const state = await this.read(this.prisma, orderId);
    const payment = this.pickPayment(state.payments, state.refunds, dto);
    const { sale_cents } = this.valueOf(payment, state.refunds, dto.amount);
    const { now, owed, discount } = previewOrderEffects(state.sale, sale_cents);
    let discount_blocked_reason: string | null = null;
    try {
      assertOrderEffectFits(state.sale, 'discount', sale_cents);
    } catch (error) {
      if (!(error instanceof VendixHttpException)) throw error;
      discount_blocked_reason = error.message;
    }
    return {
      now, owed, discount, cash: dto.amount, discount_blocked_reason,
      discount_closes_order: closesWholeSale(state.sale, sale_cents),
    };
  }

  /** `onClaimed` corre en la transacción que reserva el dinero (QUI-1402). */
  async refund(
    orderId: number,
    dto: CreateMoneyRefundDto,
    user: { id: number },
    onClaimed?: ClaimHook,
    { openAccount = false }: OpenAccountOption = {},
  ) {
    const { payments, refunds } = await this.read(this.prisma, orderId);
    await assertNoLiveDepositAdvance(
      this.prisma, orderId, LIVE_DEPOSIT_ADVANCE_REFUND_REASON, payments,
    );
    const payment = this.pickPayment(payments, refunds, dto);
    const { methods } = await this.refundMethods.getAvailableMethods(orderId);
    const method = this.toReturnable(payment, payments, refunds, methods).methods.find(
      (row) => row.value === dto.refund_method,
    );
    if (!method?.available) {
      throw new VendixHttpException(ErrorCodes.REF_VALIDATE_001, method?.reason_unavailable);
    }

    const type = this.typeOf(payment);
    if (awaitsExternalReversal(dto.refund_method, type)) {
      await this.claim(orderId, payment.id, dto, null, { onClaimed, openAccount });
      return this.throughGateway(payment, dto, user);
    }

    const channel = resolveEffectiveRefundChannel(dto.refund_method, type);
    // Antes de reservar: sin caja abierta no sale efectivo.
    if (channel === 'cash') await this.sessions.assertSessionForSales(user.id);
    const refund = await this.prisma.$transaction((tx) =>
      this.claim(orderId, payment.id, dto, user.id, { onClaimed, openAccount }, tx), CLAIM_TX,
    );
    let closed: Awaited<ReturnType<RefundFlowService['manuallyResolveRefund']>>;
    try {
      closed = await this.refundFlow.manuallyResolveRefund(
        orderId, refund!.id, 'completed', dto.reason, user.id,
        `DINERO-${refund!.id}`, channel as RefundPayoutChannel,
        // El datáfono comparte canal con la billetera, pero el dinero vuelve por el
        // datáfono: no deja saldo a favor, igual que «Procesar Reembolso».
        dto.refund_method === 'original_payment' && type === 'voucher',
      );
    } catch (error) {
      // Nada salió: la reserva se libera. Si ya se completó, no toca nada.
      await this.prisma.refunds.updateMany({
        where: { id: refund!.id, state: 'processing' },
        data: { state: 'failed', updated_at: new Date() },
      }).catch((release: unknown) =>
        this.logger.error(`Refund #${refund!.id} could not be released: ${release}`));
      throw error;
    }
    return { ...closed, left_owed: await this.leftOwed(dto, { id: refund!.id }) };
  }

  /**
   * Deja como descuento una devolución que ya se hizo y que el cliente todavía debe.
   * No sale dinero otra vez.
   */
  async markAsDiscount(orderId: number, refundId: number, reason: string, user_id: number) {
    const result = await this.prisma.$transaction(async (tx) => {
      const { sale, order } = await this.lockAndRead(tx, orderId);
      const debt = returnedMoneyDebt(sale, refundId);
      if (!debt) throw new VendixHttpException(ErrorCodes.REF_ORDER_EFFECT_NO_DEBT_001);
      const block = this.debtBlock(sale, debt);
      if (block) throw new VendixHttpException(block);
      const forgiven = await forgiveReturnedMoney(tx, {
        order_id: orderId, refund_id: refundId, reason, user_id,
      });
      if (!forgiven) throw new VendixHttpException(ErrorCodes.REF_ORDER_EFFECT_DISCOUNT_001);
      await syncPendingDeliveryCharge(tx, orderId);
      const organization_id = order.stores.organization_id;
      await this.history.record(tx, {
        orderId,
        storeId: order.store_id,
        organizationId: organization_id,
        type: 'refund_discounted',
        amount: fromCents(forgiven.cents).toString(),
        actorUserId: user_id,
        payload: { refund_id: refundId, reason, later: true },
      });
      const { cents, before } = forgiven;
      const payload: ManualRefundDeliveryPayload = {
        version: 1, refund_id: refundId, order_id: orderId, organization_id,
        store_id: order.store_id, user_id, payout_channel: 'gateway', prior_refund_ids: [],
        // Sin desglose guardado, el asiento se arma con el de esa devolución (o queda por revisar).
        discounted: { before, after: forgiven.after ?? forgiven.sale },
      };
      const row = await tx.accounting_entry_failures.create({
        data: {
          organization_id,
          store_id: order.store_id,
          handler_key: MANUAL_REFUND_DELIVERY_KEY,
          source_type: MANUAL_REFUND_DELIVERY_SOURCE,
          source_id: refundId,
          event_payload: payload as unknown as Prisma.InputJsonValue,
          error_message: 'PENDING_DELIVERY: discount of a refund not yet posted',
        },
        select: { id: true },
      });
      return { cents, delivery_id: row.id, split: before != null, order };
    }, { timeout: 20_000, maxWait: 5_000 });

    // El descuento ya quedó: un asiento que falle se reintenta solo.
    let posted = true;
    await this.delivery.deliver(result.delivery_id).catch((error: unknown) => {
      posted = false;
      this.logger.error(`Refund #${refundId}: discount entry pending: ${error}`);
    });
    const event: RefundDiscountedEvent = {
      refund_id: refundId, order_id: orderId, store_id: result.order.store_id,
      organization_id: result.order.stores.organization_id,
    };
    this.events.emit(REFUND_DISCOUNTED_EVENT, event);
    return {
      refund_id: refundId,
      discount: fromCents(result.cents),
      // Una devolución vieja sin asiento ni desglose no se arregla sola: la revisa contabilidad.
      accounting_review: !posted && !result.split,
    };
  }

  private debtBlock(sale: ReturnedMoneyOrder, debt: { cents: number; paid_again: boolean }) {
    if (sale.active_financial_split_id != null) return ErrorCodes.REF_ORDER_EFFECT_SPLIT_001;
    if (hasOpenTable(sale)) return ErrorCodes.REF_ORDER_EFFECT_TABLE_001;
    if (debt.paid_again) return ErrorCodes.REF_ORDER_EFFECT_PAID_001;
    if (hasChargeInProgress(sale, debt.cents)) return ErrorCodes.REF_ORDER_EFFECT_CHARGING_001;
    // El valor ya se devolvió: aquí no se puede bajar para que quepa en los productos.
    if (!planReturnedMoneyDiscount(sale, debt.cents)) return ErrorCodes.REF_ORDER_EFFECT_PRODUCTS_001;
    return null;
  }

  private async read(client: StorePrismaService | Prisma.TransactionClient, order_id: number) {
    const db = client as Prisma.TransactionClient;
    // `findFirst` pasa por el alcance de la tienda.
    const own = await db.orders.findFirst({ where: { id: order_id }, select: { id: true } });
    const sale = own && (await readReturnedMoneyOrder(db, order_id));
    if (!sale) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    const [payments, refunds, pending_replacements] = await Promise.all([
      db.payments.findMany({
        where: { order_id, state: { in: RECEIVED } },
        select: PAYMENTS_SELECT,
        orderBy: { id: 'asc' },
      }),
      db.refunds.findMany({
        where: { order_id, state: { in: RESERVING } }, select: REFUNDS_SELECT,
      }),
      db.order_return_decisions.count({ where: { order_id, replacement_status: 'pending' } }),
    ]);
    return { sale, payments, refunds, pending_replacements };
  }

  private async lockAndRead(tx: Prisma.TransactionClient, orderId: number) {
    const order = await tx.orders.findFirst({
      where: { id: orderId },
      select: { store_id: true, stores: { select: { organization_id: true } } },
    });
    if (!order) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    await lockOrderLifecycle(tx, orderId, order.store_id);
    return { order, ...(await this.read(tx, orderId)) };
  }

  private blockedReason(
    sale: ReturnedMoneyOrder,
    payments: readonly Payment[],
    refunds: readonly Refund[],
    pending_replacements: number,
    openAccount: boolean,
  ): string | null {
    if (pending_replacements > 0) {
      return 'Este pedido tiene un producto por reponer. Entrégalo o marca que ya no se repone.';
    }
    const open = openAccount && sale.state === 'draft';
    if (!open && !REFUNDABLE_ORDER_STATES.includes(sale.state)) return 'Este pedido ya está cerrado.';
    if (sale.active_financial_split_id != null) return ErrorCodes.REF_ORDER_EFFECT_SPLIT_001.devMessage;
    if (refunds.some((row) => row.state !== 'completed')) {
      return ErrorCodes.REFUND_GATEWAY_IN_PROGRESS_001.devMessage;
    }
    if (voidedPaymentsStillHeld(payments as Payment[], refunds as Refund[]).length) {
      return ErrorCodes.REFUND_PAYMENT_VOIDED_001.devMessage;
    }
    return null;
  }

  private typeOf(payment: Payment): string | null {
    return isDepositAdvancePayment(payment.transaction_id)
      ? null
      : (payment.store_payment_method?.system_payment_method?.type ?? null);
  }

  /** Dinero del pago que sigue en la tienda, sin pasar de lo que queda en todo el pedido. */
  private availableCents(
    payment: Payment,
    payments: readonly Payment[],
    refunds: readonly Refund[],
  ): number {
    if (!RECEIVED.includes(payment.state) || !belongsToSale(payment)) return 0;
    const cash = (row: Refund) =>
      toCents(row.amount) - toCents(row.withholding_reversed) + toCents(row.interest_refund);
    const held = payments
      .filter((row) => RECEIVED.includes(row.state) && belongsToSale(row))
      .reduce((sum, row) => sum + saleMoneyCents(row), 0);
    // Un pago devuelto entero ya no está en `payments`: lo suyo no se resta de los demás.
    const inOrder = held - refunds
      .filter((row) => row.payment_id == null || payments.some(({ id }) => id === row.payment_id))
      .reduce((sum, row) => sum + cash(row), 0);
    const own = refunds
      .filter((row) => row.payment_id === payment.id)
      .reduce((sum, row) => sum + cash(row), 0);
    return Math.max(Math.min(saleMoneyCents(payment) - own, inOrder), 0);
  }

  private toReturnable(
    payment: Payment,
    payments: readonly Payment[],
    refunds: readonly Refund[],
    methods: readonly RefundMethodOption[],
  ): ReturnablePayment {
    const available = this.availableCents(payment, payments, refunds);
    const type = this.typeOf(payment);
    const viaGateway = awaitsExternalReversal('original_payment', type);
    const original = methods.find((row) => row.value === 'original_payment');
    const touched = refunds.some((row) => row.payment_id === payment.id);
    let reason: string | undefined;
    if (type === null) reason = 'Este anticipo no tiene un medio de pago para devolverlo.';
    else if (viaGateway && paidWithoutCardOnWompi(payment)) {
      reason = 'Wompi solo devuelve pagos hechos con tarjeta. Elige efectivo, transferencia o billetera.';
    } else if (type === 'addi' && usedAddiRefund(payment.id, refunds)) {
      reason = ErrorCodes.REFUND_ADDI_ONCE_001.devMessage;
    } else if (
      viaGateway &&
      ((type === 'wompi' && touched) ||
        // Lo devuelto antes por otro medio no gasta la única devolución de Addi.
        !(['succeeded', 'captured'].includes(payment.state) ||
          (type === 'addi' && payment.state === 'partially_refunded')) ||
        readSurplusResolutions(payment).length > 0 ||
        !payment.transaction_id)
    ) {
      reason = ErrorCodes.REFUND_GATEWAY_PAYMENT_STATE_001.devMessage;
    } else if (
      type === 'wallet' &&
      !methods.find((row) => row.value === 'store_credit')?.available
    ) {
      reason = 'El pedido no tiene cliente para devolverle a su billetera.';
    }
    return {
      id: payment.id,
      label:
        payment.store_payment_method?.display_name ||
        payment.store_payment_method?.system_payment_method?.display_name ||
        'Pago',
      available: fromCents(available),
      original_whole_only: type === 'wompi',
      methods: [
        {
          value: 'original_payment',
          label: original?.label ?? 'Pago original',
          icon: original?.icon ?? 'rotate-ccw',
          available: !reason,
          reason_unavailable: reason,
        },
        ...methods.filter((row) => row.value !== 'original_payment'),
      ],
    };
  }

  private pickPayment(
    payments: readonly Payment[],
    refunds: readonly Refund[],
    dto: PreviewMoneyRefundDto,
  ): Payment {
    const cents = toCents(dto.amount);
    const rows = payments.map((payment) => ({
      payment, available: this.availableCents(payment, payments, refunds),
    }));
    const picked = dto.payment_id
      ? rows.find(({ payment }) => payment.id === dto.payment_id)
      : rows.find(({ available }) => available >= cents);
    if (picked && picked.available >= cents) return picked.payment;
    const max = picked?.available ?? Math.max(0, ...rows.map(({ available }) => available));
    throw new VendixHttpException(
      ErrorCodes.REF_VALIDATE_001,
      'El valor supera lo que queda por devolver de ese pago.',
      { max: fromCents(max) },
    );
  }

  /** Devolver un pago completo también devuelve la retención que lo saldó. */
  private valueOf(payment: Payment, refunds: readonly Refund[], amount: number) {
    const cash_cents = toCents(amount);
    const whole =
      cash_cents === saleMoneyCents(payment) && !refunds.some((row) => row.payment_id === payment.id);
    const withheld_cents = whole ? toCents(payment.withheld_amount) : 0;
    return { withheld_cents, sale_cents: cash_cents + withheld_cents };
  }

  /**
   * Con el pedido bloqueado revisa otra vez todo y, si el dinero sale por la tienda
   * (`user_id`), lo reserva: dos personas a la vez no devuelven dos veces lo mismo.
   */
  private async claim(
    orderId: number,
    payment_id: number,
    dto: CreateMoneyRefundDto,
    user_id: number | null,
    options: OpenAccountOption & { onClaimed?: ClaimHook } = {},
    client?: Prisma.TransactionClient,
  ): Promise<{ id: number } | null> {
    if (!client) {
      return this.prisma.$transaction((tx) =>
        this.claim(orderId, payment_id, dto, user_id, options, tx), CLAIM_TX,
      );
    }
    const { onClaimed, openAccount = false } = options;
    const { order, sale, payments, refunds, pending_replacements } = await this.lockAndRead(
      client, orderId,
    );
    const blocked = this.blockedReason(
      sale, payments, refunds, pending_replacements, openAccount,
    );
    if (blocked) throw new VendixHttpException(ErrorCodes.REF_VALIDATE_001, blocked);
    if (
      dto.expected_paid != null &&
      toCents(dto.expected_paid) !== toCents(previewOrderEffects(sale, 0).now.paid)
    ) {
      throw new VendixHttpException(ErrorCodes.REF_ORDER_EFFECT_CHANGED_001);
    }
    const payment = this.pickPayment(payments, refunds, { ...dto, payment_id });
    const { withheld_cents, sale_cents } = this.valueOf(payment, refunds, dto.amount);
    assertOrderEffectFits(sale, dto.order_effect, sale_cents);
    if (user_id == null) {
      await onClaimed?.(client, null);
      return null;
    }

    const refund = await client.refunds.create({
      data: {
        order_id: orderId,
        payment_id,
        amount: fromCents(sale_cents),
        withholding_reversed: fromCents(withheld_cents),
        reason: dto.reason,
        refund_method: dto.refund_method,
        state: 'processing',
        processed_by_user_id: user_id,
        requested_at: new Date(),
        ...orderEffectData(dto.order_effect, dto.reason, user_id),
      },
      select: { id: true },
    });
    await this.history.record(client, {
      orderId,
      storeId: order.store_id,
      organizationId: order.stores.organization_id,
      type: 'refund_created',
      paymentId: payment_id,
      amount: fromCents(sale_cents).toString(),
      actorUserId: user_id,
      payload: {
        reason: dto.reason, refund_id: refund.id, refund_method: dto.refund_method,
        order_effect: dto.order_effect,
      },
    });
    await onClaimed?.(client, refund);
    return refund;
  }

  private async throughGateway(payment: Payment, dto: CreateMoneyRefundDto, user: { id: number }) {
    // `PaymentsModule` ya depende de este módulo: se resuelve al llamar.
    const { PaymentsService: token } = await import('../../../payments/payments.service');
    const service = this.moduleRef.get<PaymentsService>(token, { strict: false });
    if (!service) throw new InternalServerErrorException('PaymentsService no disponible');
    // El sobrante solo sale con el pago completo (`surplusReturned`), nunca con una parte.
    const surplus =
      toCents(dto.amount) === saleMoneyCents(payment) ? toCents(creditUnappliedAmount(payment)) : 0;
    const { success, message } = await service.refundPayment(
      payment.transaction_id!,
      {
        paymentId: payment.transaction_id!,
        amount: fromCents(toCents(dto.amount) + surplus),
        reason: dto.reason,
        order_effect: dto.order_effect,
      },
      user,
    );
    if (!success) return { pending: true, message };
    if (dto.order_effect !== 'discount') return { pending: false, message: null };
    const left_owed = await this.leftOwed(dto, { payment_id: payment.id });
    return {
      pending: false,
      left_owed,
      message: left_owed
        ? 'El dinero se devolvió, pero el pedido cambió y el descuento ya no cabe: el cliente lo sigue debiendo.'
        : null,
    };
  }

  /**
   * Se pidió descuento, pero el pedido cambió antes de cerrar la devolución y ya no
   * cabía (`applyOrderEffect`). El dinero ya salió: no poder leerlo no es un error.
   */
  private async leftOwed(
    dto: CreateMoneyRefundDto,
    where: { id: number } | { payment_id: number },
  ): Promise<boolean> {
    if (dto.order_effect !== 'discount') return false;
    const saved = await this.prisma.refunds
      .findFirst({
        where: { ...where, state: 'completed' },
        orderBy: { id: 'desc' },
        select: { order_effect: true },
      })
      .catch((error: unknown) => {
        this.logger.error(`Could not read how the refund was left: ${error}`);
        return null;
      });
    return saved?.order_effect === 'owed';
  }
}
