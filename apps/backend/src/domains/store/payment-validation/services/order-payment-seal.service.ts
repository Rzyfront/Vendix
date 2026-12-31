import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { computeOrderPendingBalance, PENDING_BALANCE_VOID_STATES } from '../../orders/shared/pending-balance.util';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../orders/shared/refund-cancelled-lines.util';
import { formatPaymentRef, MatchablePayment } from '../payment-validation.types';
import { PaymentMatchingService, ReceiptAlert } from './payment-matching.service';
import { paymentLaneSql, paymentSourceSql } from './payment-source.sql';

/** QUI-1520 — sello de Vendix de una orden. Sin sello, la orden no sale en la respuesta. */
export interface OrderPaymentSeal {
  order_id: number;
  /** `validated`: pagada y validada sola. `possible_fraud`: el comprobante de un pago por verificar tiene una alerta. */
  status: 'validated' | 'possible_fraud';
  /** Pago al que lleva el sello. */
  payment_ref: string;
  /** 0-100; null sin un aviso del banco con el cual puntuarlo, o si el puntaje no contó la alerta. */
  score: number | null;
  /** Por qué se duda del comprobante; null en el sello verde. */
  alert: ReceiptAlert | null;
  validated_at: string | null;
}

const COLLECTED_STATES = ['succeeded', 'captured', 'partially_refunded'];
const AMOUNT_EPSILON = 0.005;

type SourceRow = {
  source_id: number;
  order_id: number;
  amount: unknown;
  registered_at: Date | string;
  lane: string | null;
  customer_name: string | null;
  bank_account_id: number | null;
  receipt_uploaded_at: Date | null;
  receipt_s3_key: string | null;
  validation_state: string;
  validated_at: Date | string | null;
};

const ORDER_SELECT = {
  id: true,
  state: true,
  grand_total: true,
  tip_amount: true,
  remaining_balance: true,
  payment_form: true,
  payments: {
    select: {
      id: true,
      state: true,
      transaction_id: true,
      amount: true,
      withheld_amount: true,
      store_payment_method: {
        select: { system_payment_method: { select: { processing_mode: true, type: true } } },
      },
    },
  },
  refunds: COMPLETED_REFUNDS_NET_SELECT,
} as const;

/** Solo lee lo que la validación ya decidió: no valida, no puntúa distinto ni escribe. */
@Injectable()
export class OrderPaymentSealService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly matching: PaymentMatchingService,
  ) {}

  async ofOrders(orderIds: number[]): Promise<OrderPaymentSeal[]> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const ids = [...new Set(orderIds)];
    if (!ids.length) return [];

    // Sin la validación automática encendida las órdenes se ven como siempre.
    const settings = await this.matching.getSettings();
    if (!settings.enabled || settings.mode !== 'auto' || !settings.auto_enabled_at) return [];

    const rows = (await this.prisma.withoutScope().$queryRaw(
      Prisma.sql`${paymentSourceSql(storeId)}
        SELECT u.source_id, u.order_id, u.amount, u.registered_at, ${paymentLaneSql} AS lane, u.customer_name, u.bank_account_id,
               u.receipt_uploaded_at, u.receipt_s3_key, u.validation_state, u.validated_at
          FROM u
         WHERE u.source_type = 'order_payment' AND u.order_id IN (${Prisma.join(ids)})
           AND (u.validation_state = 'pending' OR (u.validation_state = 'validated' AND u.validation_source = 'assistant'))
         ORDER BY u.source_id ASC`,
    )) as SourceRow[];
    if (!rows.length) return [];

    const orders = await this.prisma.orders.findMany({
      where: {
        id: { in: [...new Set(rows.map((row) => Number(row.order_id)))] },
        store_id: storeId,
        state: { notIn: [...PENDING_BALANCE_VOID_STATES] },
      },
      select: ORDER_SELECT,
    });
    const live = new Set(orders.map((order) => order.id));
    const seals = await this.fraudSeals(
      rows.filter((row) => row.validation_state === 'pending' && live.has(Number(row.order_id))),
      settings.ai_enabled,
    );

    for (const order of orders) {
      if (seals.has(order.id)) continue;
      const validated = rows.filter((row) => row.validation_state === 'validated' && Number(row.order_id) === order.id);
      if (!validated.length || !this.fullyValidated(order, validated)) continue;
      const last = validated[validated.length - 1];
      seals.set(order.id, {
        order_id: order.id,
        status: 'validated',
        payment_ref: this.refOf(last),
        score: null,
        alert: null,
        validated_at: last.validated_at ? new Date(last.validated_at).toISOString() : null,
      });
    }
    return [...seals.values()];
  }

  /** Pagos por verificar con alerta en el comprobante, con el puntaje del mismo cruce que muestra Pagos. */
  private async fraudSeals(pending: SourceRow[], aiEnabled: boolean): Promise<Map<number, OrderPaymentSeal>> {
    const seals = new Map<number, OrderPaymentSeal>();
    if (!pending.length) return seals;
    const payments = pending.map((row) => ({ order_id: Number(row.order_id), payment: this.toMatchable(row) }));
    const alerts = await this.matching.receiptAlerts(payments.map(({ payment }) => payment));
    const suspects = payments.filter(({ payment }) => alerts.has(payment.ref));
    if (!suspects.length) return seals;
    const matches = await this.matching.summarize(suspects.map(({ payment }) => payment));
    for (const { order_id, payment } of suspects) {
      if (seals.has(order_id)) continue;
      const alert = alerts.get(payment.ref) ?? null;
      // Con la IA apagada el puntaje no resta la alteración: podría decir «100/100».
      const unweighted = alert === 'altered' && !aiEnabled;
      seals.set(order_id, {
        order_id,
        status: 'possible_fraud',
        payment_ref: payment.ref,
        score: unweighted ? null : (matches.get(payment.ref)?.score ?? null),
        alert,
        validated_at: null,
      });
    }
    return seals;
  }

  /**
   * El sello habla de TODO el pago: no debe nada y lo que validó Vendix cubre el
   * total. Una parte en efectivo, o validada a mano, deja la orden como siempre.
   */
  private fullyValidated(
    order: Parameters<typeof computeOrderPendingBalance>[0] & {
      payments: Array<{ id: number; state: string | null; amount: unknown; withheld_amount: unknown }>;
    },
    validated: SourceRow[],
  ): boolean {
    const ids = new Set(validated.map((row) => Number(row.source_id)));
    const collected = order.payments.filter((payment) => COLLECTED_STATES.includes(String(payment.state)));
    if (!collected.length || !collected.every((payment) => ids.has(Number(payment.id)))) return false;
    const covered = collected.reduce(
      (sum, payment) => sum + Number(payment.amount) + Number(payment.withheld_amount ?? 0),
      0,
    );
    return covered + AMOUNT_EPSILON >= Number(order.grand_total) && computeOrderPendingBalance(order) <= 0;
  }

  private refOf(row: SourceRow): string {
    return formatPaymentRef({ source_type: 'order_payment', source_id: Number(row.source_id) });
  }

  private toMatchable(row: SourceRow): MatchablePayment {
    return {
      ref: this.refOf(row),
      source_type: 'order_payment',
      source_id: Number(row.source_id),
      amount: Number(row.amount),
      registered_at: new Date(row.registered_at),
      channel: row.lane ?? null,
      customer_name: row.customer_name ?? null,
      bank_account_id: row.bank_account_id != null ? Number(row.bank_account_id) : null,
      resubmitted_at: row.receipt_uploaded_at ?? null,
      receipt_key: row.receipt_s3_key ?? null,
    };
  }
}
