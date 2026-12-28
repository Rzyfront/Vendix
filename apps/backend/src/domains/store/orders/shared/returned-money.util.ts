import { Prisma } from '@prisma/client';
import { buildTaxBreakdown } from '@common/interfaces/tax-breakdown.interface';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { REFUND_TIP_KEY } from '../../accounting/auto-entries/manual-refund-accounting.util';
import {
  type OrderInvoiceLineSource,
  projectOrderInvoiceLines,
  settleLineGross,
} from '../../invoicing/utils/order-invoice-lines.util';
import {
  getPaidTowardSale,
  returnedCharges,
} from '../../payments/services/payment-validator.service';
import {
  creditUnappliedAmount,
  fromCents,
  toCents,
} from '../../payments/utils/credit-payment-legs.util';
import { forgiveCreditDebt } from '../../payments/utils/order-balance-sync.util';
import {
  type Cents,
  DISCOUNTED_TAXES_KEY,
  type DiscountedTax,
  RETURNED_CHARGE_KEY,
  type ReturnedChargeSale,
  UNTYPED,
  centsOfParts,
  partsOf,
  plus,
  readReturnedCharge,
  slice,
  total,
} from '../../payments/utils/returned-charge-parts.util';
import { distributeAmount } from '../../taxes/utils/order-discount-tax.util';
import { resolveOrderLineTaxTotal } from '../../taxes/utils/final-price.util';
import { COMPLETED_REFUNDS_NET_SELECT } from './refund-cancelled-lines.util';

/**
 * QUI-1397 — qué pasa con el pedido cuando se devuelve dinero sin que vuelva el
 * producto. La persona lo elige en cada devolución; sin elegir (integraciones,
 * versiones anteriores) queda debiendo, como siempre.
 *
 * Toda devolución se completa como deuda (`addReturnedChargeToBalance` y
 * `settleReturnedCharge`). Si es descuento, `forgiveReturnedMoney` baja el valor del
 * pedido en la misma transacción. Marcarla después usa ese mismo paso.
 */
export const ORDER_EFFECTS = ['owed', 'discount'] as const;
export type OrderEffect = (typeof ORDER_EFFECTS)[number];

interface DiscountLine extends OrderInvoiceLineSource {
  id: number;
  unit_price: unknown;
  refunded_amount?: unknown;
  order_item_taxes: Array<
    NonNullable<OrderInvoiceLineSource['order_item_taxes']>[number] & { id: number }
  > | null;
}

export interface DiscountPlan {
  lines: Array<{
    id: number;
    discount_amount: number;
    tax_amount_item: number | null | undefined;
    taxes: Array<{ id: number; tax_amount: number }>;
  }>;
  /** Cambio de `orders.tax_amount` y `orders.discount_amount`. */
  tax_change: number;
  discount_change: number;
  /** Venta que sale del pedido, para contabilidad. */
  sale: Cents;
  /** Impuesto que baja en cada fila guardada, para la declaración de IVA. */
  taxes: DiscountedTax[];
}

/** Productos del pedido que todavía se pueden rebajar, en centavos. */
export function discountableCents(order: {
  discount_amount: unknown;
  order_items: readonly DiscountLine[];
}): number {
  return roomOf(order)?.reduce((sum, line) => sum + line.room, 0) ?? 0;
}

function roomOf(order: { discount_amount: unknown; order_items: readonly DiscountLine[] }) {
  const items = order.order_items as DiscountLine[];
  const projection = projectOrderInvoiceLines(items as OrderInvoiceLineSource[], order.discount_amount);
  if (projection.error) return null;
  return items.map((item, index) => {
    const line = projection.lines[index];
    const gross = toCents(line.base) + toCents(line.tax_total);
    return { item, line, gross, room: Math.max(gross - toCents(item.refunded_amount), 0) };
  });
}

/**
 * Baja `cents` del valor de los productos con el contrato de descuentos vigente:
 * se reparte por el bruto de cada línea, reduce la base y el impuesto se recalcula
 * sobre ella. El envío y la propina no cambian. `null`: no cabe en los productos.
 */
export function planReturnedMoneyDiscount(
  order: { discount_amount: unknown; order_items: readonly DiscountLine[] },
  cents: number,
): DiscountPlan | null {
  const lines = roomOf(order);
  if (!lines || cents <= 0) return null;
  const room = lines.reduce((sum, line) => sum + line.room, 0);
  if (cents > room) return null;
  const shares = distributeAmount(fromCents(cents), lines.map((line) => line.room)).map(toCents);

  let sale: Cents = { subtotal: 0 };
  let tax_change = 0;
  const dropped: DiscountedTax[] = [];
  const planned = lines.map(({ item, line, gross }, index) => {
    const rows = item.order_item_taxes ?? [];
    const target = gross - shares[index];
    const before = line.tax_amounts.map(toCents);
    const tax_before = toCents(line.tax_total);
    let base = toCents(line.base);
    let taxes = before;
    let tax_total = tax_before;
    if (shares[index] > 0) {
      const settled =
        rows.length && target > 0
          ? settleLineGross(
              new Prisma.Decimal(fromCents(target)),
              rows as Parameters<typeof settleLineGross>[1],
              line.base,
            )
          : null;
      if (settled) {
        base = toCents(settled.base);
        taxes = settled.amounts.map(toCents);
      } else {
        // Impuesto sin tarifa, o un bruto que la tarifa no alcanza: misma proporción.
        base = gross > 0 ? Math.min(Math.round((base * target) / gross), target) : 0;
        taxes = rows.length
          ? distributeAmount(fromCents(target - base), before.map((value) => value || 0)).map(toCents)
          : [];
      }
      tax_total = target - base;
    }
    const unit = Number(item.unit_price) > 0 ? Number(item.total_price) / Number(item.unit_price) : 0;
    tax_change += tax_total - toCents(resolveOrderLineTaxTotal(item as never));
    const typed = (values: number[], sum: number): Cents => {
      const breakdown = buildTaxBreakdown(
        rows.map((row, k) => ({ tax_type: row.tax_type as never, tax_amount: fromCents(values[k] ?? 0) })),
      );
      const cents_of = breakdown.reduce<Cents>((acc, row) => {
        const key = `${UNTYPED}${row.tax_type}`;
        return { ...acc, [key]: (acc[key] ?? 0) + toCents(row.tax_amount) };
      }, {});
      return total(cents_of) === sum ? cents_of : { [UNTYPED]: sum };
    };
    rows.forEach((row, k) => {
      const change = toCents(row.tax_amount) - (taxes[k] ?? 0);
      if (change === 0) return;
      dropped.push({
        tax_type: (row.tax_type as string | null | undefined) ?? null,
        tax_rate: Number(row.tax_rate ?? 0),
        tax_amount: fromCents(change),
      });
    });
    sale = plus(sale, { subtotal: toCents(line.base) - base });
    sale = plus(sale, plus(typed(before, tax_before), typed(taxes, tax_total), -1));
    return {
      id: item.id,
      discount_amount: fromCents(toCents(item.total_price) - base),
      tax_amount_item:
        item.tax_amount_item == null || unit <= 0
          ? undefined
          : Math.round((tax_total / unit)) / 100,
      taxes: rows.map((row, k) => ({ id: row.id, tax_amount: fromCents(taxes[k] ?? 0) })),
    };
  });
  // Un tipo de impuesto no puede devolver más de lo que tenía.
  if (Object.values(sale).some((value) => value < 0)) {
    const tax = Object.entries(sale).reduce((sum, [key, v]) => sum + (key === 'subtotal' ? 0 : v), 0);
    if (sale.subtotal < 0 || tax < 0) return null;
    sale = { subtotal: sale.subtotal, [UNTYPED]: tax };
  }
  return {
    lines: planned,
    tax_change: fromCents(tax_change),
    // total = subtotal + impuesto + envío + propina − descuento.
    discount_change: fromCents(tax_change + cents),
    sale,
    taxes: dropped,
  };
}

/** Productos vigentes de la orden, como los necesita el descuento. */
export const DISCOUNT_LINES_SELECT = {
  where: { cancelled_at: null },
  orderBy: { id: 'asc' },
  select: {
    id: true, quantity: true, unit_price: true, total_price: true, discount_amount: true,
    tax_amount_item: true, weight: true, price_unit_quantity: true, refunded_amount: true,
    order_item_taxes: {
      orderBy: { id: 'asc' },
      select: {
        id: true, tax_rate_id: true, tax_name: true, tax_rate: true, tax_amount: true,
        tax_type: true, is_inclusive: true, is_compound: true,
      },
    },
  },
} satisfies Prisma.orders$order_itemsArgs;

const RETURNED_MONEY_ORDER = {
  id: true, store_id: true, state: true, payment_form: true, active_financial_split_id: true,
  grand_total: true, tax_amount: true, discount_amount: true, tip_amount: true,
  total_paid: true, remaining_balance: true, total_with_interest: true, interest_rate: true,
  order_items: DISCOUNT_LINES_SELECT,
  table_sessions: { where: { closed_at: null }, take: 1, select: { id: true } },
  payments: {
    orderBy: { id: 'asc' },
    select: {
      id: true, state: true, amount: true, withheld_amount: true, gateway_response: true,
      paid_at: true, created_at: true,
      store_payment_method: {
        select: { system_payment_method: { select: { processing_mode: true } } },
      },
    },
  },
  refunds: {
    ...COMPLETED_REFUNDS_NET_SELECT,
    orderBy: { id: 'asc' },
    select: {
      ...COMPLETED_REFUNDS_NET_SELECT.select,
      id: true, gateway_response: true, processed_at: true, created_at: true,
    },
  },
} satisfies Prisma.ordersSelect;

export type ReturnedMoneyOrder = Prisma.ordersGetPayload<{ select: typeof RETURNED_MONEY_ORDER }>;

export const readReturnedMoneyOrder = (
  client: Pick<Prisma.TransactionClient, 'orders'>,
  order_id: number,
): Promise<ReturnedMoneyOrder | null> =>
  client.orders.findUnique({ where: { id: order_id }, select: RETURNED_MONEY_ORDER });

type ReturnedMoneyRefund = ReturnedMoneyOrder['refunds'][number];

/**
 * Una mesa abierta recalcula su cuenta desde los productos con cada cambio y al cobrar:
 * borraría la rebaja y volvería a cobrar lo perdonado.
 */
export const hasOpenTable = (order: Pick<ReturnedMoneyOrder, 'table_sessions'>): boolean =>
  (order.table_sessions?.length ?? 0) > 0;

/** Lo que una devolución completada dejó debiendo y nadie marcó como descuento. */
function owedByRefund(order: ReturnedMoneyOrder, refund: ReturnedMoneyRefund): number {
  // Un crédito de antes nunca volvió a deber lo devuelto.
  if (order.payment_form === '2' && !refund.order_effect) return 0;
  const owed = [...returnedCharges({ ...order, refunds: [refund] }).values()][0];
  if (!owed) return 0;
  const saved = readReturnedCharge(refund.gateway_response);
  if (saved && !saved.left_debt) return 0;
  return saved ? Math.min(toCents(owed), toCents(saved.amount)) : toCents(owed);
}

/** Lo que el pedido debe hoy, sin lo que una ruta dejó de cobrar. */
export function owedNowCents(order: ReturnedMoneyOrder): number {
  const stored = toCents(order.remaining_balance);
  if (order.payment_form === '2') return stored;
  const owed = Math.max(toCents(order.grand_total) - toCents(getPaidTowardSale(order)), 0);
  return Math.min(owed, stored);
}

const RECEIVED = ['succeeded', 'captured', 'partially_refunded', 'refunded'];

/**
 * ¿Se puede marcar como descuento una devolución que dejó deuda? Lo que el cliente
 * volvió a pagar cubre primero la devolución más antigua, como en contabilidad.
 * `null`: esa devolución no dejó deuda.
 */
export function returnedMoneyDebt(
  order: ReturnedMoneyOrder,
  refund_id: number,
): { cents: number; paid_again: boolean } | null {
  if (['cancelled', 'refunded'].includes(order.state)) return null;
  const debts = order.refunds
    .map((refund) => ({ refund, cents: owedByRefund(order, refund) }))
    .filter((row) => row.cents > 0);
  const index = debts.findIndex((row) => row.refund.id === refund_id);
  if (index < 0) return null;
  const { refund, cents } = debts[index];
  const sum = (rows: typeof debts) => rows.reduce((acc, row) => acc + row.cents, 0);
  const owed = owedNowCents(order);
  const byBalance = Math.max(sum(debts) - owed, 0);
  const since = refund.processed_at ?? refund.created_at;
  // A crédito, un abono posterior puede ser de otra cuota: solo decide el saldo.
  const received = order.payment_form === '2' ? 0 : order.payments
    .filter((payment) => RECEIVED.includes(payment.state))
    .filter((payment) => {
      const at = payment.paid_at ?? payment.created_at;
      return !!since && !!at && at > since;
    })
    .reduce((acc, payment) => acc + toCents(payment.amount) + toCents(payment.withheld_amount), 0);
  const older = sum(debts.slice(0, index));
  return { cents, paid_again: byBalance > older || received > older || owed < cents };
}

const codPending = (order: ReturnedMoneyOrder) =>
  order.payments.filter(
    (payment) =>
      payment.state === 'pending' &&
      payment.store_payment_method?.system_payment_method?.processing_mode === 'ON_DELIVERY',
  );

/** El cobro contra entrega pide lo que el pedido debe ahora. */
export async function syncPendingDeliveryCharge(
  tx: Prisma.TransactionClient,
  order_id: number,
): Promise<void> {
  const order = await readReturnedMoneyOrder(tx, order_id);
  const pending = order ? codPending(order) : [];
  if (!order || pending.length !== 1 || order.payment_form === '2') return;
  const owed = owedNowCents(order);
  if (owed <= 0 || owed === toCents(pending[0].amount)) return;
  await tx.payments.update({
    where: { id: pending[0].id },
    data: { amount: fromCents(owed), updated_at: new Date() },
  });
}

/** Un cobro en curso que ya cuenta con lo que se debe: no se puede perdonar debajo. */
export function hasChargeInProgress(order: ReturnedMoneyOrder, cents: number): boolean {
  const cod = new Set(codPending(order).map((payment) => payment.id));
  const inProgress = order.payments
    .filter((payment) => ['pending', 'authorized'].includes(payment.state) && !cod.has(payment.id))
    .reduce((sum, payment) => sum + toCents(payment.amount), 0);
  return inProgress > 0 && inProgress > owedNowCents(order) - cents;
}

/** Quién eligió, cuándo y por qué. */
export interface OrderEffectChoice {
  user_id: number | null;
  reason: string | null;
}

export interface ForgivenMoney {
  cents: number;
  /** Lo que la devolución había dejado por cobrar. `null`: no guardó su desglose. */
  before: ReturnedChargeSale | null;
  /** Lo que ahora devolvió, con `left_debt: false`. */
  after: ReturnedChargeSale | null;
  /** Lo que el descuento sacó del pedido, aunque la devolución no guardara su desglose. */
  sale: ReturnedChargeSale;
}

/**
 * La devolución deja de deberse y baja el valor del pedido: productos, impuesto, total,
 * saldo, cartera y cuotas. No mueve dinero ni inventario. Con la orden bloqueada y la
 * devolución ya completada. `null`: no debía nada o no cabe en los productos.
 */
export async function forgiveReturnedMoney(
  tx: Prisma.TransactionClient,
  params: { order_id: number; refund_id: number } & OrderEffectChoice,
): Promise<ForgivenMoney | null> {
  const order = await readReturnedMoneyOrder(tx, params.order_id);
  const refund = order?.refunds.find((row) => row.id === params.refund_id);
  if (!order || !refund || order.active_financial_split_id != null) return null;
  if (['cancelled', 'refunded'].includes(order.state) || hasOpenTable(order)) return null;
  const cents = Math.min(owedByRefund(order, refund), owedNowCents(order));
  const plan = planReturnedMoneyDiscount(order, cents);
  if (!plan) return null;

  for (const line of plan.lines) {
    await tx.order_items.update({
      where: { id: line.id },
      data: {
        discount_amount: line.discount_amount,
        ...(line.tax_amount_item === undefined ? {} : { tax_amount_item: line.tax_amount_item }),
        updated_at: new Date(),
      },
    });
    for (const tax of line.taxes) {
      await tx.order_item_taxes.update({ where: { id: tax.id }, data: { tax_amount: tax.tax_amount } });
    }
  }
  await tx.orders.update({
    where: { id: order.id },
    data: {
      tax_amount: fromCents(toCents(order.tax_amount) + toCents(plan.tax_change)),
      discount_amount: fromCents(toCents(order.discount_amount) + toCents(plan.discount_change)),
      grand_total: fromCents(toCents(order.grand_total) - cents),
      remaining_balance: fromCents(Math.max(toCents(order.remaining_balance) - cents, 0)),
      updated_at: new Date(),
    },
  });
  if (order.payment_form === '2') await forgiveCreditDebt(tx, order, cents);

  const before = readReturnedCharge(refund.gateway_response);
  // Lo devuelto que el pedido no debía (el cliente había pagado de más) sigue saliendo
  // de lo que decía su desglose.
  const extra = before ? toCents(before.amount) - cents : 0;
  const after: ReturnedChargeSale | null = before && {
    ...partsOf(extra > 0 ? plus(plan.sale, slice(centsOfParts(before), cents, extra)) : plan.sale),
    payment_id: before.payment_id,
    left_debt: false,
  };
  const saved = refund.gateway_response;
  await tx.refunds.update({
    where: { id: refund.id },
    data: {
      order_effect: 'discount',
      order_discount_amount: fromCents(cents),
      order_effect_reason: params.reason,
      order_effect_by_user_id: params.user_id,
      order_effect_at: new Date(),
      gateway_response: {
        ...(saved && typeof saved === 'object' && !Array.isArray(saved)
          ? (saved as Prisma.JsonObject)
          : saved == null
            ? {}
            : { message: saved }),
        [DISCOUNTED_TAXES_KEY]: plan.taxes,
        ...(after ? { [RETURNED_CHARGE_KEY]: after, [REFUND_TIP_KEY]: after.tip_amount } : {}),
      } as unknown as Prisma.InputJsonObject,
      updated_at: new Date(),
    },
  });
  const sale: ReturnedChargeSale = {
    ...partsOf(plan.sale), payment_id: refund.payment_id ?? 0, left_debt: false,
  };
  return { cents, before, after, sale };
}

/** Total, pagado y saldo del pedido con cada opción, antes de confirmar. */
export interface OrderAfterReturn {
  total: number;
  paid: number;
  balance: number;
}

export function previewOrderEffects(
  order: ReturnedMoneyOrder,
  amount_cents: number,
): Record<OrderEffect, OrderAfterReturn> & { now: OrderAfterReturn } {
  const totalCents = toCents(order.grand_total);
  const isCredit = order.payment_form === '2';
  const paid = isCredit ? toCents(order.total_paid) : toCents(getPaidTowardSale(order));
  const balance = owedNowCents(order);
  // Lo que el cliente pagó de más no se vuelve a deber.
  const owedAgain = isCredit
    ? amount_cents
    : Math.max(Math.min(amount_cents, totalCents - (paid - amount_cents)), 0);
  const as = (t: number, p: number, b: number): OrderAfterReturn => ({
    total: fromCents(t), paid: fromCents(Math.max(p, 0)), balance: fromCents(b),
  });
  return {
    now: as(totalCents, paid, balance),
    owed: as(totalCents, paid - amount_cents, balance + owedAgain),
    discount: as(totalCents - owedAgain, paid - amount_cents, balance),
  };
}

const hasCreditInterest = (
  order: Pick<ReturnedMoneyOrder, 'payment_form' | 'total_with_interest' | 'interest_rate'>,
): boolean =>
  order.payment_form === '2' &&
  order.total_with_interest != null &&
  Number(order.interest_rate ?? 0) > 0;

/** QUI-1398 — cierre de un crédito por la devolución de sus pagos, sin que nadie eligiera. */
export async function assertNoCreditInterestToDecide(
  tx: Pick<Prisma.TransactionClient, 'orders'>,
  order_id: number,
): Promise<void> {
  const order = await tx.orders.findUnique({
    where: { id: order_id },
    select: {
      state: true, payment_form: true, total_with_interest: true, interest_rate: true,
      remaining_balance: true,
    },
  });
  // Cancelada ya soltó sus intereses, y la que todavía debe sigue activa.
  if (!order || ['cancelled', 'refunded'].includes(order.state)) return;
  if (toCents(order.remaining_balance) > 1 || !hasCreditInterest(order)) return;
  throw new VendixHttpException(ErrorCodes.REFUND_INTEREST_USE_RETURNS_001);
}

/** Rechaza, antes de mover el dinero, lo que no se podría dejar como la persona eligió. */
export function assertOrderEffectFits(
  order: ReturnedMoneyOrder,
  effect: OrderEffect,
  amount_cents: number,
): void {
  if (order.active_financial_split_id != null) {
    throw new VendixHttpException(ErrorCodes.REF_ORDER_EFFECT_SPLIT_001);
  }
  if (effect !== 'discount') return;
  const { now, discount } = previewOrderEffects(order, amount_cents);
  const cents = toCents(now.total) - toCents(discount.total);
  // Devolver todo cierra el pedido como reembolsado: no queda nada que rebajar.
  if (toCents(discount.total) <= 0 || cents <= 0) {
    // QUI-1398 — cerrar así un crédito con intereses obligaría a decidir por la persona
    // qué pasa con ellos: esa pregunta solo la hace la devolución de productos.
    if (hasCreditInterest(order)) {
      throw new VendixHttpException(ErrorCodes.REFUND_INTEREST_USE_RETURNS_001);
    }
    return;
  }
  if (hasOpenTable(order)) throw new VendixHttpException(ErrorCodes.REF_ORDER_EFFECT_TABLE_001);
  if (!planReturnedMoneyDiscount(order, cents)) {
    throw new VendixHttpException(
      ErrorCodes.REF_ORDER_EFFECT_DISCOUNT_001,
      undefined,
      { max_discount: fromCents(discountableCents(order)) },
    );
  }
}

/** Quién eligió qué pasa con el pedido, cuándo y por qué, para guardar en `refunds`. */
export const orderEffectData = (
  order_effect: OrderEffect,
  reason: string | null | undefined,
  user_id: number | null | undefined,
) => ({
  order_effect,
  order_effect_reason: reason || null,
  order_effect_by_user_id: user_id ?? null,
  order_effect_at: new Date(),
});

export const savedOrderEffect = async (
  tx: Pick<Prisma.TransactionClient, 'refunds'>,
  refund_id: number,
): Promise<string | null> =>
  (await tx.refunds.findUnique({ where: { id: refund_id }, select: { order_effect: true } }))
    ?.order_effect ?? null;

/** Una devolución YA completada: ¿dejarla como descuento deja el pedido en $0? */
export async function leavesNothing(
  tx: Pick<Prisma.TransactionClient, 'orders'>,
  order_id: number,
  refund_id: number,
): Promise<boolean> {
  const order = await readReturnedMoneyOrder(tx, order_id);
  const refund = order?.refunds.find((row) => row.id === refund_id);
  if (!order || !refund) return false;
  const before = { ...order, refunds: order.refunds.filter((row) => row !== refund) };
  return closesWholeSale(before, toCents(refund.amount) - surplusReturned(order, refund));
}

/** Sobrante que un abono en línea nunca aplicó a la venta: solo sale con el pago completo. */
export function surplusReturned(
  order: Pick<ReturnedMoneyOrder, 'payments'>,
  refund: { payment_id: number | null; amount: unknown },
): number {
  const payment = order.payments.find((row) => row.id === refund.payment_id);
  return payment && toCents(refund.amount) >= toCents(payment.amount)
    ? toCents(creditUnappliedAmount(payment))
    : 0;
}

/** La devolución deja el pedido en $0: se cierra como «Reembolsada», sin rebaja. */
export function closesWholeSale(order: ReturnedMoneyOrder, amount_cents: number): boolean {
  return amount_cents > 0 && toCents(previewOrderEffects(order, amount_cents).discount.total) <= 0;
}

/**
 * Lo que se guarda en la devolución. Un pedido ya cerrado no queda debiendo ni se
 * rebaja, y una cuenta dividida se debe por cuentas, como siempre.
 */
export function orderEffectToSave(
  order: ReturnedMoneyOrder,
  effect: OrderEffect | null | undefined,
  amount_cents: number,
): OrderEffect | null {
  if (!effect || ['cancelled', 'refunded'].includes(order.state)) return null;
  if (effect === 'owed' && order.active_financial_split_id != null) return null;
  assertOrderEffectFits(order, effect, amount_cents);
  return effect;
}

/**
 * Último paso de toda devolución de dinero sin producto, ya completada y desglosada
 * (`settleReturnedCharge`), en la misma transacción: si la persona eligió descuento,
 * baja el valor del pedido. `null`: no hay nada que rebajar.
 */
export async function applyOrderEffect(
  tx: Prisma.TransactionClient,
  params: { order_id: number; refund_id: number },
): Promise<ForgivenMoney | null> {
  const refund = await tx.refunds.findUnique({
    where: { id: params.refund_id },
    select: { order_effect: true, order_effect_reason: true, order_effect_by_user_id: true },
  });
  if (!refund?.order_effect) return null;
  let forgiven: ForgivenMoney | null = null;
  if (refund.order_effect === 'discount') {
    forgiven = await forgiveReturnedMoney(tx, {
      ...params,
      reason: refund.order_effect_reason,
      user_id: refund.order_effect_by_user_id,
    });
    const order = forgiven ? null : await readReturnedMoneyOrder(tx, params.order_id);
    const row = order?.refunds.find(({ id }) => id === params.refund_id);
    if (order && row && order.state !== 'refunded' && owedByRefund(order, row) > 0) {
      // El pedido cambió mientras la pasarela respondía y ya no cabe: queda debiendo, y se dice.
      await tx.refunds.update({ where: { id: row.id }, data: { order_effect: 'owed' } });
    }
  }
  await syncPendingDeliveryCharge(tx, params.order_id);
  return forgiven;
}
