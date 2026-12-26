import { Prisma } from '@prisma/client';
import { percentageTipAmount } from '../../../../common/utils/tip.util';
import { resolveOrderLineTaxTotal } from '../../taxes/utils/final-price.util';
import { repriceLineForQuantity } from '../utils/line-quantity-reprice.util';
import { isTipOnlyRefund } from './refund-cancelled-lines.util';

/**
 * QUI-1311 — reparto por concepto de lo que se devuelve al cancelar una orden
 * sin ítems activos. Todo en centavos enteros: la suma de los conceptos es
 * siempre lo devuelto y ninguno queda negativo ni pasa de lo que le falta.
 */
type Money = Prisma.Decimal.Value | null | undefined;

const CONCEPTS = ['goods', 'tax', 'shipping', 'tip'] as const;
export type RefundConcepts = Record<(typeof CONCEPTS)[number], Prisma.Decimal>;

const ZERO = new Prisma.Decimal(0);
const dec = (value: Money) => new Prisma.Decimal(value ?? 0);
const floor0 = (value: Prisma.Decimal) => Prisma.Decimal.max(value, 0);
const cents = (value: Prisma.Decimal) => BigInt(value.times(100).toFixed(0));

/**
 * Reparte `amount` en proporción a lo pendiente (mayor residuo). Lo que pase de
 * todo lo pendiente no tiene concepto propio y queda en productos.
 */
export function splitRefundByPending(
  amount: Prisma.Decimal,
  pending: RefundConcepts,
): RefundConcepts {
  const total = cents(floor0(amount));
  const weights = CONCEPTS.map((key) => cents(floor0(pending[key])));
  const sum = weights.reduce((acc, weight) => acc + weight, 0n);
  const shared = total < sum ? total : sum;
  const parts = weights.map((weight) => (sum > 0n ? (shared * weight) / sum : 0n));
  const rest = weights.map((weight) => (sum > 0n ? (shared * weight) % sum : 0n));
  let left = shared - parts.reduce((acc, part) => acc + part, 0n);
  const byResidue = CONCEPTS.map((_, i) => i).sort((a, b) =>
    rest[a] === rest[b] ? a - b : rest[a] > rest[b] ? -1 : 1,
  );
  for (const i of byResidue) {
    if (left <= 0n) break;
    parts[i] += 1n;
    left -= 1n;
  }
  parts[0] += total - shared;
  const [goods, tax, shipping, tip] = parts.map((part) =>
    new Prisma.Decimal(part.toString()).div(100),
  );
  return { goods, tax, shipping, tip };
}

export interface SoldLine {
  id?: number;
  cancelled_at?: Date | string | null;
  total_price: Prisma.Decimal.Value;
  discount_amount?: Money;
  tax_amount_item?: Money;
  quantity: number;
  unit_price?: Money;
  tax_rate?: Money;
  weight?: Money;
  price_unit_quantity?: number | null;
  order_item_taxes?: ReadonlyArray<{
    id?: number;
    tax_rate?: Money;
    tax_amount: Prisma.Decimal.Value;
  }> | null;
}

/**
 * Evento `item_cancelled` (solo cuentan los de `partial`) o `item_updated` (solo
 * los que cambian la cantidad: «Modificar» tampoco mueve la deuda).
 */
export interface ItemCancelledEvent {
  order_item_id?: number | null;
  created_at: Date;
  payload?: unknown;
}

export interface ReturnedRefund {
  amount?: Money;
  subtotal_refund?: Money;
  tax_refund?: Money;
  shipping_refund?: Money;
  order_effect?: string | null;
  order_discount_amount?: Money;
  refund_items?: ReadonlyArray<{
    order_item_id: number;
    quantity: number;
    refund_amount?: Money;
    tax_amount?: Money;
  }> | null;
}

const creditSoldAt = (receivables: ReadonlyArray<{ created_at?: Date | null }>): number | null => {
  const dates = receivables.flatMap((r) => (r.created_at ? [r.created_at.getTime()] : []));
  return dates.length > 0 ? Math.min(...dates) : null;
};

const lineTax = (line: SoldLine) =>
  dec(resolveOrderLineTaxTotal(line as Parameters<typeof resolveOrderLineTaxTotal>[0]));

/**
 * Líneas que entraron en la venta a crédito. La cuenta por cobrar nace con el
 * saldo de ese momento: lo que se quitó antes nunca se vendió, y lo cancelado
 * después sigue contando si la deuda lo incluye (ver `stillOwedCancellations`). Sin cuenta por cobrar no
 * hay corte y cuentan todas.
 */
export function linesInCreditSale<T extends Pick<SoldLine, 'cancelled_at'>>(
  lines: ReadonlyArray<T>,
  receivables: ReadonlyArray<{ created_at?: Date | null }>,
): T[] {
  const soldAt = creditSoldAt(receivables);
  if (soldAt == null) return [...lines];
  return lines.filter(
    (line) => line.cancelled_at == null || new Date(line.cancelled_at).getTime() >= soldAt,
  );
}

/**
 * Desde que cancelar un producto baja la deuda, su evento lleva `debt_lowered`:
 * esa parte ya no se debe y sale del reparto. Las cancelaciones anteriores no lo
 * llevan y siguen contando.
 */
export function stillOwedCancellations<T extends Pick<SoldLine, 'id' | 'cancelled_at'>>(
  lines: ReadonlyArray<T>,
  events: ReadonlyArray<ItemCancelledEvent>,
): { lines: T[]; events: ItemCancelledEvent[] } {
  const read = (event: ItemCancelledEvent) => (event.payload ?? {}) as Record<string, unknown>;
  const lowered = new Set(
    events
      .filter((event) => read(event).debt_lowered === true && read(event).partial !== true)
      .map((event) => event.order_item_id),
  );
  return {
    lines: lines.filter(
      (line) => line.cancelled_at == null || line.id == null || !lowered.has(line.id),
    ),
    events: events.filter((event) => read(event).debt_lowered !== true),
  };
}

/** Unidades que una edición quitó de la línea; negativo si las aumentó. */
const unitsLowered = (payload: Record<string, unknown>): number => {
  const changes = Array.isArray(payload.changes) ? payload.changes : [];
  const change = changes.find((c) => c?.field === 'quantity');
  return change ? Number(change.from ?? 0) - Number(change.to ?? 0) : 0;
};

/**
 * Unidades canceladas en parte, o bajadas con «Modificar», después de vender a
 * crédito sin que la deuda bajara. La línea se reduce en sitio, así que se suman como
 * si fueran una línea cancelada completa. El valor sale del evento; los anteriores a QUI-1311 no lo
 * guardaban y se recalcula con la misma fórmula que redujo la línea. Una edición
 * tampoco lo guarda, y puede volver a subir la cantidad: ahí cuenta el neto.
 */
export function partialUnitsInCreditSale(
  lines: ReadonlyArray<SoldLine>,
  events: ReadonlyArray<ItemCancelledEvent>,
  receivables: ReadonlyArray<{ created_at?: Date | null }>,
): SoldLine[] {
  const soldAt = creditSoldAt(receivables);
  return lines.flatMap((line) => {
    const cancelled = events.flatMap((event) => {
      if (line.id == null || event.order_item_id !== line.id) return [];
      if (soldAt != null && event.created_at.getTime() < soldAt) return [];
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const units = Number(payload.quantity_cancelled ?? 0);
      if (payload.partial === true && units > 0) return [{ units, payload }];
      const lowered = unitsLowered(payload);
      return lowered !== 0 ? [{ units: lowered, payload }] : [];
    });
    const quantitySold = cancelled.reduce((sum, { units }) => sum + units, 0);
    if (quantitySold <= 0) return [];
    // Si la línea volvió a subir, lo guardado en cada evento ya no suma el neto.
    const raised = cancelled.some(({ units }) => units < 0);

    let total = ZERO;
    let tax = ZERO;
    let legacyUnits = 0;
    for (const { units, payload } of cancelled) {
      if (raised || typeof payload.total_price_cancelled !== 'number') {
        legacyUnits += units;
        continue;
      }
      total = total.plus(payload.total_price_cancelled);
      tax = tax.plus(Number(payload.tax_cancelled ?? 0));
    }
    if (legacyUnits > 0) {
      const quantity = Number(line.quantity) + legacyUnits;
      const before = repriceLineForQuantity(
        {
          ...line,
          order_item_taxes: (line.order_item_taxes ?? []).map((row, i) => ({ ...row, id: row.id ?? i })),
        },
        quantity,
        quantity / Number(line.quantity),
      );
      total = total.plus(floor0(dec(before.newBase).minus(dec(line.total_price))));
      tax = tax.plus(floor0(dec(before.newTaxTotal).minus(lineTax(line))));
    }
    return [
      {
        cancelled_at: line.cancelled_at ?? new Date(),
        total_price: total,
        quantity: quantitySold,
        order_item_taxes: [{ tax_amount: tax }],
      },
    ];
  });
}

/**
 * Propina que entró en la venta a crédito. La porcentual baja al cancelar
 * productos y la deuda no: se vuelve a sacar de todo lo vendido. Un reembolso no
 * la baja, así que sin productos cancelados vale la que tiene la orden.
 */
export function tipInCreditSale(
  order: { tip_amount?: Money; tip_type?: string | null; tip_value?: unknown },
  sold: ReadonlyArray<SoldLine>,
  returned: ReadonlyArray<ReturnedRefund>,
): Prisma.Decimal {
  const current = dec(order.tip_amount);
  const refunded = new Set(
    returned.flatMap((refund) => (refund.refund_items ?? []).map((item) => item.order_item_id)),
  );
  const lowered = sold.some(
    (line) => line.cancelled_at != null && (line.id == null || !refunded.has(line.id)),
  );
  if (!lowered) return current;
  const base = sold.reduce((sum, line) => sum.plus(line.total_price).plus(lineTax(line)), ZERO);
  return Prisma.Decimal.max(current, percentageTipAmount(order, base.toNumber()) ?? 0);
}

/**
 * Lo que falta por devolver de cada concepto: la venta menos lo ya devuelto.
 *
 * Productos e impuesto van línea por línea, porque los totales de la orden ya no
 * tienen la venta: una línea devuelta completa no deja nada pendiente. El
 * descuento de la orden solo cubre las líneas que siguen en él (el reembolso
 * antes de entregar ya se llevó la parte de la suya).
 */
export function pendingRefundConcepts(
  order: { discount_amount?: Money; shipping_cost?: Money; tip_amount?: Money },
  lines: ReadonlyArray<SoldLine>,
  returned: ReadonlyArray<ReturnedRefund>,
): RefundConcepts {
  const items = returned.flatMap((refund) => refund.refund_items ?? []);
  const sold = lines.map((line) => {
    const own = items.filter((item) => line.id != null && item.order_item_id === line.id);
    const units = own.reduce((sum, item) => sum + Number(item.quantity), 0);
    const tax = lineTax(line);
    return {
      line,
      tax,
      closed: own.length > 0 && units >= Number(line.quantity),
      returnedTax: own.reduce((sum, item) => sum.plus(dec(item.tax_amount)), ZERO),
      returnedNet: own.reduce(
        (sum, item) => sum.plus(dec(item.refund_amount)).minus(dec(item.tax_amount)),
        ZERO,
      ),
    };
  });

  const discounted = sold.filter((s) => !(s.closed && s.line.cancelled_at != null));
  const byLine = discounted.some((s) => dec(s.line.discount_amount).gt(0));
  const weight = (s: (typeof sold)[number]) =>
    byLine ? dec(s.line.discount_amount) : dec(s.line.total_price).plus(s.tax);
  const weights = discounted.reduce((sum, s) => sum.plus(weight(s)), ZERO);

  let net = ZERO;
  let tax = ZERO;
  for (const s of discounted) {
    if (s.closed) continue;
    const discount = weights.gt(0)
      ? dec(order.discount_amount).mul(weight(s)).div(weights)
      : ZERO;
    net = net.plus(floor0(dec(s.line.total_price).minus(discount).minus(s.returnedNet)));
    tax = tax.plus(floor0(s.tax.minus(s.returnedTax)));
  }

  let shipping = dec(order.shipping_cost);
  let tip = dec(order.tip_amount);
  for (const refund of returned) {
    shipping = shipping.minus(dec(refund.shipping_refund));
    const beyond = floor0(
      dec(refund.amount)
        // QUI-1397 — lo que quedó como descuento ya salió de `discount_amount`.
        .minus(dec(refund.order_discount_amount))
        .minus(dec(refund.subtotal_refund))
        .minus(dec(refund.tax_refund))
        .minus(dec(refund.shipping_refund)),
    );
    const byItems = (refund.refund_items ?? []).length > 0;
    const itemized =
      byItems ||
      isTipOnlyRefund(refund, order.tip_amount) ||
      [refund.subtotal_refund, refund.tax_refund, refund.shipping_refund].some((v) => dec(v).gt(0));
    // La propina es lo que el reembolso devolvió fuera de los demás conceptos;
    // sin ningún desglose no se sabe qué era y se toma como productos.
    const tipPart = itemized ? Prisma.Decimal.min(beyond, floor0(tip)) : ZERO;
    tip = tip.minus(tipPart);
    if (byItems) continue;
    net = net.minus(dec(refund.subtotal_refund)).minus(beyond.minus(tipPart));
    tax = tax.minus(dec(refund.tax_refund));
  }
  return { goods: floor0(net), tax: floor0(tax), shipping: floor0(shipping), tip: floor0(tip) };
}

export interface CancellationTotals {
  grand_total: Prisma.Decimal;
  tax_amount: Prisma.Decimal;
  shipping_cost: Prisma.Decimal;
  shipping_tax_amount: Prisma.Decimal;
  tip_amount?: Prisma.Decimal | null;
  /** Presente solo en una orden sin ítems activos. */
  retained_remainder?: Prisma.Decimal;
}

/**
 * Totales para el pago siguiente cuando lo devuelto sale por varios: lo que ya
 * se llevó el anterior no se vuelve a repartir y el último cierra al centavo. El
 * tope (`retained_remainder`) no cambia: se controla sobre la suma de todos.
 */
export function totalsAfterRefund<T extends CancellationTotals>(
  totals: T,
  breakdown: {
    amount: Prisma.Decimal;
    tax: Prisma.Decimal;
    shipping: Prisma.Decimal;
    shippingTax: Prisma.Decimal;
    tip: Prisma.Decimal;
  },
  unbooked: Prisma.Decimal.Value = 0,
): T {
  if (!totals.retained_remainder) return totals;
  return {
    ...totals,
    grand_total: totals.grand_total.minus(breakdown.amount).plus(unbooked),
    tax_amount: totals.tax_amount.minus(breakdown.tax),
    shipping_cost: totals.shipping_cost.minus(breakdown.shipping),
    shipping_tax_amount: totals.shipping_tax_amount.minus(breakdown.shippingTax),
    tip_amount: dec(totals.tip_amount).minus(breakdown.tip),
  };
}
