import { computeOrderGrandTotal } from '../orders/utils/order-grand-total.util';
import { roundMoney } from '../products/services/price-unit.util';

/**
 * Hotfix «asignar mesa desde el detalle de la orden» — política PURA.
 *
 * Decide si una orden abierta puede pasar a consumo en el local
 * (`delivery_type = dine_in`) y qué pasa con su dinero. La usan la vista
 * previa (GET) y la escritura (POST, re-leída bajo el lock de la orden), así
 * que lo que la persona ve en la confirmación es exactamente lo que se aplica.
 *
 * Regla de dinero (no puede descuadrar caja, contabilidad ni factura):
 *  - Sin costo de envío → solo cambian método y mesa.
 *  - Con envío y SIN actividad financiera → se quita el envío (y su copia de
 *    impuesto) y el total se recalcula con la fórmula única.
 *  - Con envío y CON actividad financiera (pago no fallido, abono aplicado,
 *    factura vigente, cuentas divididas, crédito o remisión confirmada) →
 *    se BLOQUEA. Conservar el envío en una orden de mesa dejaría un ingreso
 *    de domicilio que no existió; quitarlo descuadraría el pago o la factura.
 *    Es el mismo criterio que ya aplican `ORD_SHIP_CHARGED_COST_CHANGE_001`
 *    y `ORD_INVOICED_LOCKED_001` al cambiar el envío.
 */

/** Estados en los que la orden ya no se opera (mismo set que `assignShipping`). */
export const TABLE_ASSIGNMENT_LOCKED_STATES: ReadonlySet<string> = new Set([
  'shipped',
  'delivered',
  // Cobrada y pendiente de Despachar → Entregar (flujo de domicilio).
  'pending_delivery',
  'finished',
  'cancelled',
  'refunded',
]);

/** Pagos que no cuentan como actividad financiera (no movieron dinero). */
const INERT_PAYMENT_STATES: ReadonlySet<string> = new Set(['failed', 'cancelled']);

/** Remisiones que no comprometen la entrega. */
const INERT_DISPATCH_NOTE_STATES: ReadonlySet<string> = new Set(['draft', 'voided']);

/** Links de pago que ya no pueden cobrar. */
const INERT_PAYMENT_LINK_STATES: ReadonlySet<string> = new Set(['expired', 'cancelled']);

type Money = number | string | { toString(): string } | null | undefined;

export interface OrderTableAssignmentSnapshot {
  state: string;
  service_session_id?: number | null;
  delivery_type?: string | null;
  subtotal_amount: Money;
  tax_amount: Money;
  discount_amount: Money;
  shipping_cost: Money;
  tip_amount?: Money;
  grand_total: Money;
  total_paid: Money;
  remaining_balance?: Money;
  payment_form?: string | null;
  active_financial_split_id?: number | null;
  payments: ReadonlyArray<{ state: string }>;
  dispatch_notes: ReadonlyArray<{ status: string }>;
  /** Un link activo cobra un monto fijo: quitar el envío lo descuadraría. */
  payment_links: ReadonlyArray<{ status: string }>;
  /** `isOrderInvoiceLocked` — documento de venta vigente (con número). */
  invoice_locked: boolean;
}

export type OrderTableAssignmentBlockReason =
  | 'order_closed'
  | 'service_order'
  | 'in_dispatch'
  | 'shipping_with_payments'
  | 'shipping_with_invoice'
  | 'shipping_with_split'
  | 'shipping_with_credit'
  | 'shipping_with_payment_link';

export type OrderTableAssignmentPlan =
  | {
      allowed: true;
      /** `true` ⇒ se quita el envío y se recalcula el total. */
      remove_shipping: boolean;
      /** Sin actividad financiera: es seguro limpiar la dirección de envío. */
      clear_shipping_address: boolean;
      shipping_cost: number;
      current_grand_total: number;
      new_grand_total: number;
      /** Solo cuando `remove_shipping`: el saldo baja exactamente el envío. */
      new_remaining_balance: number | null;
    }
  | {
      allowed: false;
      reason: OrderTableAssignmentBlockReason;
      message: string;
      shipping_cost: number;
      current_grand_total: number;
    };

const num = (value: Money): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};

const formatCop = (value: number): string =>
  `$${Math.round(value).toLocaleString('es-CO')}`;

export function planOrderTableAssignment(
  order: OrderTableAssignmentSnapshot,
): OrderTableAssignmentPlan {
  const shippingCost = roundMoney(num(order.shipping_cost));
  const currentGrandTotal = roundMoney(num(order.grand_total));
  const blocked = (
    reason: OrderTableAssignmentBlockReason,
    message: string,
  ): OrderTableAssignmentPlan => ({
    allowed: false,
    reason,
    message,
    shipping_cost: shippingCost,
    current_grand_total: currentGrandTotal,
  });

  if (TABLE_ASSIGNMENT_LOCKED_STATES.has(order.state)) {
    return blocked(
      'order_closed',
      'Solo se puede asignar mesa a órdenes abiertas (no despachadas, pendientes de entrega, entregadas, finalizadas, canceladas ni reembolsadas).',
    );
  }
  if (order.service_session_id != null) {
    return blocked(
      'service_order',
      'Esta orden pertenece a una atención de estación de servicio; no se le puede asignar mesa.',
    );
  }

  const hasDispatch = order.dispatch_notes.some(
    (d) => !INERT_DISPATCH_NOTE_STATES.has(d.status),
  );
  if (hasDispatch) {
    return blocked(
      'in_dispatch',
      'La orden ya tiene una remisión de despacho confirmada (va en ruta de entrega). Anúlala antes de pasarla a mesa.',
    );
  }

  const hasPayments =
    num(order.total_paid) > 0 ||
    order.payments.some((p) => !INERT_PAYMENT_STATES.has(p.state));
  const hasPaymentLink = order.payment_links.some(
    (l) => !INERT_PAYMENT_LINK_STATES.has(l.status),
  );
  const isCredit = order.payment_form === '2';
  const hasSplit = order.active_financial_split_id != null;
  const hasFinancialActivity =
    hasPayments || order.invoice_locked || hasSplit || isCredit || hasPaymentLink;

  if (shippingCost > 0 && hasFinancialActivity) {
    const keep = `Tiene un envío de ${formatCop(shippingCost)}`;
    if (order.invoice_locked) {
      return blocked(
        'shipping_with_invoice',
        `${keep} y ya tiene factura emitida. Para no descuadrar la factura, anúlala con nota crédito antes de pasarla a mesa.`,
      );
    }
    if (hasPayments) {
      return blocked(
        'shipping_with_payments',
        `${keep} y ya tiene pagos o abonos. Para no descuadrar la caja, el envío no se puede quitar: reversa el pago antes de pasarla a mesa.`,
      );
    }
    if (hasSplit) {
      return blocked(
        'shipping_with_split',
        `${keep} y tiene cuentas divididas activas. Cobra o deshaz la división antes de pasarla a mesa.`,
      );
    }
    if (hasPaymentLink) {
      return blocked(
        'shipping_with_payment_link',
        `${keep} y un link de pago activo por el total con envío. Cancela el link antes de pasarla a mesa.`,
      );
    }
    return blocked(
      'shipping_with_credit',
      `${keep} y es una venta a crédito con plan de cuotas; el envío no se puede quitar desde aquí.`,
    );
  }

  if (shippingCost > 0) {
    const totals = {
      subtotal: num(order.subtotal_amount),
      tax: num(order.tax_amount),
      discount: num(order.discount_amount),
      tip: num(order.tip_amount),
    };
    // La fórmula única manda cuando reproduce el total guardado. Si la
    // cabecera no cuadra con ella (orden histórica o de otro canal), solo se
    // resta el envío: quitar el domicilio nunca mueve otro concepto.
    const formulaMatches =
      Math.abs(
        computeOrderGrandTotal({ ...totals, shipping: shippingCost }) -
          currentGrandTotal,
      ) < 0.01;
    const newGrandTotal = formulaMatches
      ? computeOrderGrandTotal({ ...totals, shipping: 0 })
      : roundMoney(Math.max(0, currentGrandTotal - shippingCost));
    return {
      allowed: true,
      remove_shipping: true,
      clear_shipping_address: true,
      shipping_cost: shippingCost,
      current_grand_total: currentGrandTotal,
      new_grand_total: newGrandTotal,
      // Delta, como `repriceOpenAccountAfterItemChange`: un saldo que la
      // orden llevaba en 0 (checkout sin contraentrega, borradores) sigue en 0.
      new_remaining_balance: roundMoney(
        Math.max(0, num(order.remaining_balance) - (currentGrandTotal - newGrandTotal)),
      ),
    };
  }

  return {
    allowed: true,
    remove_shipping: false,
    clear_shipping_address: !hasFinancialActivity,
    shipping_cost: 0,
    current_grand_total: currentGrandTotal,
    new_grand_total: currentGrandTotal,
    new_remaining_balance: null,
  };
}
