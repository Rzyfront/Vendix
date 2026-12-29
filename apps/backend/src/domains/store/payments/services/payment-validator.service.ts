import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { OrderValidationResult } from '../interfaces';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import {
  COMPLETED_REFUNDS_NET_SELECT,
  REFUND_ITEMS_NET_SELECT,
  isShippingOnlyRefund,
  isTipOnlyRefund,
  refundedOnCancelledLines,
} from '../../orders/shared/refund-cancelled-lines.util';
import { settledPaymentDecimal } from '../utils/payment-settled-amount.util';
import { routeUndeliveredAmount } from '../utils/route-undelivered-payment.util';

type TypedOrderValidationResult = OrderValidationResult & { errorCode?: string };

type MonetaryValue = Prisma.Decimal | number | string;
type OrderSettlementSnapshot = {
  grand_total: MonetaryValue | null | undefined;
  /** Tells a tip refund from a returned charge (`returnedCharges`). */
  tip_amount?: MonetaryValue | null;
  payments?: ReadonlyArray<{
    /** Links each refund to its charge (`returnedCharges`). */
    id?: number;
    state: string;
    amount: MonetaryValue;
    /** QUI-576: retención sufrida que saldó el pago (0 si no hubo).
     * Obligatorio: todo `select` de pagos que alimente el saldo lo trae, así
     * el compilador señala al consumidor que lo olvide. */
    withheld_amount: MonetaryValue;
    gateway_response?: unknown;
  }>;
  refunds?: ReadonlyArray<{
    state: string;
    amount: MonetaryValue;
    payment_id?: number | null;
    subtotal_refund?: MonetaryValue | null;
    tax_refund?: MonetaryValue | null;
    shipping_refund?: MonetaryValue | null;
    /** QUI-1397 — what the person chose, and how much of it left `grand_total`. */
    order_effect?: string | null;
    order_discount_amount?: MonetaryValue | null;
    /** Optional: tells the refunds that already lowered `grand_total`. */
    refund_items?: Parameters<typeof refundedOnCancelledLines>[0][number]['refund_items'];
  }>;
};

function isSettledPayment(payment: { state: string }): boolean {
  return ['succeeded', 'captured', 'partially_refunded', 'refunded'].includes(payment.state);
}

/** Shared, exact-money settlement check for POS and the locked order-pay path.
 *
 * Step 2 (CP-REFUND-FLOW-REDESIGN): `partially_refunded`/`refunded` face
 * values count as settled — the `amount` column keeps the money that
 * arrived. How much of it still pays the sale is `getPaidTowardSale`. Dropping refunded-state legs from this
 * sum is what let a refunded order look unpaid and accept a re-charge.
 */
export function getSettledOrderAmount(
  order: Pick<OrderSettlementSnapshot, 'payments'>,
): Prisma.Decimal {
  return (order.payments ?? [])
    .filter(isSettledPayment)
    // QUI-576: un cobro POS a un agente retenedor recauda el neto y su
    // retención sufrida salda el resto: cuenta `amount + withheld_amount`.
    .reduce(
      (sum, payment) => sum.plus(settledPaymentDecimal(payment)),
      new Prisma.Decimal(0),
    );
}

/** Step 2 (CP-REFUND-FLOW-REDESIGN) — fiscal-aware refund discount. Only
 * `completed` refunds count: they are the money that actually left the
 * store. Pending/failed rows never moved money and must not reduce the
 * owed total. Absent `refunds` (callers that do not include the relation)
 * discounts zero — which preserves the pre-step-2 verdict ONLY for orders
 * without completed refunds; for refunded legs the discount IS the
 * intended step-2 fix (see the payOrder invariant in order-flow.service).
 */
export function getCompletedRefundAmount(
  order: Pick<OrderSettlementSnapshot, 'refunds'>,
): Prisma.Decimal {
  return (order.refunds ?? [])
    .filter((refund) => refund.state === 'completed')
    .reduce(
      (sum, refund) => sum.plus(refund.amount),
      new Prisma.Decimal(0),
    );
}

/**
 * QUI-1360 — money of completed refunds that already left `grand_total` (lines
 * cancelled before delivery and, since QUI-1397, money given back as a discount),
 * so it no longer pays the rest of the sale. Zero when the caller does not load `refund_items`.
 */
export function refundedBeforeDelivery(refunds: OrderSettlementSnapshot['refunds']): {
  refunded: Prisma.Decimal;
  /** Rounding between the refund and the new total. */
  tolerance: number;
} {
  const refunded = refundedOnCancelledLines(
    (refunds ?? []).filter((refund) => refund.state === 'completed'),
  ).amount;
  return { refunded, tolerance: refunded.gt(0) ? 0.05 : 0 };
}

/**
 * Money given back without its products, per charge: the sale still costs the
 * same and that charge no longer pays that part. Shipping, tip, returned
 * products and money that left no charge still counted here (a voided one, the
 * change of a route) take nothing. Empty when the caller does not load the
 * payment `id`, the refund `payment_id` or the order `tip_amount`: without them
 * a returned charge cannot be told from a returned tip.
 *
 * What became a discount is not here: it already left the total
 * (`refundedBeforeDelivery`). `withDiscounts` = everything the charge gave back.
 */
export function returnedCharges(
  order: Pick<OrderSettlementSnapshot, 'payments' | 'refunds' | 'tip_amount'>,
  { withDiscounts = false }: { withDiscounts?: boolean } = {},
): Map<number, Prisma.Decimal> {
  const returned = new Map<number, Prisma.Decimal>();
  if (order.tip_amount === undefined) return returned;
  const charges = new Set(
    (order.payments ?? []).filter(isSettledPayment).map((payment) => payment.id),
  );
  for (const refund of order.refunds ?? []) {
    const { payment_id } = refund;
    if (refund.state !== 'completed' || refund.refund_items?.length) continue;
    if (payment_id == null || !charges.has(payment_id)) continue;
    if (isShippingOnlyRefund(refund) || isTipOnlyRefund(refund, order.tip_amount)) continue;
    const amount = new Prisma.Decimal(refund.amount)
      .minus(withDiscounts ? 0 : (refund.order_discount_amount ?? 0));
    if (amount.lte(0)) continue;
    returned.set(payment_id, (returned.get(payment_id) ?? new Prisma.Decimal(0)).plus(amount));
  }
  return returned;
}

/** Total of `returnedCharges`. */
export function getReturnedChargesAmount(
  order: Pick<OrderSettlementSnapshot, 'payments' | 'refunds' | 'tip_amount'>,
): Prisma.Decimal {
  return [...returnedCharges(order).values()].reduce(
    (sum, amount) => sum.plus(amount),
    new Prisma.Decimal(0),
  );
}

/**
 * The one rule for how much of the money received pays the sale as it is today;
 * what is owed is `grand_total` minus this. Out go the money of lines that left
 * before delivery (the total already went down) and the returned charges. The
 * refund of delivered products changes nothing: goods and money both went back,
 * so it neither pays nor forgives another charge that was voided.
 */
export function getPaidTowardSale(
  order: Pick<OrderSettlementSnapshot, 'payments' | 'refunds' | 'tip_amount'>,
): Prisma.Decimal {
  return getSettledOrderAmount(order)
    .minus(refundedBeforeDelivery(order.refunds).refunded)
    .minus(getReturnedChargesAmount(order));
}

/**
 * QUI-1397 — part of the returned charges the customer already paid again (or never
 * owed, a table paid twice). `already_out`: refunds that already lowered the total.
 */
export function chargedAgainAmount(
  order: Pick<OrderSettlementSnapshot, 'payments' | 'refunds' | 'tip_amount'>,
  sale: { grand_total: number; paid_total: number; already_out: number },
): number {
  const returned = getReturnedChargesAmount(order);
  if (returned.lte(0)) return 0;
  const kept = new Prisma.Decimal(sale.paid_total).minus(sale.already_out).minus(returned);
  const owed = Prisma.Decimal.max(new Prisma.Decimal(sale.grand_total).minus(kept), 0);
  return Prisma.Decimal.max(returned.minus(owed), 0).toDecimalPlaces(2).toNumber();
}

/** What already takes part of the total: the money that pays it and the charges in progress. */
export function getCommittedAmount(
  order: Pick<OrderSettlementSnapshot, 'payments' | 'refunds' | 'tip_amount'>,
): Prisma.Decimal {
  return (order.payments ?? [])
    .filter((payment) => payment.state === 'pending' || payment.state === 'authorized')
    .reduce(
      (sum, payment) => sum.plus(settledPaymentDecimal(payment)),
      getPaidTowardSale(order),
    );
}

/**
 * What a route forgave because it was not delivered (`balance_adjusted`) and is
 * still out of `owed`, the balance of the sale before that. `grand_total` never
 * went down, so only the event tells it from a stored balance that merely fell
 * behind a total that grew. Never more than the gap with the stored balance: when
 * that one already owes the money again, nothing is forgiven twice. Credit sales
 * keep their own debt.
 */
export async function forgivenByRoute(
  client: Pick<Prisma.TransactionClient, 'order_events'>,
  order: Pick<OrderSettlementSnapshot, 'payments' | 'refunds' | 'tip_amount'> & {
    id: number;
    payment_form?: string | null;
    remaining_balance?: MonetaryValue | null;
  },
  owed: Prisma.Decimal,
): Promise<Prisma.Decimal> {
  const none = new Prisma.Decimal(0);
  if (order.payment_form === '2' || owed.lte(0)) return none;
  const events = await client.order_events.findMany({
    where: { order_id: order.id, event_type: 'balance_adjusted' },
    select: { amount: true },
  });
  const writtenOff = events.reduce((sum, event) => sum.plus(event.amount ?? 0), none);
  const onRecord = Prisma.Decimal.max(
    order.remaining_balance ?? 0,
    Prisma.Decimal.min(getReturnedChargesAmount(order), owed),
  );
  return Prisma.Decimal.max(Prisma.Decimal.min(writtenOff, owed.minus(onRecord)), 0);
}

/** `paid`: only when the caller counts money that is not in `payments` yet. */
export function isOrderFullyPaid(
  order: OrderSettlementSnapshot,
  paid = getPaidTowardSale(order),
): boolean {
  const { tolerance } = refundedBeforeDelivery(order.refunds);
  const owed = new Prisma.Decimal(order.grand_total ?? 0)
    .minus(routeUndeliveredAmount(order.payments));
  return paid.gte(owed.minus(tolerance));
}

@Injectable()
export class PaymentValidatorService {
  constructor(private prisma: StorePrismaService) {}

  async validateOrder(
    orderId: number,
    storeId: number,
  ): Promise<TypedOrderValidationResult> {
    try {
      const order = await this.prisma.orders.findUnique({
        where: { id: orderId },
        include: {
          stores: true,
          order_items: {
            include: {
              products: true,
              product_variants: true,
            },
          },
          payments: {
            orderBy: { created_at: 'desc' },
          },
          // `isOrderFullyPaid` needs them to know what each charge still pays.
          refunds: {
            where: { state: 'completed' },
            include: { refund_items: REFUND_ITEMS_NET_SELECT },
          },
        },
      });

      if (!order) {
        return {
          valid: false,
          errors: ['Order not found'],
        };
      }

      if (order.store_id !== storeId) {
        return {
          valid: false,
          errors: ['Order does not belong to this store'],
        };
      }

      const errors: string[] = [];
      const warnings: string[] = [];

      if (order.state === 'cancelled') {
        errors.push('Cannot process payment for cancelled order');
      }

      if (order.state === 'refunded') {
        errors.push('Order has already been refunded');
      }

      if (order.state === 'finished') {
        warnings.push('Order is already finished');
      }

      const alreadyPaid = isOrderFullyPaid(order);

      if (alreadyPaid) {
        errors.push('Order is already fully paid');
      }

      if (order.order_items.length === 0) {
        errors.push('Order has no items');
      }

      for (const item of order.order_items) {
        if (item.quantity <= 0) {
          errors.push(`Invalid quantity for product ${item.product_name}`);
        }
      }

      return {
        valid: errors.length === 0,
        order,
        errors: errors.length > 0 ? errors : undefined,
        warnings: warnings.length > 0 ? warnings : undefined,
        ...(alreadyPaid && {
          errorCode: ErrorCodes.ORD_PAY_ALREADY_PAID_001.code,
        }),
      };
    } catch (error) {
      return {
        valid: false,
        errors: ['Error validating order: ' + error.message],
      };
    }
  }

  async validatePaymentMethod(
    storePaymentMethodId: number,
    storeId: number,
  ): Promise<boolean> {
    try {
      const paymentMethod = await this.prisma.store_payment_methods.findFirst({
        where: {
          id: storePaymentMethodId,
          store_id: storeId,
          state: 'enabled',
        },
        include: {
          system_payment_method: true,
        },
      });

      if (!paymentMethod) {
        return false;
      }

      // Also validate that the system payment method is active
      if (!paymentMethod.system_payment_method.is_active) {
        return false;
      }

      // QUI-1406: Addi charges only in its own page (`AddiPaymentsService`).
      if (paymentMethod.system_payment_method.type === 'addi') {
        return false;
      }

      return true;
    } catch (error) {
      return false;
    }
  }

  async validatePaymentAmount(
    amount: number,
    orderId: number,
    excludedPaymentId?: number,
    /** Checks again inside the transaction that holds the order lock. */
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    const client = (tx ?? this.prisma) as Prisma.TransactionClient;
    try {
      const order = await client.orders.findUnique({
        where: { id: orderId },
        include: {
          payments: {
            where: {
              ...(excludedPaymentId ? { id: { not: excludedPaymentId } } : {}),
              state: {
                in: [
                  'succeeded', 'captured', 'partially_refunded', 'refunded',
                  'pending', 'authorized',
                ],
              },
            },
          },
          refunds: COMPLETED_REFUNDS_NET_SELECT,
        },
      });

      if (!order) {
        return false;
      }

      const owed = new Prisma.Decimal(order.grand_total).minus(getPaidTowardSale(order));
      const remainingAmount = new Prisma.Decimal(order.grand_total)
        .minus(getCommittedAmount(order))
        .minus(await forgivenByRoute(client, order, owed))
        .toNumber();

      return amount > 0 && amount <= remainingAmount;
    } catch (error) {
      // Inside a transaction the failure is the caller's (it may have to retry).
      if (tx) throw error;
      return false;
    }
  }

  async validateCurrency(currency: string, storeId: number): Promise<boolean> {
    try {
      const store = await this.prisma.stores.findUnique({
        where: { id: storeId },
      });

      if (!store) {
        return false;
      }

      return currency.length >= 3 && currency.length <= 10;
    } catch (error) {
      return false;
    }
  }

  async validateCustomer(
    customerId: number,
    storeId: number,
  ): Promise<boolean> {
    try {
      const customer = await this.prisma.users.findFirst({
        where: {
          id: customerId,
          organization_id: storeId,
        },
      });

      return !!customer;
    } catch (error) {
      return false;
    }
  }
}
