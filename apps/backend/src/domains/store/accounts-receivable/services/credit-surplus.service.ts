import { Injectable, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { MovementsService } from '../../cash-registers/movements/movements.service';
import { SessionsService } from '../../cash-registers/sessions/sessions.service';
import { lockOrderLifecycle } from '../../orders/order-flow/order-lifecycle-lock.util';
import {
  CREDIT_SURPLUS_RESOLVED_EVENT,
  creditPendingSurplus,
  CreditSurplusResolvedEvent,
  creditUnappliedAmount,
  fromCents,
  isCreditOnlineMoney,
  isLateUnappliedPayment,
  pendingCreditOnlineCents,
  readSurplusResolutions,
  SURPLUS_ABONO_REFERENCE,
  SURPLUS_RESOLUTIONS_KEY,
  SurplusResolution,
  toCents,
} from '../../payments/utils/credit-payment-legs.util';
import {
  OPEN_GATEWAY_REFUND_STATES,
  paymentFullyReturned,
  RETURNED_PAYMENT_REFUND_SELECT,
} from '../../payments/utils/gateway-refund-claim.util';
import { AccountsReceivableService } from '../accounts-receivable.service';
import { ApplySurplusDto, ReturnSurplusDto } from '../dto/resolve-surplus.dto';

/** Estados en los que el dinero del pago sigue en la tienda. */
const HELD_STATES = ['succeeded', 'captured', 'partially_refunded', 'cancelled'];
const OWING = ['open', 'partial', 'overdue'];

const ORDER_SELECT = {
  id: true,
  order_number: true,
  store_id: true,
  customer_id: true,
  payment_form: true,
  stores: { select: { organization_id: true } },
} as const;

/**
 * QUI-1360 — Como cajero, quiero devolverle al cliente lo que pagó de más en
 * línea, o abonarlo a lo que me debe, para que ese dinero no quede perdido
 * «Por conciliar».
 *
 * El sobrante ya está en los libros como saldo a favor del cliente (2805). Lo
 * que se hace con él queda en el mismo pago (`surplus_resolutions`), bajo el
 * bloqueo de su orden: dos clics o dos personas a la vez lo usan una sola vez.
 */
@Injectable()
export class CreditSurplusService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly event_emitter: EventEmitter2,
    private readonly receivables: AccountsReceivableService,
    private readonly movements: MovementsService,
    private readonly sessions: SessionsService,
  ) {}

  /** Cuánto falta por resolver y a qué ventas del cliente se puede abonar. */
  async getOptions(payment_id: number) {
    const payment = await this.findPayment(payment_id);
    const surplus = this.pendingOf(payment);
    const pending =
      surplus > 0 && (await this.wasFullyReturned(this.prisma, payment)) ? 0 : surplus;
    // Se avisa al abrir, no después de elegir y confirmar.
    if (pending > 0 && (await this.hasOpenRefund(this.prisma, payment_id, payment.orders.id))) {
      throw new VendixHttpException(ErrorCodes.PAY_SURPLUS_BLOCKED_001);
    }
    return {
      payment_id,
      pending_amount: pending,
      receivables: pending > 0 ? await this.targetsOf(payment.orders) : [],
    };
  }

  /** Devuelve al cliente todo lo que falta por conciliar, en efectivo o por transferencia. */
  async returnToCustomer(payment_id: number, dto: ReturnSurplusDto, user_id: number) {
    const { orders: order } = await this.findPayment(payment_id);
    // La transferencia no sale de la caja: como en un reembolso, no la exige.
    if (dto.method === 'cash') await this.sessions.assertSessionForSales(user_id);
    return this.resolve(payment_id, order, [], user_id, async (tx, _payment, pending) => {
      if (toCents(dto.amount) !== toCents(pending)) {
        throw new VendixHttpException(ErrorCodes.PAY_SURPLUS_CHANGED_001, undefined, {
          pending_amount: pending,
        });
      }
      const reference = dto.reference?.trim() || undefined;
      await this.movements.recordModuleCashMovement(tx, {
        store_id: order.store_id,
        user_id,
        direction: 'out',
        amount: pending,
        payment_method: dto.method,
        source_type: 'credit_surplus',
        source_id: payment_id,
        reference: `Sobrante pago en línea #${payment_id}`,
        notes: `Devolución del sobrante de la orden ${order.order_number}`,
      });
      return { kind: 'returned', amount: pending, method: dto.method, ...(reference ? { reference } : {}) };
    });
  }

  /** Abona el sobrante a una venta a crédito del mismo cliente, hasta donde deba. */
  async applyToReceivable(payment_id: number, dto: ApplySurplusDto, user_id: number) {
    const { orders: order } = await this.findPayment(payment_id);
    const target = (await this.targetsOf(order)).find(
      (row) => row.accounts_receivable_id === dto.accounts_receivable_id,
    );
    if (!target) throw new VendixHttpException(ErrorCodes.PAY_SURPLUS_TARGET_001);
    let settled = false;
    const result = await this.resolve(
      payment_id,
      order,
      [target.order_id],
      user_id,
      async (tx, _payment, pending) => {
        const ar = await tx.accounts_receivable.findFirst({
          where: { id: target.accounts_receivable_id, store_id: order.store_id },
        });
        if (!ar || !OWING.includes(ar.status)) {
          throw new VendixHttpException(ErrorCodes.PAY_SURPLUS_TARGET_001);
        }
        const available = this.availableCents(
          ar,
          await this.reservingPayments(tx, [target.order_id]),
        );
        const amount = fromCents(Math.min(toCents(pending), available));
        if (amount <= 0) throw new VendixHttpException(ErrorCodes.PAY_SURPLUS_TARGET_001);
        if (toCents(dto.amount) !== toCents(amount)) {
          throw new VendixHttpException(ErrorCodes.PAY_SURPLUS_CHANGED_001, undefined, { amount });
        }
        const abono = await this.receivables.registerPaymentInTx(
          tx,
          ar,
          {
            amount,
            already_received: true,
            reference: `${SURPLUS_ABONO_REFERENCE}${payment_id}`,
          },
          user_id,
        );
        settled = abono.ar.status === 'paid';
        return {
          kind: 'applied',
          amount,
          ar_payment_id: abono.payment.id,
          order_id: target.order_id,
          order_number: target.order_number,
        };
      },
    );
    if (settled) await this.receivables.emitCreditCompleted(order.store_id, target.order_id);
    return result;
  }

  private async resolve(
    payment_id: number,
    order: Awaited<ReturnType<CreditSurplusService['findPayment']>>['orders'],
    other_order_ids: number[],
    user_id: number,
    run: (
      tx: Prisma.TransactionClient,
      payment: { gateway_response: unknown },
      pending: number,
    ) => Promise<Omit<SurplusResolution, 'at' | 'user_id'>>,
  ) {
    const { event, pending_amount } = await this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        // Siempre en el mismo orden: dos traslados cruzados no se bloquean.
        const order_ids = [...new Set([order.id, ...other_order_ids])].sort((a, b) => a - b);
        for (const id of order_ids) await lockOrderLifecycle(tx, id, order.store_id);
        const payment = await tx.payments.findFirst({
          where: { id: payment_id, order_id: order.id },
          select: {
            id: true,
            state: true,
            amount: true,
            gateway_response: true,
            store_payment_method_id: true,
          },
        });
        const pending = payment ? this.pendingOf({ ...payment, orders: order }) : 0;
        if (!payment || pending <= 0) {
          throw new VendixHttpException(ErrorCodes.PAY_SURPLUS_NOT_FOUND_001);
        }
        if (
          (await this.hasOpenRefund(tx, payment_id, order.id)) ||
          (await this.wasFullyReturned(tx, payment))
        ) {
          throw new VendixHttpException(ErrorCodes.PAY_SURPLUS_BLOCKED_001);
        }

        const resolution: SurplusResolution = {
          ...(await run(tx, payment, pending)),
          at: new Date().toISOString(),
          user_id,
        };
        const response = (payment.gateway_response ?? {}) as Prisma.InputJsonObject;
        await tx.payments.update({
          where: { id: payment_id },
          data: {
            gateway_response: {
              ...response,
              // Un pago tardío de mesa guardado antes no decía cuánto se aplicó.
              applied_amount: response.applied_amount ?? 0,
              [SURPLUS_RESOLUTIONS_KEY]: [...readSurplusResolutions(payment), resolution],
            } as unknown as Prisma.InputJsonObject,
            updated_at: new Date(),
          },
        });
        const event: CreditSurplusResolvedEvent = {
          store_id: order.store_id,
          organization_id: order.stores?.organization_id ?? null,
          order_id: order.id,
          order_number: order.order_number ?? null,
          payment_id,
          store_payment_method_id: payment.store_payment_method_id ?? null,
          customer_id: order.customer_id ?? null,
          user_id,
          surplus_amount: creditUnappliedAmount(payment),
          resolution,
        };
        return {
          event,
          pending_amount: fromCents(toCents(pending) - toCents(resolution.amount)),
        };
      },
    );
    this.event_emitter.emit(CREDIT_SURPLUS_RESOLVED_EVENT, event);
    return { payment_id, resolution: event.resolution, pending_amount };
  }

  private async findPayment(payment_id: number) {
    const payment = await this.prisma.payments.findFirst({
      where: { id: payment_id },
      select: {
        id: true,
        state: true,
        amount: true,
        gateway_response: true,
        orders: { select: ORDER_SELECT },
      },
    });
    if (!payment) throw new NotFoundException(`Pago #${payment_id} no encontrado`);
    return payment;
  }

  /** Una devolución en curso puede llevarse también el sobrante de este pago. */
  private async hasOpenRefund(
    client: Prisma.TransactionClient | StorePrismaService,
    payment_id: number,
    order_id: number,
  ): Promise<boolean> {
    const open = await (client as Prisma.TransactionClient).refunds.findFirst({
      where: {
        order_id,
        state: { in: OPEN_GATEWAY_REFUND_STATES },
        OR: [
          { payment_id },
          { payment_id: null, ar_payment_id: null, refund_method: 'original_payment' },
        ],
      },
      select: { id: true },
    });
    return !!open;
  }

  /** Ese dinero ya volvió al cliente con el pago completo: no puede salir otra vez. */
  private async wasFullyReturned(
    client: Prisma.TransactionClient | StorePrismaService,
    payment: { id: number; amount: unknown; gateway_response: unknown },
  ): Promise<boolean> {
    const refunds = await (client as Prisma.TransactionClient).refunds.findMany({
      where: { payment_id: payment.id, state: 'completed' },
      select: RETURNED_PAYMENT_REFUND_SELECT,
    });
    return paymentFullyReturned(payment, refunds);
  }

  /** De contado el dinero de más tiene su propio camino: cancelar lo devuelve. */
  private pendingOf(payment: {
    state: string;
    amount: unknown;
    gateway_response: unknown;
    orders: { payment_form: string | null };
  }): number {
    return payment.orders.payment_form === '2' &&
      HELD_STATES.includes(payment.state) &&
      (isCreditOnlineMoney(payment) || isLateUnappliedPayment(payment))
      ? creditPendingSurplus(payment)
      : 0;
  }

  /** Ventas a crédito que deben: la del pago primero, y las demás del cliente. */
  private async targetsOf(order: { id: number; store_id: number; customer_id: number | null }) {
    const receivables = await this.prisma.accounts_receivable.findMany({
      where: {
        store_id: order.store_id,
        source_type: { in: ['credit_sale', 'order'] },
        status: { in: OWING },
        balance: { gt: 0 },
        OR: [
          { source_id: order.id },
          ...(order.customer_id ? [{ customer_id: order.customer_id }] : []),
        ],
      },
      orderBy: [{ due_date: 'asc' }, { id: 'asc' }],
      select: { id: true, store_id: true, source_id: true, balance: true },
      take: 100,
    });
    const ids = receivables.flatMap((row) => row.source_id ?? []);
    const orders = await this.prisma.orders.findMany({
      where: { id: { in: ids }, state: { notIn: ['cancelled', 'refunded'] } },
      select: { id: true, order_number: true },
    });
    const reserved = await this.reservingPayments(this.prisma, orders.map((row) => row.id));
    const rows: Array<{
      accounts_receivable_id: number;
      order_id: number;
      order_number: string | null;
      balance: number;
      same_order: boolean;
    }> = [];
    for (const row of receivables) {
      const target = orders.find((item) => item.id === row.source_id);
      if (!target) continue;
      const available = this.availableCents(
        row,
        reserved.filter((payment) => payment.order_id === target.id),
      );
      if (available <= 0) continue;
      rows.push({
        accounts_receivable_id: row.id,
        order_id: target.id,
        order_number: target.order_number,
        balance: fromCents(available),
        same_order: target.id === order.id,
      });
    }
    return rows.sort((a, b) => Number(b.same_order) - Number(a.same_order));
  }

  /** Pagos en línea sin confirmar: apartan parte de lo que debe su venta. */
  private reservingPayments(
    client: Prisma.TransactionClient | StorePrismaService,
    order_ids: number[],
  ) {
    return (client as Prisma.TransactionClient).payments.findMany({
      where: { order_id: { in: order_ids }, state: { in: ['pending', 'authorized'] } },
      select: { order_id: true, state: true, amount: true, gateway_response: true },
    });
  }

  /** Lo que la venta debe, sin lo apartado por sus pagos en línea sin confirmar. */
  private availableCents(
    ar: { balance: unknown },
    payments: Parameters<typeof pendingCreditOnlineCents>[0],
  ): number {
    return Math.max(toCents(ar.balance) - pendingCreditOnlineCents(payments), 0);
  }
}
