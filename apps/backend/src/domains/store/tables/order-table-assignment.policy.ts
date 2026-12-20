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
 * Regla de dinero (no puede descuadrar caja, contabilidad ni factura). Solo
 * se permiten DOS situaciones; cualquier estado intermedio se BLOQUEA con un
 * mensaje que dice qué resolver primero:
 *  (a) Orden SIN actividad financiera → pasa a mesa; si tiene envío, se
 *      quita (con su copia de impuesto) y el total se recalcula con la
 *      fórmula única. Quitar el envío exige `store:orders:update`.
 *  (b) Orden TOTALMENTE pagada, sin envío, sin pagos pendientes ni links
 *      activos → pasa a mesa sin tocar montos; la mesa nace pagada.
 * Bloquea SIEMPRE (con o sin envío): pagos pendientes/autorizados, links de
 * pago activos, abonos parciales, reembolsos, crédito o cartera abierta,
 * cuentas divididas, propina (el cobro de mesa la recalcularía sin ella),
 * remisiones no anuladas (incluido borrador) y órdenes en el pool o
 * reclamadas por un repartidor. Con envío bloquea además cualquier pago o
 * factura (vigente o en borrador): quitar el envío descuadraría lo cobrado o
 * lo facturado. Mismo criterio que `ORD_SHIP_CHARGED_COST_CHANGE_001` y
 * `ORD_INVOICED_LOCKED_001` al cambiar el envío.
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

/**
 * Pagos todavía en proceso: pueden confirmarse después (webhook, comprobante,
 * captura) y cobrar otra vez lo que la mesa ya cobró.
 */
const IN_PROCESS_PAYMENT_STATES: ReadonlySet<string> = new Set(['pending', 'authorized']);

/** Pagos con reembolso: el saldo ya no es el de un cobro limpio. */
const REFUNDED_PAYMENT_STATES: ReadonlySet<string> = new Set([
  'refunded',
  'partially_refunded',
]);

/**
 * Remisiones que no comprometen la entrega. Solo la anulada: un borrador
 * guarda el envío y el total viejos y se confirma al planillarlo.
 */
const INERT_DISPATCH_NOTE_STATES: ReadonlySet<string> = new Set(['voided']);

/** Links de pago que ya no pueden cobrar. */
const INERT_PAYMENT_LINK_STATES: ReadonlySet<string> = new Set(['expired', 'cancelled', 'paid']);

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
  /** Factura de venta en borrador (ya consume consecutivo al crearse). */
  invoice_draft?: boolean;
  /** Cuenta por cobrar abierta de la orden (`credit_sale`/`order`). */
  open_receivable?: boolean;
  /** Pool de repartidores: `!= null` ⇒ visible para reclamarla. */
  dispatch_pool_at?: Date | string | null;
  claimed_by_carrier_user_id?: number | null;
}

export interface OrderTableAssignmentOptions {
  /**
   * `store:orders:update` (como `PATCH /orders/:id/shipping`). Sin él, la
   * asignación que quitaría el envío se bloquea; la que no toca montos no.
   */
  can_remove_shipping: boolean;
}

export type OrderTableAssignmentBlockReason =
  | 'order_closed'
  | 'service_order'
  | 'in_dispatch'
  | 'in_carrier_pool'
  | 'pending_payment'
  | 'payment_link'
  | 'refunded_payment'
  | 'partial_payment'
  | 'split'
  | 'credit'
  | 'tip'
  | 'shipping_with_payments'
  | 'shipping_with_invoice'
  | 'shipping_needs_permission';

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

/**
 * Orden cobrada por completo: hay dinero recibido y no queda saldo. Se mira
 * también `total_paid >= grand_total` porque un checkout sin contraentrega
 * deja `remaining_balance = 0` aunque no haya cobrado nada.
 */
export function isOrderFullyPaid(order: {
  total_paid: Money;
  grand_total: Money;
  remaining_balance?: Money;
}): boolean {
  const paid = roundMoney(num(order.total_paid));
  return (
    paid > 0 &&
    paid >= roundMoney(num(order.grand_total)) - 0.01 &&
    roundMoney(num(order.remaining_balance)) <= 0.01
  );
}

export function planOrderTableAssignment(
  order: OrderTableAssignmentSnapshot,
  options: OrderTableAssignmentOptions,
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

  // ── Despacho: una remisión viva (aun en borrador) o el pool de
  // repartidores siguen prometiendo un domicilio con el envío viejo.
  const hasDispatch = order.dispatch_notes.some(
    (d) => !INERT_DISPATCH_NOTE_STATES.has(d.status),
  );
  if (hasDispatch) {
    return blocked(
      'in_dispatch',
      'La orden tiene una remisión de despacho (en borrador o confirmada) con el envío y el total del domicilio. Anúlala antes de pasarla a mesa.',
    );
  }
  if (order.dispatch_pool_at != null || order.claimed_by_carrier_user_id != null) {
    return blocked(
      'in_carrier_pool',
      order.claimed_by_carrier_user_id != null
        ? 'Un repartidor ya reclamó esta orden para entregarla. Libérala del repartidor antes de pasarla a mesa.'
        : 'La orden está publicada para los repartidores. Retírala del pool de domicilios antes de pasarla a mesa.',
    );
  }

  // ── Dinero en proceso o parcial: bloquea con o sin envío. El cobro de la
  // mesa cobra el total completo y no anula pendientes ni links.
  if (order.payments.some((p) => IN_PROCESS_PAYMENT_STATES.has(p.state))) {
    return blocked(
      'pending_payment',
      'Tiene un pago pendiente; anúlalo o confírmalo antes de pasarla a mesa.',
    );
  }
  if (order.payment_links.some((l) => !INERT_PAYMENT_LINK_STATES.has(l.status))) {
    return blocked(
      'payment_link',
      'Tiene un link de pago activo; cancélalo antes de pasarla a mesa para no cobrarla dos veces.',
    );
  }
  if (order.payments.some((p) => REFUNDED_PAYMENT_STATES.has(p.state))) {
    return blocked(
      'refunded_payment',
      'Tiene pagos reembolsados; termina el reembolso desde el detalle de la orden antes de pasarla a mesa.',
    );
  }
  if (order.active_financial_split_id != null) {
    return blocked(
      'split',
      'Tiene cuentas divididas activas. Cobra o deshaz la división antes de pasarla a mesa.',
    );
  }
  if (order.payment_form === '2' || order.open_receivable === true) {
    return blocked(
      'credit',
      'Es una venta a crédito o tiene una cuenta por cobrar abierta; no se puede pasar a mesa.',
    );
  }

  const hasPayments =
    num(order.total_paid) > 0 ||
    order.payments.some((p) => !INERT_PAYMENT_STATES.has(p.state));
  const fullyPaid = isOrderFullyPaid(order);
  if (hasPayments && !fullyPaid) {
    return blocked(
      'partial_payment',
      'Tiene un abono parcial; cobra el saldo desde el detalle de la orden (o reversa el abono) antes de pasarla a mesa.',
    );
  }
  if (roundMoney(num(order.tip_amount)) > 0) {
    return blocked(
      'tip',
      'Tiene propina registrada; el cobro de la mesa la recalcularía. Quita la propina o cobra la orden desde su detalle.',
    );
  }

  const hasInvoice = order.invoice_locked || order.invoice_draft === true;

  if (shippingCost > 0) {
    const keep = `Tiene un envío de ${formatCop(shippingCost)}`;
    if (hasInvoice) {
      return blocked(
        'shipping_with_invoice',
        order.invoice_locked
          ? `${keep} y ya tiene factura emitida. Para no descuadrar la factura, anúlala con nota crédito antes de pasarla a mesa.`
          : `${keep} y una factura en proceso (borrador). Para no descuadrar la factura, anúlala antes de pasarla a mesa.`,
      );
    }
    if (hasPayments) {
      return blocked(
        'shipping_with_payments',
        `${keep} y ya está pagada. Para no descuadrar la caja, el envío no se puede quitar: reversa el pago antes de pasarla a mesa.`,
      );
    }
    if (!options.can_remove_shipping) {
      return blocked(
        'shipping_needs_permission',
        `${keep}. Pasarla a mesa quita el envío y baja el total; necesitas el permiso para editar órdenes.`,
      );
    }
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
    clear_shipping_address: !hasPayments && !hasInvoice,
    shipping_cost: 0,
    current_grand_total: currentGrandTotal,
    new_grand_total: currentGrandTotal,
    new_remaining_balance: null,
  };
}
