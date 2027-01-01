import { Injectable, Logger, Optional } from '@nestjs/common';
import { isCounterSale } from '../../orders/shared/sale-lane.util';
import { PaymentEncryptionService } from './payment-encryption.service';
import * as crypto from 'crypto';
import { requestKitchenAutoFire } from '../../kitchen-fire/kitchen-auto-fire.util';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { Prisma, refunds_state_enum } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
// Solo el TIPO: la vitrina pública pasa su propio cliente a
// `resolveAndValidateBankAccount` (ver el docstring de ese método). Importarlo
// como tipo no crea acoplamiento de módulos ni dependencia en el grafo de Nest.
import type { EcommercePrismaService } from '../../../../prisma/services/ecommerce-prisma.service';
import { S3Service } from '@common/services/s3.service';
import {
  PaymentData,
  PaymentResult,
  RefundResult,
  PaymentStatus,
  ResolvedBankAccount,
} from '../interfaces';
import { currentCollectorUserId } from '../../sellers/payment-collector.util';
import { getCommittedAmount, isOrderFullyPaid, PaymentValidatorService } from './payment-validator.service';
import { COMPLETED_REFUNDS_NET_SELECT, REFUND_ITEMS_NET_SELECT } from '../../orders/shared/refund-cancelled-lines.util';
import { PaymentError, PaymentErrorCodes } from '../utils';
import { BasePaymentProcessor } from '../interfaces/base-processor.interface';
import type { WompiProcessor } from '../processors/wompi/wompi.processor';
import { ErrorCodes, VendixHttpException, findErrorCodeEntry } from 'src/common/errors';
import { isBankAccountAvailableInStore } from '@common/helpers/bank-account-availability.helper';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import { lockOrderLifecycle } from '../../orders/order-flow/order-lifecycle-lock.util';
import { fromCents, readCreditOnlineLeg, readSurplusResolutions, toCents } from '../utils/credit-payment-legs.util';
import {
  OPEN_GATEWAY_REFUND_STATES,
  gatewayRefundClaim,
  lateVoidWait,
  lockRefundAndReadVoidNotice,
} from '../utils/gateway-refund-claim.util';
import { knownWompiTransactionId, saveWompiTransactionId } from '../utils/wompi-transaction-id.util';
import { isCancelledCreditSale } from '../../orders/order-flow/credit-sale-closed.util';
import {
  addReturnedChargeToBalance,
  creditAbonoRefund,
  isPaymentReturned,
  moneyLeftInPaymentsCents,
} from '../utils/order-balance-sync.util';
import {
  type OrderEffect,
  applyOrderEffect,
  assertNoCreditInterestToDecide,
  leavesNothing,
  orderEffectData,
  orderEffectToSave,
  readReturnedMoneyOrder,
  savedOrderEffect,
  surplusReturned,
} from '../../orders/shared/returned-money.util';
import {
  type ReturnedChargeSale,
  readOwedSale,
  settleReturnedCharge,
} from '../utils/returned-charge-sale.util';
import {
  MANUAL_REFUND_DELIVERY_KEY,
  MANUAL_REFUND_DELIVERY_SOURCE,
  type ManualRefundDeliveryPayload,
} from '../../accounting/auto-entries/manual-refund-delivery.service';
import {
  REFUND_TIP_KEY,
  UNBOOKED_REFUND_KEY,
} from '../../accounting/auto-entries/manual-refund-accounting.util';
import { DISCOUNTED_TAXES_KEY, RETURNED_CHARGE_KEY } from '../utils/returned-charge-parts.util';
import { serviceBudgetBlocks, serviceOrderTxOptions } from '../../orders/utils/service-budget-cap.util';
import type { ChargeLineTaxes } from '../interfaces/charge-line-taxes.interface';
import { ProcessReservedPosPaymentDto } from '../dto/create-payment.dto';

/** Consulta de si la pasarela ya devolvió: hay una persona esperando la respuesta. */
const REVERSAL_QUERY_TIMEOUT_MS = 10_000;

/** Devolución ya reservada en `refunds`, a la espera de la pasarela. */
interface RefundClaim {
  id: number;
  order_id: number;
  store_id: number;
  payment_id: number;
  reason: string | null;
  /** Dinero que se le pide a la pasarela. */
  cash_cents: number;
  withheld_cents: number;
}

/** Devolución completada con su asiento por entregar. */
interface ReturnedChargeDelivery {
  id: number;
  payload: ManualRefundDeliveryPayload;
  is_full_refund: boolean;
}

@Injectable()
export class PaymentGatewayService {
  private readonly logger = new Logger(PaymentGatewayService.name);
  private processors: Map<string, BasePaymentProcessor> = new Map();

  constructor(
    private prisma: StorePrismaService,
    private validatorService: PaymentValidatorService,
    private s3Service: S3Service,
    @Optional() private readonly paymentEncryption?: PaymentEncryptionService,
    // Plan order-truth-and-invoice-tz (Step 6). `@Optional()` matches this
    // file's existing convention for tail deps so specs that construct this
    // service positionally without it keep compiling; guarded at each call
    // site below.
    @Optional() private readonly orderHistory?: OrderHistoryService,
    @Optional() private readonly eventEmitter?: EventEmitter2,
  ) {}

  /**
   * Helper local (no import desde `bank-accounts.service.ts` para evitar
   * acoplamiento entre módulos). Devuelve `null` si el key es vacío o si la
   * firma falla — el cajero POS / processor debe poder ver la cuenta aunque
   * S3 esté momentáneamente caído.
   */
  private async signImageUrl(
    key: string | null | undefined,
  ): Promise<string | null> {
    if (!key) return null;
    try {
      return await this.s3Service.getPresignedUrl(key, 300);
    } catch {
      return null;
    }
  }

  registerProcessor(name: string, processor: BasePaymentProcessor): void {
    this.processors.set(name, processor);
  }

  /**
   * `options.onSucceeded` corre en la MISMA transacción que deja el pago en
   * `succeeded`/`captured` (B06): el caller registra ahí su movimiento de caja,
   * de modo que un pago confirmado nunca queda sin su `sale` ni al revés.
   */
  async processPayment(
    paymentData: PaymentData,
    options?: {
      onSucceeded?: (ctx: {
        tx: Prisma.TransactionClient;
        paymentId: number;
        methodType: string | null;
        processingMode: string | null;
        amount: number;
        orderId: number;
        storeId: number;
      }) => Promise<void>;
    },
  ): Promise<PaymentResult> {
    try {
      // The store/POS/eCommerce path through this service requires a
      // resolved store_payment_methods.id. SaaS subscription billing has
      // its own gateway path that resolves the method itself; the typed
      // optionality on PaymentData accommodates both shapes, but here we
      // hard-require it.
      if (!paymentData.storePaymentMethodId) {
        throw new PaymentError(
          PaymentErrorCodes.PAYMENT_METHOD_DISABLED,
          'storePaymentMethodId is required for store/POS/eCommerce payments',
        );
      }

      await this.validatePaymentData(paymentData);

      const paymentMethod = await this.getPaymentMethod(
        paymentData.storePaymentMethodId,
      );
      const processor = this.getProcessor(
        paymentMethod.system_payment_method?.type || paymentMethod.type,
      );

      if (!processor.isEnabled()) {
        throw new PaymentError(
          PaymentErrorCodes.PAYMENT_METHOD_DISABLED,
          'Payment method is disabled',
        );
      }

      // QUI-728 — resuelve y valida la cuenta bancaria ANTES de invocar al
      // processor (existe + activa + organización + scope de tienda) y le pasa
      // el objeto ya resuelto, no el id. Ver ADR-3 / ERR-04: validar solo a
      // nivel de organización dejaría pagar desde la Tienda B contra una cuenta
      // de la Tienda A en un negocio multi-local.
      let effectivePaymentData = paymentData;
      if (paymentData.bankAccountId) {
        const bankAccount = await this.resolveAndValidateBankAccount(
          paymentData.bankAccountId,
          paymentData.storeId,
        );
        effectivePaymentData = { ...paymentData, bankAccount };
      }

      const payment = await this.createPaymentRecord(
        effectivePaymentData,
        paymentMethod.system_payment_method?.type || 'unknown',
      );

      // Back-compat: legacy callers (existing eCommerce/POS DTOs) may not pass
      // an idempotency key yet. Initialize a fresh UUID so the processor's
      // provider call is still safe within this single attempt. Callers that
      // need cross-attempt safety on retries MUST pass a stable key.
      const idempotencyKey =
        effectivePaymentData.idempotencyKey &&
        effectivePaymentData.idempotencyKey.length > 0
          ? effectivePaymentData.idempotencyKey
          : crypto.randomUUID();

      const result = await processor.processPayment({
        ...effectivePaymentData,
        idempotencyKey,
        metadata: {
          ...effectivePaymentData.metadata,
          paymentId: payment.id,
        },
      });

      const settled =
        result.success &&
        (result.status === 'succeeded' || result.status === 'captured');
      if (settled && options?.onSucceeded) {
        const onSucceeded = options.onSucceeded;
        await this.prisma.$transaction(async (tx) => {
          await lockOrderLifecycle(tx, paymentData.orderId, paymentData.storeId);
          await this.updatePaymentRecord(payment.id, result, tx);
          await onSucceeded({
            tx,
            paymentId: payment.id,
            methodType: paymentMethod.system_payment_method?.type ?? null,
            processingMode:
              paymentMethod.system_payment_method?.processing_mode ?? null,
            amount: Number(paymentData.amount),
            orderId: paymentData.orderId,
            storeId: paymentData.storeId,
          });
        }).catch(async (error: unknown) => {
          await this.releaseUnrecordedCharge(
            { ...payment, store_id: paymentData.storeId },
            paymentMethod.system_payment_method?.type,
            error,
          );
          throw error;
        });
      } else {
        await this.updatePaymentRecord(payment.id, result);
      }

      if (result.success) {
        await this.updateOrderStatus(paymentData.orderId);
      }

      return {
        ...result,
        paymentId: payment.id,
        paymentMethodType: paymentMethod.system_payment_method?.type,
        transactionId: result.transactionId || payment.transaction_id,
      };
    } catch (error) {
      if (error instanceof PaymentError || error instanceof VendixHttpException) {
        throw error;
      }
      throw new PaymentError(PaymentErrorCodes.PROCESSOR_ERROR, error.message);
    }
  }

  /**
   * El cobro de mostrador que no se pudo registrar (la caja se cerró a mitad de la
   * venta) queda anulado: pendiente ocuparía el saldo y la orden no se podría
   * cobrar otra vez. Monedero y pasarelas no se tocan: ese dinero ya se movió.
   */
  private async releaseUnrecordedCharge(
    payment: { id: number; order_id: number; store_id: number; amount: unknown; gateway_response?: unknown },
    methodType: string | null | undefined,
    cause: unknown,
  ): Promise<void> {
    if (!['cash', 'card', 'voucher', 'bank_transfer'].includes(methodType ?? '')) return;
    const reason = cause instanceof VendixHttpException ? cause.errorCode : 'charge_not_recorded';
    await this.prisma
      .$transaction(async (tx) => {
        const { count } = await tx.payments.updateMany({
          where: { id: payment.id, state: 'pending' },
          data: {
            state: 'cancelled',
            gateway_response: {
              ...((payment.gateway_response as Prisma.JsonObject | null) ?? {}),
              cancel_reason: reason,
            },
            updated_at: new Date(),
          },
        });
        if (count !== 1) return;
        await this.orderHistory?.record(tx, {
          orderId: payment.order_id,
          storeId: payment.store_id,
          type: 'payment_cancelled',
          paymentId: payment.id,
          amount: String(payment.amount),
          // Lo lee una persona en el historial de la orden.
          payload: {
            reason: reason === ErrorCodes.CASH_SESSION_REQUIRED_001.code
              ? 'La caja se cerró antes de registrar el cobro'
              : 'El cobro no se pudo registrar',
          },
        });
      })
      .catch((error: unknown) =>
        this.logger.error(
          `Payment #${payment.id} (order #${payment.order_id}) was not recorded and is still pending: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
  }

  /** Execute the one pending row created by flow/pay ONLINE. Never create a second row. */
  async processReservedPosPayment(
    paymentId: number,
    storeId: number,
    input: ProcessReservedPosPaymentDto,
  ): Promise<{ result: PaymentResult; methodType: 'wallet' | 'wompi' }> {
    const snapshot = await this.prisma.payments.findFirst({
      where: { id: paymentId, orders: { store_id: storeId } },
      select: { order_id: true },
    });
    if (!snapshot) throw new PaymentError(PaymentErrorCodes.INVALID_ORDER, 'Reserved payment not found');

    const reserved = await this.prisma.$transaction(async (tx) => {
      const locked = await lockOrderLifecycle(tx, snapshot.order_id, storeId);
      const payment = await tx.payments.findFirst({
        where: { id: paymentId, order_id: locked.id },
        include: {
          orders: { include: {
            users: { select: { email: true } },
            payments: { select: { id: true, state: true, amount: true, withheld_amount: true } },
            refunds: COMPLETED_REFUNDS_NET_SELECT,
          } },
          store_payment_method: { include: { system_payment_method: true } },
        },
      });
      const methodType = payment?.store_payment_method?.system_payment_method?.type;
      const marker = payment?.gateway_response as Record<string, unknown> | null;
      const isPending = payment?.state === 'pending';
      const otherCommitted = getCommittedAmount({
        ...payment?.orders,
        payments: (payment?.orders.payments ?? []).filter((row) => row.id !== paymentId),
      });
      if (!payment || payment.orders.store_id !== storeId ||
          !isCounterSale(payment.orders) || payment.orders.active_financial_split_id ||
          (methodType !== 'wallet' && methodType !== 'wompi') ||
          (isPending && (locked.state !== 'pending_payment' || marker?.payment_type !== 'online' ||
            payment.store_payment_method?.state !== 'enabled' ||
            payment.store_payment_method?.system_payment_method?.is_active !== true)) ||
          Number(payment.amount) <= 0 || payment.currency !== payment.orders.currency ||
          (isPending && !new Prisma.Decimal(payment.orders.grand_total)
            .minus(otherCommitted).equals(payment.amount))) {
        throw new PaymentError(PaymentErrorCodes.INVALID_ORDER, 'This POS payment is not a payable digital reservation');
      }
      const ref = methodType === 'wompi'
        ? `vendix_${storeId}_${payment.order_id}_${payment.id}`
        : `pos_wallet_${storeId}_${payment.order_id}_${payment.id}`;
      if (payment.gateway_reference && payment.gateway_reference !== ref) {
        throw new PaymentError(PaymentErrorCodes.INVALID_ORDER, 'Payment reference does not belong to this reservation');
      }
      if (!isPending && !payment.gateway_reference) {
        throw new PaymentError(PaymentErrorCodes.INVALID_ORDER, 'This payment was not processed as a POS digital reservation');
      }
      if (isPending && methodType === 'wallet' &&
          (!input.wallet_id || input.wompi_payment_method ||
            (marker?.wallet_id != null && marker.wallet_id !== input.wallet_id))) {
        throw new PaymentError(PaymentErrorCodes.VALIDATION_FAILED, 'Select the original wallet for this payment');
      }
      if (isPending && methodType === 'wompi' && (!input.wompi_payment_method || input.wallet_id)) {
        throw new PaymentError(PaymentErrorCodes.VALIDATION_FAILED, 'Select a Wompi payment method');
      }
      if (payment.state === 'pending' && !payment.gateway_reference) {
        await tx.payments.updateMany({
          where: { id: payment.id, state: 'pending', gateway_reference: null },
          data: { gateway_reference: ref,
            gateway_response: { ...(marker || {}), pos_reserved_payment: true,
              ...(methodType === 'wallet' ? { wallet_id: input.wallet_id } : {}) },
            updated_at: new Date() },
        });
      } else if (isPending && methodType === 'wompi') {
        // Before asking Wompi, which may charge without answering: Conectores
        // keeps the keys by the last attempt (QUI-1405).
        await tx.payments.updateMany({
          where: { id: payment.id, state: 'pending' },
          data: { updated_at: new Date() },
        });
      }
      return { payment, methodType, ref };
    });

    const { payment, methodType, ref } = reserved;
    if (payment.state !== 'pending') {
      return { methodType, result: {
        success: ['succeeded', 'captured'].includes(payment.state),
        status: payment.state, transactionId: payment.transaction_id ?? undefined,
        gatewayReference: ref, gatewayResponse: payment.gateway_response,
      } };
    }
    const data: PaymentData = {
      orderId: payment.order_id,
      customerId: payment.orders.customer_id ?? undefined,
      amount: Number(payment.amount),
      currency: payment.currency!,
      storePaymentMethodId: payment.store_payment_method_id!,
      storeId,
      idempotencyKey: `pos-reserved-${payment.id}`,
      metadata: {
        paymentId: payment.id,
        reference: ref,
        ...(methodType === 'wallet' ? { walletId: input.wallet_id } : {
          paymentMethod: input.wompi_payment_method,
          customerEmail: payment.orders.users?.email ?? undefined,
          wompiConfig: this.paymentEncryption?.decryptConfig(
            (payment.store_payment_method!.custom_config || {}) as Record<string, any>,
            'wompi',
          ),
        }),
      },
      returnUrl: input.returnUrl,
    };
    if (methodType === 'wompi' && !this.paymentEncryption) {
      throw new PaymentError(PaymentErrorCodes.PROCESSOR_ERROR, 'Wompi configuration unavailable');
    }
    await this.validatePaymentData(data, payment.id);
    const processor = this.getProcessor(methodType);
    if (!processor.isEnabled()) {
      throw new PaymentError(PaymentErrorCodes.PAYMENT_METHOD_DISABLED, 'Payment method is disabled');
    }
    // `payment` was read before reserving: with a reference, this is a retry.
    if (methodType === 'wompi' && payment.gateway_reference) {
      await (processor as WompiProcessor).assertRetryable({
        store_id: storeId,
        gateway_reference: payment.gateway_reference,
        created_at: payment.created_at,
        custom_config: payment.store_payment_method!.custom_config,
      });
    }
    const result = await processor.processPayment(data);
    // A Wompi callback can win while the HTTP provider call is in flight.
    // Final settlement belongs to WebhookHandlerService, never this update.
    if (methodType === 'wompi') {
      await this.prisma.payments.updateMany({
        where: { id: payment.id, state: 'pending', gateway_reference: ref },
        data: {
          ...(result.transactionId ? { transaction_id: result.transactionId } : {}),
          gateway_response: {
            payment_type: 'online',
            pos_reserved_payment: true,
            provider_response: result.gatewayResponse ?? null,
            nextAction: result.nextAction ?? null,
          },
          updated_at: new Date(),
        },
      });
    }
    return { result: { ...result, gatewayReference: ref }, methodType };
  }

  /**
   * QUI-1287 — inicia en Wompi el tramo en línea de un abono a crédito que
   * `registerCreditPayment` ya reservó en `pending`. Nunca crea otra fila ni
   * mueve el saldo: eso lo hace `OrderFlowService.settleOnlineCreditPayment`.
   *
   * No usa `validatePaymentAmount`: compara contra el total de la orden, y el
   * abono ya se validó contra el saldo bajo el lock de la orden.
   */
  async processReservedCreditPayment(
    paymentId: number,
    storeId: number,
    input: { wompi_payment_method: Record<string, unknown>; return_url?: string },
  ): Promise<PaymentResult> {
    const payment = await this.prisma.payments.findFirst({
      where: { id: paymentId, orders: { store_id: storeId } },
      include: {
        orders: { include: { users: { select: { email: true } } } },
        store_payment_method: { include: { system_payment_method: true } },
      },
    });
    const reference = payment
      ? `vendix_${storeId}_${payment.order_id}_${payment.id}`
      : null;
    if (
      !payment ||
      payment.state !== 'pending' ||
      !readCreditOnlineLeg(payment) ||
      payment.gateway_reference !== reference ||
      payment.store_payment_method?.system_payment_method?.type !== 'wompi'
    ) {
      throw new PaymentError(PaymentErrorCodes.INVALID_ORDER, 'This payment is not a pending online credit payment');
    }
    if (!this.paymentEncryption) {
      throw new PaymentError(PaymentErrorCodes.PROCESSOR_ERROR, 'Wompi configuration unavailable');
    }
    const wompiConfig = this.paymentEncryption.decryptConfig(
      (payment.store_payment_method.custom_config || {}) as Record<string, any>,
      'wompi',
    );
    if (!wompiConfig?.public_key || !wompiConfig?.private_key) {
      throw new PaymentError(PaymentErrorCodes.PROCESSOR_ERROR, 'Wompi no está configurado para esta tienda');
    }
    const processor = this.getProcessor('wompi') as WompiProcessor;
    const data: PaymentData = {
      orderId: payment.order_id,
      customerId: payment.orders.customer_id ?? undefined,
      amount: Number(payment.amount),
      currency: payment.currency || payment.orders.currency || 'COP',
      storePaymentMethodId: payment.store_payment_method_id!,
      storeId,
      idempotencyKey: `credit-reserved-${payment.id}`,
      metadata: {
        paymentId: payment.id,
        reference,
        paymentMethod: input.wompi_payment_method,
        customerEmail: payment.orders.users?.email ?? undefined,
        wompiConfig,
      },
      returnUrl: input.return_url,
    };
    // El aviso de Wompi puede ganar mientras la llamada está en vuelo: solo se
    // anota la transacción si el pago sigue pendiente; nunca se cambia su estado.
    const saveTransaction = (current: PaymentResult) =>
      this.prisma.payments.updateMany({
        where: { id: payment.id, state: 'pending', gateway_reference: reference },
        data: {
          ...(current.transactionId ? { transaction_id: current.transactionId } : {}),
          gateway_response: {
            ...(payment.gateway_response as Record<string, any>),
            provider_response: current.gatewayResponse ?? null,
          },
          updated_at: new Date(),
        },
      });
    const initial = await processor.processPayment(data);
    // Se guarda antes de esperar al banco: la transacción ya existe en Wompi.
    await saveTransaction(initial);
    const result = await processor.waitForNextStep(initial, data);
    if (result !== initial) await saveTransaction(result);
    return { ...result, gatewayReference: reference! };
  }

  /** Server-only: executes an already budgeted account payment; never creates another row.
   * Account service owns order reconciliation, register movements and after-commit events.
   * The caller supplies only a row id, not trusted amounts/account flags in metadata.
   */
  async processReservedPayment(paymentId: number): Promise<PaymentResult> {
    const payment = await this.prisma.payments.findFirst({
      where: { id: paymentId },
      include: {
        orders: true,
        financial_account: { include: { split: true, customer: true } },
        store_payment_method: { include: { system_payment_method: true } },
      },
    });
    const account = payment?.financial_account;
    if (!payment || !account || !payment.store_payment_method_id ||
        account.role !== 'payable' || account.state !== 'active' ||
        account.split.state !== 'active' ||
        account.split.source_order_id !== payment.order_id ||
        account.store_id !== payment.orders.store_id ||
        payment.orders.active_financial_split_id !== account.split_id ||
        !payment.financial_idempotency_key) {
      throw new PaymentError(PaymentErrorCodes.INVALID_ORDER, 'La reserva no pertenece a una cuenta financiera activa');
    }
    if (payment.state !== 'pending') {
      return {
        success: payment.state === 'succeeded' || payment.state === 'captured',
        status: payment.state,
        transactionId: payment.transaction_id ?? undefined,
        gatewayResponse: payment.gateway_response,
      };
    }
    const saved = (payment.gateway_response ?? {}) as Record<string, any>;
    const request = saved.financial_request ?? {};
    const reference = payment.gateway_reference || `financial_${payment.orders.store_id}_${payment.id}`;
    const data: PaymentData = {
      orderId: payment.order_id,
      customerId: payment.customer_id ?? undefined,
      amount: Number(payment.amount),
      currency: payment.currency || payment.orders.currency || 'COP',
      storePaymentMethodId: payment.store_payment_method_id,
      storeId: payment.orders.store_id,
      bankAccountId: payment.bank_account_id ?? undefined,
      idempotencyKey: payment.financial_idempotency_key,
      metadata: { paymentId: payment.id, reference, paymentMethod: request.wompi_payment_method, customerEmail: account.customer?.email },
      returnUrl: request.return_url ?? undefined,
      cancelUrl: request.cancel_url ?? undefined,
    };
    await this.validatePaymentData(data, payment.id);
    const method = await this.getPaymentMethod(data.storePaymentMethodId!);
    const methodType = method.system_payment_method?.type || method.type;
    const processor = this.getProcessor(methodType);
    if (methodType === 'wompi') {
      if (!this.paymentEncryption) throw new PaymentError(PaymentErrorCodes.PROCESSOR_ERROR, 'Payment encryption provider unavailable');
      data.metadata!.wompiConfig = this.paymentEncryption.decryptConfig((method.custom_config || {}) as Record<string, any>, methodType);
    }
    if (!processor.isEnabled()) {
      throw new PaymentError(PaymentErrorCodes.PAYMENT_METHOD_DISABLED, 'Payment method is disabled');
    }
    if (data.bankAccountId) {
      data.bankAccount = await this.resolveAndValidateBankAccount(data.bankAccountId, data.storeId);
    }
    const claimed = await this.prisma.payments.updateMany({
      where: { id: payment.id, state: 'pending', financial_account_id: account.id, gateway_reference: null },
      data: { gateway_reference: reference, updated_at: new Date() },
    });
    if (!claimed.count) {
      return { success: true, status: 'pending', transactionId: payment.transaction_id ?? undefined,
        message: 'Pago en proceso; se conciliará con el proveedor.', nextAction: { type: 'await' } };
    }
    const result = await processor.processPayment(data);
    // A fast APPROVED callback may win while the provider call is in flight.
    // Never regress a terminal state to the HTTP response's older PENDING.
    await this.prisma.payments.updateMany({
      where: { id: payment.id, state: 'pending', financial_account_id: account.id },
      data: {
        state: result.status,
        ...(result.transactionId ? { transaction_id: result.transactionId } : {}),
        gateway_reference: result.gatewayReference || reference,
        gateway_response: { ...(result.gatewayResponse || {}), financial_request: request, nextAction: result.nextAction ?? null },
        ...(['succeeded', 'captured'].includes(result.status) ? { paid_at: new Date() } : {}),
        updated_at: new Date(),
      },
    });
    return { ...result, transactionId: result.transactionId || payment.transaction_id || undefined };
  }

  async processPaymentWithNewOrder(
    paymentData: PaymentData & {
      customerEmail: string;
      customerName: string;
      customerPhone?: string;
      items: any[];
      billingAddressId?: number;
      shippingAddressId?: number;
      /** Impuesto por línea, en el orden de `items`. Nunca viene del cliente. */
      lineTaxes?: ChargeLineTaxes[];
    },
    options?: Parameters<PaymentGatewayService['processPayment']>[1],
  ): Promise<PaymentResult> {
    try {
      const order = await this.createOrderFromPaymentData(paymentData);

      return this.processPayment(
        {
          ...paymentData,
          orderId: order.id,
        },
        options,
      );
    } catch (error) {
      if (error instanceof PaymentError || error instanceof VendixHttpException) {
        throw error;
      }
      throw new PaymentError(PaymentErrorCodes.INVALID_ORDER, error.message);
    }
  }

  /**
   * QUI-1359 — devolución directa de un pago (la ruta de Vexi). Igual que la de la
   * orden: primero reserva el reembolso bajo el bloqueo de la orden, luego llama a
   * la pasarela sin transacción abierta y al final guarda lo que respondió. Así las
   * dos rutas no pueden pedir a la vez la devolución del mismo pago.
   */
  async refundPayment(
    paymentId: string,
    amount?: number,
    reason?: string,
    order_effect?: OrderEffect | null,
  ): Promise<RefundResult> {
    try {
      const payment = await this.prisma.payments.findFirst({
        where: { transaction_id: paymentId },
        select: {
          id: true,
          order_id: true,
          transaction_id: true,
          gateway_reference: true,
          gateway_response: true,
          orders: { select: { store_id: true } },
          store_payment_method: {
            select: { system_payment_method: { select: { type: true } } },
          },
        },
      });
      if (!payment) {
        throw new PaymentError(PaymentErrorCodes.INVALID_ORDER, 'Payment not found');
      }

      const transactionId =
        payment.store_payment_method?.system_payment_method?.type === 'wompi'
          ? await this.ensureWompiTransactionId(payment)
          : paymentId;
      const claim = await this.claimRefund(payment, amount, reason, order_effect);
      let result: RefundResult;
      try {
        result = await this.reversePaymentWithProcessor(transactionId, amount);
      } catch (error) {
        await this.closeRefundClaim(claim, {
          success: false,
          amount: fromCents(claim.cash_cents),
          status: 'failed',
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      await this.closeRefundClaim(claim, result);
      return result;
    } catch (error) {
      if (error instanceof PaymentError || error instanceof VendixHttpException) {
        throw error;
      }
      throw new PaymentError(PaymentErrorCodes.PROCESSOR_ERROR, error.message);
    }
  }

  /**
   * QUI-1359 — antes de pedirle la devolución a Wompi, deja guardado en el pago el
   * identificador de su transacción: los de la tienda en línea se aprobaban sin él.
   */
  async ensureWompiTransactionId(payment: {
    id: number;
    transaction_id?: string | null;
    gateway_reference?: string | null;
    gateway_response?: unknown;
  }): Promise<string> {
    const transactionId = knownWompiTransactionId(payment);
    if (!transactionId || !(await saveWompiTransactionId(this.prisma, payment, transactionId))) {
      throw new VendixHttpException(ErrorCodes.REFUND_GATEWAY_NOT_FOUND_001);
    }
    return transactionId;
  }

  /**
   * Performs the processor-side reversal against the gateway without touching
   * the `refunds` or `orders` tables. Resolves the processor by following
   * `payments → store_payment_method → system_payment_method.type`, validates
   * that the payment is in a refundable state, and delegates to
   * `processor.refundPayment(...)`.
   *
   * Separated from the public `refundPayment()` flow (ADR-1, CP-refund-gateway-
   * dispatch-fix) so callers that already own the `refunds` row in their own
   * transaction (e.g. `RefundFlowService.dispatchRefundProcessor`) can call
   * the processor without a second claim in `refunds`.
   *
   * Errors thrown:
   * - `PaymentError(INVALID_ORDER)` — payment not found.
   * - `PaymentError(VALIDATION_FAILED)` — payment is not in a refundable state.
   * - `PaymentError(PROCESSOR_ERROR)` — processor lookup failed or processor
   *   call rejected with a non-PaymentError exception.
   * - Raw exceptions from the processor call propagate unchanged; callers that
   *   want a uniform contract should wrap the call in their own try/catch.
   *
   * `cancelledSale`: cancelling the order already left its payment `cancelled` (or
   * `refunded`, if the sale had earlier refunds), with the refund of the whole payment
   * reserved. Only that flow may ask for the money of such a payment.
   */
  public async reversePaymentWithProcessor(
    transactionId: string,
    amount?: number,
    options: { cancelledSale?: boolean } = {},
  ): Promise<RefundResult> {
    const payment = await this.prisma.payments.findFirst({
      where: { transaction_id: transactionId },
      include: {
        store_payment_method: { include: { system_payment_method: true } },
      },
    });

    if (!payment) {
      throw new PaymentError(
        PaymentErrorCodes.INVALID_ORDER,
        'Payment not found',
      );
    }

    const reversible =
      payment.state === 'succeeded' ||
      payment.state === 'captured' ||
      // Addi takes one refund: what went back another way does not use it.
      (payment.state === 'partially_refunded' &&
        payment.store_payment_method?.system_payment_method?.type === 'addi') ||
      (options.cancelledSale === true &&
        (payment.state === 'cancelled' || payment.state === 'refunded'));
    if (!reversible) {
      throw new PaymentError(
        PaymentErrorCodes.VALIDATION_FAILED,
        'Payment cannot be refunded',
      );
    }

    const processor = this.getProcessor(
      payment.store_payment_method?.system_payment_method?.type || 'card',
    );
    return await processor.refundPayment(transactionId, amount);
  }

  async getPaymentStatus(transactionId: string, timeoutMs?: number): Promise<PaymentStatus> {
    try {
      const payment = await this.prisma.payments.findFirst({
        where: { transaction_id: transactionId },
        include: {
          store_payment_method: { include: { system_payment_method: true } },
        },
      });

      if (!payment) {
        throw new PaymentError(
          PaymentErrorCodes.INVALID_ORDER,
          'Payment not found',
        );
      }

      const methodType =
        payment.store_payment_method?.system_payment_method?.type || 'card';
      // Nadie afuera sabe de un cobro de mostrador: vale lo guardado, que sí
      // refleja si ya se devolvió.
      if (methodType === 'cash' || methodType === 'voucher') {
        return {
          status: payment.state,
          transactionId,
          amount: Number(payment.amount),
          paidAt: payment.paid_at ?? undefined,
        };
      }
      return await this.getProcessor(methodType).getPaymentStatus(
        transactionId,
        timeoutMs,
      );
    } catch (error) {
      if (error instanceof PaymentError) {
        throw error;
      }
      throw new PaymentError(PaymentErrorCodes.PROCESSOR_ERROR, error.message);
    }
  }

  /**
   * QUI-1359 — ¿la pasarela ya devolvió este pago? `null`: no se pudo saber.
   * Solo Wompi, que es la única que anula el pago y responde su estado real.
   */
  async wasPaymentReversed(transactionId: string): Promise<boolean | null> {
    try {
      const { gatewayResponse } = await this.getPaymentStatus(
        transactionId,
        REVERSAL_QUERY_TIMEOUT_MS,
      );
      const status = (gatewayResponse as { status?: unknown } | undefined)?.status;
      return typeof status === 'string' ? status === 'VOIDED' : null;
    } catch (error) {
      this.logger.warn(
        `Payment ${transactionId}: reversal status could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /**
   * Las CUATRO validaciones corren SIEMPRE. No hay bandera, de nadie, que
   * seleccione cuáles se saltan.
   *
   * Historia — hasta este cambio existía `skipOrderValidation =
   * paymentData.metadata?.is_pos_payment === true`, que saltaba a la vez
   * `validateOrder` y `validatePaymentAmount`. Dos problemas:
   *
   * 1. La justificación era falsa. Decía "la orden se acaba de crear dentro de
   *    la misma transacción Prisma y el cliente normal todavía no la ve", pero
   *    el único llamador POS que ponía la bandera es el bloque digital
   *    (wompi/wallet) de `processPosPaymentTransaction`, y a ese bloque solo se
   *    llega desde `payments.service.ts:1958` — DESPUÉS del commit y con
   *    `this.prisma`, no con `tx` (la llamada en `:1354`, la que sí pasa `tx`,
   *    está guardada por `!isDigitalPayment`, así que nunca entra a la rama
   *    digital). La orden ya es visible: la validación corre y pasa.
   *
   * 2. `metadata` es carga del cliente. Viaja en el body de
   *    `POST /store/payments`, cuyo permiso es `store:pos:access`. Cualquier
   *    cajero podía mandar `metadata: { is_pos_payment: true }` y desactivar la
   *    compuerta anti-sobrepago de `validatePaymentAmount`
   *    (`amount <= grand_total − pagos succeeded|captured|pending`), cobrando
   *    dos veces una orden ya pagada o cobrando una cancelada.
   *
   * El otro llamador legítimo —`chargeAdoptedOrder` del POS, que cobra sobre una
   * orden ya existente— no necesitaba nada de esto: un cobro de orden adoptada
   * parcialmente pagada pasa `validateOrder` y `validatePaymentAmount` porque
   * su monto es exactamente el saldo pendiente. Una orden ya saldada devuelve
   * `ORD_PAY_ALREADY_PAID_001`. Lo cubre el caso "deja pasar el
   * cobro legítimo de una orden adoptada" del spec.
   *
   * `metadata` queda como carga OPACA: se persiste en `payments.gateway_response`
   * y se le pasa al processor, pero no decide nada del flujo de validación.
   */
  private async validatePaymentData(paymentData: PaymentData, reservedPaymentId?: number): Promise<void> {
    const validations: Promise<any>[] = [
      this.validatorService.validateOrder(
        paymentData.orderId,
        paymentData.storeId,
      ),
      this.validatorService.validatePaymentMethod(
        paymentData.storePaymentMethodId as number,
        paymentData.storeId,
      ),
      this.validatorService.validatePaymentAmount(
        paymentData.amount,
        paymentData.orderId,
        ...(reservedPaymentId ? [reservedPaymentId] : []),
      ),
      this.validatorService.validateCurrency(
        paymentData.currency,
        paymentData.storeId,
      ),
    ];

    const [orderValid, methodValid, amountValid, currencyValid] =
      await Promise.all(validations);

    if (!orderValid.valid) {
      if (orderValid.errorCode) {
        const typedError = findErrorCodeEntry(orderValid.errorCode);
        if (typedError) {
          throw new VendixHttpException(typedError, orderValid.errors?.join(', '));
        }
      }
      throw new PaymentError(
        PaymentErrorCodes.INVALID_ORDER,
        orderValid.errors?.join(', ') || 'Invalid order',
      );
    }

    if (orderValid.order?.active_financial_split_id && !reservedPaymentId) {
      throw new PaymentError(PaymentErrorCodes.INVALID_ORDER, 'Esta orden tiene cuentas independientes. Cobra desde la cuenta correspondiente.');
    }

    if (!methodValid) {
      throw new PaymentError(
        PaymentErrorCodes.PAYMENT_METHOD_DISABLED,
        'Payment method is not valid or enabled',
      );
    }

    if (!amountValid) {
      throw new PaymentError(
        PaymentErrorCodes.INVALID_AMOUNT,
        'Invalid payment amount',
      );
    }

    if (!currencyValid) {
      throw new PaymentError(
        PaymentErrorCodes.CURRENCY_NOT_SUPPORTED,
        'Currency not supported',
      );
    }
  }

  private async getPaymentMethod(paymentMethodId: number) {
    const paymentMethod = await this.prisma.store_payment_methods.findUnique({
      where: { id: paymentMethodId },
      include: {
        system_payment_method: true,
      },
    });

    if (!paymentMethod) {
      throw new PaymentError(
        PaymentErrorCodes.PAYMENT_METHOD_DISABLED,
        'Payment method not found or disabled',
      );
    }

    return paymentMethod;
  }

  /**
   * QUI-728 / ADR-3 — resuelve y valida una cuenta bancaria de destino antes de
   * invocar al processor de transferencia. Comprueba que:
   *   1. exista;
   *   2. `status === 'active'`;
   *   3. pertenezca a la ORGANIZACIÓN de la tienda del contexto;
   *   4. `store_id === null` (cuenta de la organización) o `=== store_id`
   *      (cuenta de la tienda). Validar solo a nivel de org permitiría cobrar
   *      desde la Tienda B contra una cuenta de la Tienda A.
   *
   * `client` es un parámetro opcional para permitir la misma validación dentro
   * de una transacción POS (`tx`) desde `PaymentsService`, y para que la vitrina
   * pública pase su `EcommercePrismaService`: el comprador es anónimo y su
   * contexto no tiene `organization_id`, así que el cliente por defecto
   * (`StorePrismaService`) responde `403 organization context required` sobre
   * `bank_accounts` —org-scoped— y tumba todo checkout por transferencia. Que
   * ese cliente lea sin scoping automático no abre nada: los pasos 3 y 4 de
   * arriba son exactamente el alcance, aplicado aquí de forma explícita.
   *
   * Devuelve la proyección mínima
   * `{ id, name, bank_name, account_number, currency }` — nunca el id sin
   * validar, ni expone `current_balance` / `opening_balance`.
   */
  async resolveAndValidateBankAccount(
    bankAccountId: number,
    storeId: number,
    client:
      | StorePrismaService
      | EcommercePrismaService
      | Prisma.TransactionClient = this.prisma,
  ): Promise<ResolvedBankAccount> {
    const account = await client.bank_accounts.findFirst({
      where: { id: bankAccountId },
      include: {
        store_assignments: { select: { store_id: true } },
      },
    });

    if (!account) {
      throw new PaymentError(
        PaymentErrorCodes.VALIDATION_FAILED,
        'La cuenta bancaria seleccionada no existe',
      );
    }

    if (account.status !== 'active') {
      throw new PaymentError(
        PaymentErrorCodes.VALIDATION_FAILED,
        'La cuenta bancaria seleccionada no está activa',
      );
    }

    const store = await client.stores.findUnique({
      where: { id: storeId },
      select: { organization_id: true },
    });

    if (!store) {
      throw new PaymentError(
        PaymentErrorCodes.INVALID_ORDER,
        'Tienda no encontrada para la cuenta bancaria',
      );
    }

    if (account.organization_id !== store.organization_id) {
      throw new PaymentError(
        PaymentErrorCodes.VALIDATION_FAILED,
        'La cuenta bancaria no pertenece a la organización de esta tienda',
      );
    }

    if (
      !isBankAccountAvailableInStore(account, storeId, store.organization_id)
    ) {
      throw new PaymentError(
        PaymentErrorCodes.VALIDATION_FAILED,
        'La cuenta bancaria no pertenece a esta tienda',
      );
    }

    return {
      id: account.id,
      name: account.name,
      bank_name: account.bank_name,
      account_number: account.account_number,
      currency: account.currency,
      image_url: (account as any).image_s3_key
        ? await this.signImageUrl((account as any).image_s3_key)
        : null,
    };
  }

  private getProcessor(type: string): BasePaymentProcessor {
    const processor = this.processors.get(type);
    if (!processor) {
      throw new PaymentError(
        PaymentErrorCodes.PROCESSOR_ERROR,
        `Payment processor not found for type: ${type}`,
      );
    }
    return processor;
  }

  private async createPaymentRecord(
    paymentData: PaymentData,
    processorType: string,
  ) {
    let serviceSessionId: number | null | undefined;
    try {
      // Serializable only for service-station orders: minimal pre-read.
      const preOrder = await this.prisma.orders.findFirst({
        where: { id: paymentData.orderId, store_id: paymentData.storeId },
        select: { service_session_id: true },
      });
      serviceSessionId = preOrder?.service_session_id ?? null;
      const txOptions = serviceOrderTxOptions(serviceSessionId);
      return await this.prisma.$transaction(async (tx) => {
        await lockOrderLifecycle(tx, paymentData.orderId, paymentData.storeId);
        const order = await tx.orders.findFirst({
          where: { id: paymentData.orderId, store_id: paymentData.storeId },
          select: {
            service_session_id: true,
            currency: true,
            grand_total: true,
            tip_amount: true,
          },
        });
        if (!order) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
        serviceSessionId = order.service_session_id;
        if (serviceSessionId != null) {
          const budget = await tx.service_budgets.findFirst({
            where: {
              store_id: paymentData.storeId,
              session_id: serviceSessionId,
            },
            orderBy: { version: 'desc' },
            select: { amount: true, currency: true, is_system: true },
          });
          // A service-session payment requires its initialized budget and
          // must still agree immediately before a pending provider payment is recorded.
          const authorizedTotal = new Prisma.Decimal(order.grand_total).minus(
            order.tip_amount ?? 0,
          );
          if (serviceBudgetBlocks(budget, order.currency, authorizedTotal)) {
            throw new VendixHttpException(
              ErrorCodes.SERVICE_BUDGET_001,
              'No se puede iniciar el pago: el total de la orden no coincide con el presupuesto vigente.',
              {
                order_id: paymentData.orderId,
                service_session_id: serviceSessionId,
              },
            );
          }
        }

        // Two charges at once both passed the check made before the lock: the
        // second one sees here the payment the first one left.
        if (!(await this.validatorService.validatePaymentAmount(
          paymentData.amount, paymentData.orderId, undefined, tx,
        ))) {
          throw new PaymentError(PaymentErrorCodes.INVALID_AMOUNT, 'Invalid payment amount');
        }

        return tx.payments.create({
          data: {
            order_id: paymentData.orderId,
            customer_id: paymentData.customerId,
            store_payment_method_id: paymentData.storePaymentMethodId,
            // QUI-728 — cuenta bancaria de destino (bank_transfer). Nullable para
            // no romper los métodos sin cuenta (cash, card, wompi, wallet).
            bank_account_id: paymentData.bankAccountId ?? null,
            collected_by_user_id: paymentData.collectedByUserId ?? null,
            amount: paymentData.amount,
            currency: paymentData.currency,
            state: 'pending',
            transaction_id: `${processorType}_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`,
            gateway_response: paymentData.metadata,
          },
        });
      }, txOptions);
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2034') {
        if (serviceSessionId === undefined) {
          const order = await this.prisma.orders.findFirst({
            where: { id: paymentData.orderId, store_id: paymentData.storeId },
            select: { service_session_id: true },
          });
          serviceSessionId = order?.service_session_id ?? null;
        }
        if (serviceSessionId == null) {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            'La orden o el pago cambió durante el inicio del pago. Recarga e inténtalo nuevamente.',
            { order_id: paymentData.orderId },
          );
        }
        throw new VendixHttpException(
          ErrorCodes.SERVICE_BUDGET_002,
          'La orden o su presupuesto cambió durante el inicio del pago. Recarga e inténtalo nuevamente.',
          { order_id: paymentData.orderId },
        );
      }
      throw error;
    }
  }

  private async updatePaymentRecord(
    paymentId: number,
    result: PaymentResult,
    db: Prisma.TransactionClient | StorePrismaService = this.prisma,
  ) {
    const updateData: any = {
      state: result.status,
      gateway_response: result.gatewayResponse,
      updated_at: new Date(),
    };

    if (
      result.success &&
      (result.status === 'succeeded' || result.status === 'captured')
    ) {
      updateData.paid_at = new Date();
    }

    if (result.transactionId) {
      updateData.transaction_id = result.transactionId;
    }

    // Persist the Vendix-generated reference (e.g. Wompi `vendix_<storeId>_<orderId>_<ts>`)
    // so that webhook arrivals carrying `txn.reference` can find the payment row
    // BEFORE we know the real gateway transaction id. Critical for the Wompi flow.
    if (result.gatewayReference) {
      updateData.gateway_reference = result.gatewayReference;
    }

    await db.payments.update({
      where: { id: paymentId },
      data: updateData,
    });
  }

  private async updateOrderStatus(orderId: number) {
    const order = await this.prisma.orders.findUnique({
      where: { id: orderId },
      include: {
        payments: true,
        refunds: COMPLETED_REFUNDS_NET_SELECT,
        stores: { select: { organization_id: true } },
      },
    });

    if (!order) return;

    const totalPaid = order.payments
      .filter((p: any) => p.state === 'succeeded' || p.state === 'captured')
      .reduce((sum: number, p: any) => sum + Number(p.amount), 0);

    const previousState = order.state;
    let newState = order.state;

    if (isOrderFullyPaid(order)) {
      if (order.state === 'created' || order.state === 'pending_payment') {
        newState = 'processing';
      }
    } else if (totalPaid > 0) {
      if (order.state === 'created') {
        newState = 'pending_payment';
      }
    }

    if (newState !== order.state) {
      await this.prisma.orders.update({
        where: { id: orderId },
        data: {
          state: newState,
          updated_at: new Date(),
        },
      });
      // Plan order-truth-and-invoice-tz (Step 6) — pasarela de pago
      // (webhook/HTTP confirmado por el gateway, nunca directamente por el
      // usuario), de ahí source:'webhook' explícito.
      await this.orderHistory?.record(this.prisma, {
        orderId,
        storeId: order.store_id,
        organizationId: (order as any).stores?.organization_id ?? undefined,
        type: 'state_changed',
        fromState: previousState,
        toState: newState,
      });
      // QUI-1484 — este camino no emite `order.status_changed`: un pedido en
      // línea recién pagado entra solo a cocina si la tienda lo pidió.
      if (newState === 'processing' && !isCounterSale(order)) {
        requestKitchenAutoFire(this.eventEmitter, {
          store_id: order.store_id,
          order_id: orderId,
          source: order.channel === 'whatsapp' ? 'delivery_chat' : 'online',
        });
      }
    }
  }

  private async createOrderFromPaymentData(paymentData: any) {
    const orderNumber = await this.generateOrderNumber(paymentData.storeId);

    return await this.prisma.orders.create({
      data: {
        customer_id: paymentData.customerId,
        store_id: paymentData.storeId,
        order_number: orderNumber,
        state: 'created',
        subtotal_amount: paymentData.items.reduce(
          (sum: number, item: any) => sum + item.totalPrice,
          0,
        ),
        tax_amount: paymentData.items.reduce(
          (sum: number, item: any) => sum + (item.taxAmountItem || 0),
          0,
        ),
        shipping_cost: 0,
        discount_amount: 0,
        grand_total: paymentData.amount,
        currency: paymentData.currency,
        billing_address_id: paymentData.billingAddressId,
        seller_user_id: paymentData.sellerUserId ?? null,
        created_by_user_id: currentCollectorUserId(),
        shipping_address_id: paymentData.shippingAddressId,
        order_items: {
          create: paymentData.items.map((item: any, index: number) => ({
            product_id: item.productId,
            product_variant_id: item.productVariantId,
            product_name: item.productName,
            variant_sku: item.variantSku,
            variant_attributes: item.variantAttributes,
            quantity: item.quantity,
            unit_price: item.unitPrice,
            total_price: item.totalPrice,
            tax_rate: item.taxRate,
            tax_amount_item: item.taxAmountItem,
            updated_at: new Date(),
            ...(paymentData.lineTaxes?.[index] && {
              final_unit_price: paymentData.lineTaxes[index].final_unit_price,
              order_item_taxes: {
                create: paymentData.lineTaxes[index].order_item_taxes,
              },
            }),
          })),
        },
      },
    });
  }

  /**
   * QUI-1359 — reserva en `processing` la devolución de un pago, bajo el bloqueo de
   * la orden: valida ahí que siga vigente, que no haya otra en curso y que no se
   * devuelva más de lo cobrado. `amount` guarda el valor documental (dinero + la
   * retención que saldó el pago), como en los reembolsos de la orden.
   */
  private async claimRefund(
    payment: {
      id: number;
      order_id: number;
      orders: { store_id: number };
      store_payment_method?: { system_payment_method?: { type: string } | null } | null;
    },
    amount: number | undefined,
    reason: string | undefined,
    order_effect?: OrderEffect | null,
  ): Promise<RefundClaim> {
    return this.prisma.$transaction(async (tx) => {
      const { order_id } = payment;
      const { store_id } = payment.orders;
      await lockOrderLifecycle(tx, order_id, store_id);
      const payments = await tx.payments.findMany({
        where: {
          order_id,
          state: { in: ['succeeded', 'captured', 'partially_refunded', 'refunded'] },
        },
        select: { id: true, state: true, amount: true, withheld_amount: true, gateway_response: true },
      });
      const fresh = payments.find((row) => row.id === payment.id);
      const methodType = payment.store_payment_method?.system_payment_method?.type;
      if (methodType === 'addi' && fresh) {
        // Addi takes one refund per purchase: the next one is handled with it.
        const earlier = await tx.refunds.count({
          where: {
            payment_id: payment.id,
            refund_method: 'original_payment',
            state: refunds_state_enum.completed,
          },
        });
        if (earlier > 0) throw new VendixHttpException(ErrorCodes.REFUND_ADDI_ONCE_001);
      }
      const refundable =
        fresh?.state === 'succeeded' ||
        fresh?.state === 'captured' ||
        (methodType === 'addi' && fresh?.state === 'partially_refunded');
      if (!fresh || !refundable) {
        throw new PaymentError(PaymentErrorCodes.VALIDATION_FAILED, 'Payment cannot be refunded');
      }
      // QUI-1360 — its surplus already left (returned or applied to a sale): the
      // gateway would give that money back a second time.
      if (readSurplusResolutions(fresh).length > 0) {
        throw new VendixHttpException(ErrorCodes.PAY_SURPLUS_RESOLVED_001);
      }
      const refunds = await tx.refunds.findMany({
        where: {
          order_id,
          state: { in: [refunds_state_enum.completed, ...OPEN_GATEWAY_REFUND_STATES] },
        },
        select: {
          state: true, amount: true, interest_refund: true, payment_id: true, refund_method: true,
        },
      });
      if (
        refunds.some(
          (row) =>
            row.state !== refunds_state_enum.completed &&
            (row.payment_id === payment.id || row.refund_method === 'original_payment'),
        )
      ) {
        throw new VendixHttpException(ErrorCodes.REFUND_GATEWAY_IN_PROGRESS_001);
      }

      const paid_cents = toCents(fresh.amount);
      const cash_cents = amount == null ? paid_cents : toCents(amount);
      const whole = cash_cents === paid_cents;
      if (methodType === 'wompi' && !whole) {
        throw new VendixHttpException(ErrorCodes.REFUND_GATEWAY_FULL_ONLY_001);
      }
      const withheld_cents = whole ? toCents(fresh.withheld_amount) : 0;
      const settled = (row: { amount: unknown; withheld_amount?: unknown }) =>
        toCents(row.amount) + toCents(row.withheld_amount);
      const sum = (rows: { amount: unknown; interest_refund?: unknown }[]) =>
        rows.reduce(
          (total, row) => total + toCents(row.amount) + toCents(row.interest_refund),
          0,
        );
      const refunded_cents = sum(refunds);
      if (refunded_cents > 0) {
        const receivable = await tx.ar_payments.findMany({
          where: {
            payment_id: null,
            accounts_receivable: {
              store_id,
              source_type: { in: ['credit_sale', 'order'] },
              source_id: order_id,
            },
          },
          select: { amount: true },
        });
        const requested_cents = cash_cents + withheld_cents;
        const order_paid_cents =
          payments.reduce((total, row) => total + settled(row), 0) + sum(receivable);
        const refunded_here_cents = sum(refunds.filter((row) => row.payment_id === payment.id));
        if (
          refunded_here_cents + requested_cents > settled(fresh) ||
          refunded_cents + requested_cents > order_paid_cents
        ) {
          throw new VendixHttpException(ErrorCodes.REFUND_GATEWAY_PAYMENT_STATE_001);
        }
      }

      // QUI-1397 — se revisa antes de pedirle el dinero a la pasarela.
      const effect_chosen = !!order_effect;
      const sale = effect_chosen ? await readReturnedMoneyOrder(tx, order_id) : null;
      const document_cents = cash_cents + withheld_cents;
      // QUI-1398 — sin elegir, devolver lo último que queda de un crédito ya pagado lo cierra
      // como reembolsado, y con él decidiría por la persona qué pasa con sus intereses.
      if (!effect_chosen) {
        const left_cents = payments
          .filter((row) => row.state !== 'refunded')
          .reduce((total, row) => total + toCents(row.amount), 0) - refunded_cents - cash_cents;
        if (left_cents <= 0) await assertNoCreditInterestToDecide(tx, order_id);
      }
      const effect = sale && orderEffectToSave(
        sale,
        order_effect,
        document_cents -
          surplusReturned(sale, { payment_id: payment.id, amount: fromCents(document_cents) }),
      );
      const refund = await tx.refunds.create({
        data: {
          order_id,
          payment_id: payment.id,
          ...(effect ? orderEffectData(effect, reason, RequestContextService.getUserId()) : {}),
          amount: fromCents(cash_cents + withheld_cents),
          withholding_reversed: fromCents(withheld_cents),
          reason: reason || 'Customer request',
          refund_method: 'original_payment',
          state: refunds_state_enum.processing,
          gateway_response: gatewayRefundClaim(),
        },
        select: { id: true, reason: true },
      });
      return { ...refund, order_id, store_id, payment_id: payment.id, cash_cents, withheld_cents };
    });
  }

  /**
   * QUI-1359 — guarda lo que respondió la pasarela en el reembolso reservado. Sin
   * confirmación sigue `processing`: se revisa y se cierra desde la orden. Si la
   * pasarela ya devolvió y no se pudo registrar, queda `processing` con la constancia
   * (`gateway_reversed`), nunca libre para pedirlo otra vez.
   */
  private async closeRefundClaim(claim: RefundClaim, result: RefundResult): Promise<void> {
    const state: refunds_state_enum =
      result.status === 'succeeded'
        ? refunds_state_enum.completed
        : result.status === 'failed'
          ? refunds_state_enum.failed
          : refunds_state_enum.processing;
    const completed = state === refunds_state_enum.completed;
    // Mientras siga abierto queda libre: al cerrarlo a mano se escribe la referencia real.
    const refund_transaction_id =
      state === refunds_state_enum.processing ? null : (result.refundId ?? null);
    const where = { id: claim.id, state: refunds_state_enum.processing };
    const cash_cents = completed && result.amount > 0 ? toCents(result.amount) : claim.cash_cents;
    const amount = fromCents(cash_cents + claim.withheld_cents);
    const save = async (db: Prisma.TransactionClient | StorePrismaService) => {
      const { count } = await (db as Prisma.TransactionClient).refunds.updateMany({
        where,
        data: {
          state,
          amount,
          refund_transaction_id,
          gateway_response:
            state === refunds_state_enum.processing
              ? {
                  awaiting_gateway: true,
                  ...lateVoidWait(),
                  message: result.message ?? null,
                  gateway: result.gatewayResponse ?? null,
                }
              : (result.gatewayResponse ?? { message: result.message ?? null }),
          processed_at: completed ? new Date() : null,
          updated_at: new Date(),
        },
      });
      if (count !== 1) throw new Error(`Refund #${claim.id} is no longer open`);
      await this.updateOrderAfterRefund(
        claim.order_id,
        {
          id: claim.id,
          payment_id: claim.payment_id,
          amount,
          state,
          refund_transaction_id,
          reason: claim.reason,
        },
        db,
      );
    };
    let returned = false;
    let delivery: ReturnedChargeDelivery | null = null;
    try {
      if (completed) {
        // El reembolso y la orden se cierran juntos: si la orden no se puede marcar,
        // el reembolso sigue abierto y se puede resolver a mano.
        delivery = await this.prisma.$transaction(
          async (tx) => {
            await lockOrderLifecycle(tx, claim.order_id, claim.store_id);
            // Sin desglose se completa igual (el dinero ya salió): su asiento queda por revisar.
            // Si lo que falló fue la base, la transacción ya no sirve: sigue «En proceso» con su constancia.
            const notSplit = (error: unknown): null => {
              this.logger.error(
                `Refund #${claim.id} (order #${claim.order_id}): its sale could not be split: ${error instanceof Error ? error.message : String(error)}`,
              );
              return null;
            };
            const owed = await readOwedSale(tx, claim.order_id).catch(notSplit);
            await save(tx);
            const order_effect = await savedOrderEffect(tx, claim.id);
            const sale =
              owed &&
              (await settleReturnedCharge(tx, { ...claim, amount, order_effect }, owed).catch(notSplit));
            const forgiven = order_effect ? await applyOrderEffect(tx, {
              order_id: claim.order_id, refund_id: claim.id,
            }) : null;
            if (forgiven) await this.recordDiscount(tx, claim, forgiven.cents);
            return this.recordReturnedCharge(tx, claim, forgiven?.after ?? sale);
          },
          { timeout: 20_000, maxWait: 5_000 },
        );
      } else {
        returned = await this.prisma.$transaction(async (tx) => {
          await lockOrderLifecycle(tx, claim.order_id, claim.store_id);
          if (!(await lockRefundAndReadVoidNotice(tx, claim.id))) {
            await save(tx);
            return false;
          }
          // El aviso de la pasarela llegó antes que esta respuesta: sí devolvió.
          await tx.refunds.updateMany({
            where,
            data: {
              gateway_response: {
                gateway_reversed: true,
                message: result.message ?? null,
                gateway: result.gatewayResponse ?? null,
              },
              updated_at: new Date(),
            },
          });
          return true;
        });
      }
    } catch (error) {
      this.logger.error(
        `Refund #${claim.id} (order #${claim.order_id}): gateway answered '${result.status}' but it could not be saved: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!completed) {
        // No money is known to have left; a rejection is reported as such.
        if (state === refunds_state_enum.failed) return;
      } else {
        const data = {
          gateway_response: {
            gateway_reversed: true,
            message: result.message ?? null,
            gateway_refund_id: result.refundId ?? null,
            gateway: result.gatewayResponse ?? null,
          },
          updated_at: new Date(),
        };
        const keepRecord = async (db: Prisma.TransactionClient): Promise<number> => {
          // «Fallido» mientras respondía: se reabre, el dinero sí salió.
          const open = await db.refunds.updateMany({
            where: {
              id: claim.id,
              state: { in: [refunds_state_enum.processing, refunds_state_enum.failed] },
            },
            data: { ...data, state: refunds_state_enum.processing },
          });
          if (open.count > 0) return open.count;
          // Completado a mano: con la constancia, la orden avisa si salió dos veces.
          // Lo que ese cierre anotó para la contabilidad se conserva.
          const where = { id: claim.id, state: refunds_state_enum.completed };
          const row = await db.refunds.findFirst({ where, select: { gateway_response: true } });
          const saved = (row?.gateway_response ?? {}) as Prisma.JsonObject;
          const kept = Object.fromEntries(
            [RETURNED_CHARGE_KEY, DISCOUNTED_TAXES_KEY, REFUND_TIP_KEY, UNBOOKED_REFUND_KEY]
              .filter((key) => key in saved)
              .map((key) => [key, saved[key]]),
          );
          const closed = await db.refunds.updateMany({
            where,
            data: {
              ...data,
              gateway_response: { ...kept, ...data.gateway_response } as Prisma.InputJsonObject,
            },
          });
          return closed.count;
        };
        const kept = await this.prisma
          .$transaction(async (tx) => {
            await lockOrderLifecycle(tx, claim.order_id, claim.store_id);
            return keepRecord(tx);
          })
          // Sin el bloqueo también se guarda: importa más la constancia.
          .catch(() => keepRecord(this.prisma as unknown as Prisma.TransactionClient))
          .catch(() => 0);
        if (kept === 0) {
          this.logger.error(
            `Refund #${claim.id} (order #${claim.order_id}): the gateway returned the money and no record could be saved`,
          );
        }
      }
      throw new VendixHttpException(ErrorCodes.REFUND_GATEWAY_NOT_CLOSED_001, undefined, {
        refund_id: claim.id,
      });
    }
    if (returned) {
      throw new VendixHttpException(ErrorCodes.REFUND_GATEWAY_NOT_CLOSED_001, undefined, {
        refund_id: claim.id,
      });
    }
    if (delivery) this.emitReturnedCharge(claim, cash_cents, delivery);
  }

  /**
   * QUI-1397 — deja por entregar el asiento de la devolución, en la misma transacción
   * que la completa: así existe una sola vez y no se pierde si el proceso se cae.
   */
  private async recordReturnedCharge(
    tx: Prisma.TransactionClient,
    claim: RefundClaim,
    sale: ReturnedChargeSale | null,
  ): Promise<ReturnedChargeDelivery | null> {
    const order = await tx.orders.findUnique({
      where: { id: claim.order_id },
      select: { state: true, stores: { select: { organization_id: true } } },
    });
    const organization_id = order?.stores?.organization_id;
    if (!organization_id) return null;
    const prior = await tx.refunds.findMany({
      where: { order_id: claim.order_id, state: refunds_state_enum.completed, id: { not: claim.id } },
      select: { id: true },
    });
    const payload: ManualRefundDeliveryPayload = {
      version: 1,
      refund_id: claim.id,
      order_id: claim.order_id,
      organization_id,
      store_id: claim.store_id,
      user_id: RequestContextService.getUserId() ?? null,
      payout_channel: 'gateway',
      prior_refund_ids: prior.map((row) => row.id),
      ...(sale ? { returned_charge: sale } : {}),
    };
    const { id } = await tx.accounting_entry_failures.create({
      data: {
        organization_id,
        store_id: claim.store_id,
        handler_key: MANUAL_REFUND_DELIVERY_KEY,
        source_type: MANUAL_REFUND_DELIVERY_SOURCE,
        source_id: claim.id,
        event_payload: payload as unknown as Prisma.InputJsonValue,
        error_message: 'PENDING_DELIVERY: gateway refund accounting not yet posted',
      },
      select: { id: true },
    });
    return { id, payload, is_full_refund: order.state === 'refunded' };
  }

  private async recordDiscount(
    tx: Prisma.TransactionClient,
    claim: RefundClaim,
    cents: number,
  ): Promise<void> {
    await this.orderHistory?.record(tx, {
      orderId: claim.order_id,
      storeId: claim.store_id,
      type: 'refund_discounted',
      paymentId: claim.payment_id,
      amount: fromCents(cents).toString(),
      payload: { refund_id: claim.id, reason: claim.reason, later: false },
    });
  }

  /** El mismo aviso de `flow/refund`. Contabilidad entrega el asiento guardado. */
  private emitReturnedCharge(
    claim: RefundClaim,
    cash_cents: number,
    { id, payload, is_full_refund }: ReturnedChargeDelivery,
  ): void {
    const sale = payload.returned_charge;
    try {
      this.eventEmitter?.emit('refund.completed', {
        refund_id: claim.id,
        order_id: claim.order_id,
        organization_id: payload.organization_id,
        store_id: claim.store_id,
        amount: sale ? fromCents(toCents(sale.amount) - claim.withheld_cents) : fromCents(cash_cents),
        subtotal: sale?.subtotal,
        tax: sale?.tax_amount,
        tax_amount: sale?.tax_amount,
        tax_breakdown: sale?.tax_breakdown,
        shipping: sale?.shipping,
        ...(sale?.tip_amount ? { tip_amount: sale.tip_amount } : {}),
        is_full_refund,
        user_id: payload.user_id ?? undefined,
        refund_method: 'original_payment',
        effective_channel: 'gateway',
        accounting_delivery: 'manual_durable',
        delivery_id: id,
      });
    } catch (error) {
      this.logger.error(`Refund #${claim.id}: refund.completed failed: ${error}`);
    }
  }

  private async updateOrderAfterRefund(
    orderId: number,
    refund?: {
      id: number;
      payment_id: number | null;
      amount: Prisma.Decimal | number | string;
      state: refunds_state_enum;
      refund_transaction_id: string | null;
      reason?: string | null;
    },
    client: Prisma.TransactionClient | StorePrismaService = this.prisma,
  ) {
    const db = client as Prisma.TransactionClient;
    const order = await db.orders.findUnique({
      where: { id: orderId },
      include: {
        payments: true,
        refunds: { include: { refund_items: REFUND_ITEMS_NET_SELECT } },
        stores: { select: { organization_id: true } },
      },
    });

    if (!order) return;

    // QUI-1397 — lo que la persona eligió para el pedido. `null`: nadie eligió.
    const order_effect = order.refunds.find((row) => row.id === refund?.id)?.order_effect ?? null;

    // `refund_created` SIEMPRE que el carril de pasarela crea la fila de
    // `refunds`, en cualquier estado inicial (incluido `processing` cuando la
    // pasarela responde `pending`). Shape espejo de
    // `RefundFlowService.recordCancellationPendingRefunds`: el reembolso vuelve
    // por el riel original del pago (`refund_method: 'original_payment'`).
    if (refund) {
      await this.orderHistory?.record(db, {
        orderId,
        storeId: order.store_id,
        organizationId: (order as any).stores?.organization_id ?? undefined,
        type: 'refund_created',
        paymentId: refund.payment_id ?? null,
        amount: refund.amount?.toString() ?? null,
        payload: {
          reason: refund.reason ?? null,
          refund_id: refund.id,
          refund_method: 'original_payment',
          initial_state: refund.state,
          payout_channel: 'gateway',
          ...(order_effect ? { order_effect } : {}),
        },
      });
    }

    // Plan order-truth-and-invoice-tz — refund_resolved (shape espejo de
    // `RefundFlowService.resolveRefund`). Solo cuando la pasarela dejó el
    // reembolso en estado TERMINAL (`completed`/`failed`); un `processing`
    // (pasarela respondió `pending`) aún no está resuelto y no se registra.
    // Carril HTTP (`PaymentsService.refundPayment` ← controller): sin
    // `source` explícito, `record` resuelve 'http'/'system' por contexto.
    if (
      refund &&
      (refund.state === refunds_state_enum.completed ||
        refund.state === refunds_state_enum.failed)
    ) {
      await this.orderHistory?.record(db, {
        orderId,
        storeId: order.store_id,
        organizationId: (order as any).stores?.organization_id ?? undefined,
        type: 'refund_resolved',
        paymentId: refund.payment_id ?? null,
        amount: refund.amount.toString(),
        payload: {
          refund_id: refund.id,
          target_state: refund.state,
          payout_reference: refund.refund_transaction_id ?? null,
          payout_channel: 'gateway',
        },
      });
    }

    // Sin elegir, lo de siempre.
    const chosen = refund?.state === refunds_state_enum.completed ? order_effect : null;
    if (refund?.state === refunds_state_enum.completed) {
      // El pago devuelto entero se cierra, de contado o a crédito, como al cerrar a mano:
      // cancelar la venta después no lo devuelve otra vez y la factura no lo cuenta.
      if (isPaymentReturned(order, refund.payment_id)) {
        await db.payments.update({
          where: { id: refund.payment_id! },
          data: { state: 'refunded', updated_at: new Date() },
        });
      }
      // QUI-1361 — un crédito que todavía debe sigue activo: «Reembolsada» ya no
      // recibe abonos y su saldo quedaría sin forma de cobrarse.
      const abono = await creditAbonoRefund(db, order, refund);
      if (abono) {
        if (chosen) await addReturnedChargeToBalance(db, order, refund.id);
        return;
      }
    }

    // QUI-1361 — devolver lo abonado no saca de «Cancelada» a un crédito.
    const returnedAll = chosen
      ? chosen === 'discount' && (await leavesNothing(db, orderId, refund!.id))
      : moneyLeftInPaymentsCents(order) <= 0 &&
        order.refunds.some((r) => r.state === refunds_state_enum.completed && Number(r.amount) > 0);
    if (returnedAll && order.state !== 'refunded' &&
        !isCancelledCreditSale(order)) {
      const previousState = order.state;
      await db.orders.update({
        where: { id: orderId },
        data: {
          state: 'refunded',
          updated_at: new Date(),
        },
      });
      // Plan order-truth-and-invoice-tz (Step 6) — mismo criterio de
      // origen que `updateOrderStatus`: confirmación de pasarela.
      await this.orderHistory?.record(db, {
        orderId,
        storeId: order.store_id,
        organizationId: (order as any).stores?.organization_id ?? undefined,
        type: 'state_changed',
        fromState: previousState,
        toState: 'refunded',
      });
    } else if (refund?.state === refunds_state_enum.completed) {
      await addReturnedChargeToBalance(db, order, refund.id);
    }
  }

  private async generateOrderNumber(storeId: number): Promise<string> {
    const now = new Date();
    const year = now.getFullYear().toString().slice(-2);
    const month = (now.getMonth() + 1).toString().padStart(2, '0');
    const day = now.getDate().toString().padStart(2, '0');
    const prefix = `ORD${year}${month}${day}`;

    const lastOrder = await this.prisma.orders.findFirst({
      where: {
        store_id: storeId,
        order_number: { startsWith: prefix },
      },
      orderBy: { order_number: 'desc' },
    });

    let sequence = 1;
    if (lastOrder) {
      const lastSequence = parseInt(lastOrder.order_number.slice(-4));
      sequence = lastSequence + 1;
    }
    return `${prefix}${sequence.toString().padStart(4, '0')}`;
  }
}
