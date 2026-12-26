import { Prisma } from '@prisma/client';
import {
  buildTaxBreakdown,
  scaleBreakdownToTotal,
  type TaxBreakdownItem,
} from '../../../../common/interfaces/tax-breakdown.interface';
import { unbookedPaymentAmount } from '../../payments/utils/payment-sale-share.util';
import { readReturnedCharge } from '../../payments/utils/returned-charge-parts.util';
import {
  proportionalShippingTaxCents,
  prorateShippingTaxRefundCents,
} from '../../shipping/utils/shipping-tax.util';

type Money = Prisma.Decimal;

export interface ManualRefundFiscalOrder {
  grand_total: Money;
  tip_amount: Money | null;
  tax_amount: Money;
  shipping_cost: Money;
  shipping_tax_amount: Money;
  shipping_tax_type: string | null;
  order_items: { order_item_taxes: { tax_type: string | null; tax_amount: Money }[] }[];
}

export interface ManualRefundFiscalRow {
  id: number;
  amount: Money;
  subtotal_refund: Money | null;
  tax_refund: Money | null;
  shipping_refund: Money | null;
  notes: string | null;
  /** Lleva `REFUND_TIP_KEY`, y `UNBOOKED_REFUND_KEY` si parte del dinero nunca se asentó. */
  gateway_response?: unknown;
  refund_items: {
    tax_amount: Money | null;
    order_items: { order_item_taxes: { tax_type: string | null; tax_amount: Money }[] };
  }[];
}

export class UnexplainedRefundAmountError extends Error {
  constructor(detail: string) {
    super(`REF_TAX_BREAKDOWN_MISSING_001: ${detail}`);
  }
}

const cents = (value: Money | number | null | undefined) =>
  new Prisma.Decimal(value ?? 0).times(100).toDecimalPlaces(0).toNumber();

/** QUI-1311 — clave de `refunds.gateway_response`: dinero devuelto que entró sin
 * asiento (quedó por conciliar), así que su salida tampoco se asienta. */
export const UNBOOKED_REFUND_KEY = 'unbooked_amount';

/** QUI-1311 — clave de `refunds.gateway_response`: propina que lleva la
 * devolución de una cancelación, también cuando es 0. Sin ella (filas
 * anteriores) la propina se deduce. */
export const REFUND_TIP_KEY = 'refund_tip_amount';

const declaredTipCents = (row: ManualRefundFiscalRow): number | null => {
  const value = (row.gateway_response as Record<string, unknown> | null | undefined)?.[REFUND_TIP_KEY];
  return typeof value === 'number' ? cents(value) : null;
};

const unbookedCents = (row: ManualRefundFiscalRow): number =>
  cents(Number((row.gateway_response as Record<string, unknown> | null)?.[UNBOOKED_REFUND_KEY] ?? 0));

/**
 * Part of a refund that is given back without an entry. A reversal confirmed by
 * the gateway replaces the snapshot of the row: the payment it returned says it.
 */
export function unbookedRefundAmount(row: {
  amount?: unknown;
  notes?: string | null;
  gateway_response?: unknown;
  payments?: { amount?: unknown; gateway_response?: unknown } | null;
}): number {
  const snapshot = row.gateway_response as Record<string, unknown> | null | undefined;
  if (snapshot?.[UNBOOKED_REFUND_KEY] != null) return Number(snapshot[UNBOOKED_REFUND_KEY]);
  if (snapshot?.[REFUND_TIP_KEY] != null || !row.payments || !isAdr13Leg(row.notes)) return 0;
  return Math.min(unbookedPaymentAmount(row.payments), Number(row.amount ?? 0));
}

/** ADR-13 legs always store the tip outside `subtotal_refund`: residual = tip. */
const isAdr13Leg = (notes: string | null | undefined): boolean =>
  !!notes && notes.startsWith('Cancelación ADR-13;');

/** Cancellation-evidence markers: legacy (`Cancelación;…`) + ADR-12 legs (`Cancelación ADR-12;…`). */
const hasCancellationMarker = (notes: string | null | undefined): boolean =>
  !!notes && (notes.startsWith('Cancelación;') || notes.startsWith('Cancelación ADR-12;'));

/** Rebuilds the fiscal meaning of a paid refund; never treats a residual fee as revenue. */
export function buildManualRefundFiscalPayload(
  order: ManualRefundFiscalOrder,
  refund: ManualRefundFiscalRow,
  prior: ManualRefundFiscalRow[],
) {
  const amount = cents(refund.amount);
  let subtotal = cents(refund.subtotal_refund);
  const productTax = cents(refund.tax_refund);
  const shipping = cents(refund.shipping_refund);
  const tipCeiling = cents(order.tip_amount);
  if (amount <= 0 || subtotal < 0 || productTax < 0 || shipping < 0) {
    throw new UnexplainedRefundAmountError('negative or empty refund component');
  }
  const tipAllocation = (row: ManualRefundFiscalRow): number => {
    // QUI-1397 — devolvió un cobro sin productos: su propina está en su desglose. Si el
    // pedido la volvió a deber, se cobra otra vez y no gasta la de la orden.
    const charge = readReturnedCharge(row.gateway_response);
    if (charge) return charge.left_debt ? 0 : cents(charge.tip_amount);
    const paid = cents(row.amount);
    const base = cents(row.subtotal_refund);
    const tax = cents(row.tax_refund);
    const grossShipping = cents(row.shipping_refund);
    const residual = paid - base - tax - grossShipping;
    const declared = declaredTipCents(row);
    if (declared != null) {
      if (declared !== residual) {
        throw new UnexplainedRefundAmountError(`refund #${row.id} declared tip does not match its amount`);
      }
      return declared;
    }
    if (residual < 0 || (residual > 0 && row.refund_items.length > 0 && tipCeiling === 0)) {
      throw new UnexplainedRefundAmountError(`refund #${row.id} has unexplained amount`);
    }
    if (isAdr13Leg(row.notes)) return residual;
    // QUI-1293 — un reembolso por ítems que devolvió propina la guarda en
    // `amount` y fuera de `subtotal_refund`: el residuo ES la propina (el tope
    // acumulado contra `order.tip_amount` se valida abajo).
    if (residual > 0 && row.refund_items.length > 0) return residual;
    if (residual > 0) {
      if (!hasCancellationMarker(row.notes)) {
        throw new UnexplainedRefundAmountError(
          `la devolución #${row.id} no dice qué parte es de la venta y qué parte es impuesto. ` +
            'El dinero ya salió: registra su asiento a mano, con lo que falta por devolver de la venta',
        );
      }
      return residual;
    }
    if (tipCeiling === 0 || row.refund_items.length > 0) return 0;
    // Legacy cancellation rows embedded tip in subtotal. Only the system's
    // payment-scoped cancellation marker PLUS matching tax/shipping proration
    // justify extracting it. Without both, a fee and a tip are indistinguishable.
    if (!hasCancellationMarker(row.notes)) {
      throw new UnexplainedRefundAmountError(`refund #${row.id} tip allocation lacks cancellation evidence`);
    }
    // QUI-1311 — sin subtotal no hay propina embebida: devolvió solo el envío.
    if (base === 0) return 0;
    const ratio = paid / cents(order.grand_total);
    const expectedTax = Math.round(cents(order.tax_amount) * ratio);
    const expectedShipping = Math.round(cents(order.shipping_cost) * ratio);
    if (Math.abs(tax - expectedTax) > 1 || Math.abs(grossShipping - expectedShipping) > 1) {
      throw new UnexplainedRefundAmountError(`refund #${row.id} fiscal proration does not match sale snapshot`);
    }
    return Math.round(tipCeiling * ratio);
  };
  const tip = tipAllocation(refund);
  // Con la propina guardada no hay nada que deducir de las anteriores, ni sirve
  // de tope la de la orden: baja al cancelar productos y la cobrada no.
  const tipIsDeclared = declaredTipCents(refund) != null;
  let priorTip = 0;
  for (const row of tipIsDeclared ? [] : prior) {
    priorTip += tipAllocation(row);
  }
  // Sólo la fila legada (propina embebida en el subtotal) la resta del subtotal.
  const embeddedTip = amount - subtotal - productTax - shipping === 0;
  if (tip < 0 || (!tipIsDeclared && priorTip + tip > tipCeiling) || (embeddedTip && subtotal < tip)) {
    throw new UnexplainedRefundAmountError('amount differs from product, tax, shipping and available tip');
  }
  if (embeddedTip) subtotal -= tip;
  // El dinero sin asiento entró completo en el subtotal de la pierna.
  const unbooked = unbookedCents(refund);
  if (unbooked < 0 || unbooked > subtotal) {
    throw new UnexplainedRefundAmountError('unbooked money exceeds the refund subtotal');
  }
  subtotal -= unbooked;

  const productRows = refund.refund_items.length > 0
    ? refund.refund_items.flatMap((item) =>
        scaleBreakdownToTotal(
          buildTaxBreakdown(item.order_items.order_item_taxes),
          cents(item.tax_amount) / 100,
        ),
      )
    : scaleBreakdownToTotal(
        buildTaxBreakdown(order.order_items.flatMap((item) => item.order_item_taxes)),
        productTax / 100,
      );
  const taxBreakdown: TaxBreakdownItem[] = buildTaxBreakdown(productRows);
  if (Math.round(taxBreakdown.reduce((sum, row) => sum + row.tax_amount, 0) * 100) !== productTax) {
    throw new UnexplainedRefundAmountError('product tax has no typed source');
  }

  let shippingTax = 0;
  const shippingCost = cents(order.shipping_cost);
  const shippingTaxTotal = cents(order.shipping_tax_amount);
  if (shipping > 0 && shippingTaxTotal > 0) {
    if (shippingCost <= 0 || !order.shipping_tax_type) {
      throw new UnexplainedRefundAmountError('shipping tax lacks gross cost or fiscal type');
    }
    const priorShippingRefunds = prior.map((row) => cents(row.shipping_refund));
    const priorShipping = priorShippingRefunds.reduce((sum, gross) => sum + gross, 0);
    const priorShippingTax = priorShippingRefunds.reduce(
      (sum, gross) => sum + proportionalShippingTaxCents(shippingCost, shippingTaxTotal, gross),
      0,
    );
    if (priorShipping + shipping > shippingCost || priorShippingTax > shippingTaxTotal) {
      throw new UnexplainedRefundAmountError('shipping tax exceeds original snapshot');
    }
    shippingTax = prorateShippingTaxRefundCents(shippingCost, shippingTaxTotal, priorShippingRefunds, shipping);
    taxBreakdown.push({
      tax_type: order.shipping_tax_type as TaxBreakdownItem['tax_type'],
      tax_amount: shippingTax / 100,
    });
  }
  if (shipping > shippingCost && shippingCost >= 0) {
    throw new UnexplainedRefundAmountError('shipping refund exceeds original gross shipping');
  }
  const refundedTotal = prior.reduce((sum, row) => sum + cents(row.amount), 0) + amount;
  return {
    amount: (amount - unbooked) / 100,
    subtotal: subtotal / 100,
    tax_amount: (productTax + shippingTax) / 100,
    tax_breakdown: taxBreakdown,
    shipping: shipping / 100,
    tip_amount: tip / 100,
    is_full_refund: refundedTotal >= cents(order.grand_total),
  };
}
