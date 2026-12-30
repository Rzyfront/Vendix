import type { OrderEvent } from '../../interfaces/order.interface';
import type { IconName } from '../../../../../../shared/components/icon/icons.registry';

/**
 * Historial de auditoría inmutable de la orden — presentación pura (sin DI)
 * de los eventos nuevos (`order_created`, `state_forced`, `order_updated`,
 * `item_added`, `item_removed`, `item_updated`) y de los filtros por tipo.
 */

export type OrderHistoryFilter = 'all' | 'state' | 'items' | 'payments' | 'edits';

export const ORDER_HISTORY_FILTERS: ReadonlyArray<{
  value: OrderHistoryFilter;
  label: string;
  icon: IconName;
}> = [
  { value: 'all', label: 'Todo', icon: 'list' },
  { value: 'state', label: 'Estados', icon: 'git-branch' },
  { value: 'items', label: 'Ítems', icon: 'package' },
  { value: 'payments', label: 'Pagos', icon: 'credit-card' },
  { value: 'edits', label: 'Ediciones', icon: 'pencil' },
];

const CATEGORY_BY_TYPE: Record<string, Exclude<OrderHistoryFilter, 'all'>> = {
  order_created: 'state',
  order_scheduled: 'state',
  order_continued: 'state',
  state_changed: 'state',
  state_forced: 'state',
  item_added: 'items',
  item_removed: 'items',
  item_updated: 'items',
  item_price_overridden: 'items',
  item_cancelled: 'items',
  item_outcome_explained: 'items',
  item_ready: 'items',
  item_delivered: 'items',
  kitchen_delivered: 'items',
  item_auto_delivery_failed: 'items',
  item_awaiting_confirmation: 'items',
  item_delivery_reverted: 'items',
  return_decided: 'items',
  replacement_delivered: 'items',
  replacement_cancelled: 'items',
  kitchen_fired: 'items',
  kitchen_corrected: 'items',
  payment_registered: 'payments',
  payment_cancelled: 'payments',
  payment_report_corrected: 'payments',
  refund_created: 'payments',
  refund_resolved: 'payments',
  refund_discounted: 'payments',
  balance_adjusted: 'payments',
  credit_debt_reduced: 'payments',
  invoice_issued: 'payments',
  lodging_deposit_received: 'payments',
  lodging_deposit_applied: 'payments',
  lodging_deposit_retained: 'payments',
  order_updated: 'edits',
  customer_changed: 'edits',
  seller_changed: 'edits',
  shipping_assigned: 'edits',
  shipping_price_overridden: 'edits',
};

/** Categoría de filtro del evento; lo desconocido solo aparece en «Todo». */
export function orderEventCategory(
  evt: Pick<OrderEvent, 'event_type'>,
): Exclude<OrderHistoryFilter, 'all'> | null {
  return CATEGORY_BY_TYPE[evt.event_type] ?? null;
}

export function matchesOrderHistoryFilter(
  evt: Pick<OrderEvent, 'event_type'>,
  filter: OrderHistoryFilter,
): boolean {
  return filter === 'all' || orderEventCategory(evt) === filter;
}

/**
 * Orden anterior al historial inmutable: fila de `audit_logs` que el backend
 * antepone como `legacy_audit`. Devuelve la fila cruda para etiquetarla con el
 * mismo texto de siempre; `null` en cualquier otro evento.
 */
export function legacyAuditRow(
  evt: Pick<OrderEvent, 'event_type' | 'payload'>,
): Record<string, unknown> | null {
  if (evt.event_type !== 'legacy_audit') return null;
  const row = evt.payload?.['audit_log'];
  return row && typeof row === 'object' ? (row as Record<string, unknown>) : {};
}

const FIELD_LABELS: Record<string, string> = {
  customer_alias: 'Nombre del cliente',
  notes: 'Nota del cliente',
  internal_notes: 'Nota interna',
  currency: 'Moneda',
  subtotal_amount: 'Subtotal',
  discount_amount: 'Descuento',
  tax_amount: 'Impuestos',
  shipping_cost: 'Envío',
  shipping_tax_amount: 'Impuesto del envío',
  tip_amount: 'Propina',
  grand_total: 'Total',
  coupon_code: 'Cupón',
  delivery_type: 'Tipo de entrega',
  shipping_method_id: 'Método de envío',
  shipping_rate_id: 'Tarifa de envío',
  shipping_address_id: 'Dirección de envío',
  billing_address_id: 'Dirección de facturación',
  payment_form: 'Forma de pago',
  credit_type: 'Tipo de crédito',
  tip_waiter_id: 'Mesero de la propina',
  estimated_ready_at: 'Hora estimada de preparación',
  estimated_delivered_at: 'Hora estimada de entrega',
  claimed_by_carrier_user_id: 'Repartidor',
  product_variant_id: 'Variante',
  quantity: 'Cantidad',
  unit_price: 'Precio unitario',
  tax_amount_item: 'Impuesto',
  total_price: 'Total de la línea',
};

/** Campos que solo existen en el ítem o que cambian de nombre en él. */
const ITEM_FIELD_LABELS: Record<string, string> = {
  notes: 'Nota del ítem',
  is_takeaway: 'Para llevar',
  discount_amount: 'Descuento del ítem',
};

const MONEY_FIELDS = new Set([
  'subtotal_amount',
  'discount_amount',
  'tax_amount',
  'shipping_cost',
  'shipping_tax_amount',
  'tip_amount',
  'grand_total',
  'unit_price',
  'tax_amount_item',
  'total_price',
]);

const DATE_FIELDS = new Set(['estimated_ready_at', 'estimated_delivered_at']);

const DELIVERY_TYPE_LABELS: Record<string, string> = {
  pickup: 'Recoger en tienda',
  home_delivery: 'Domicilio',
  direct_delivery: 'Entrega directa',
  dine_in: 'En el local',
  other: 'Otro',
};

/** QUI-1378 — lo que se aclaró de un producto entregado y cancelado. */
const EXPLAINED_OUTCOME_LABELS: Partial<Record<string, string>> = {
  returned: 'Volvió a inventario',
  lost: 'Se dio de baja o se perdió',
  other: 'Otra explicación',
};

const CHANNEL_LABELS: Record<string, string> = {
  pos: 'POS',
  ecommerce: 'Tienda online',
  agent: 'Asistente',
  whatsapp: 'WhatsApp',
  marketplace: 'Marketplace',
};

/** Textos largos se recortan en la píldora; el completo va en el tooltip. */
export const ORDER_HISTORY_PILL_MAX = 40;

export interface OrderHistoryChangeView {
  field: string;
  label: string;
  from: string;
  to: string;
  /** Texto completo para el tooltip cuando algún valor se recortó. */
  full: string | null;
}

export interface OrderHistoryFormatters {
  money: (amount: number | string) => string;
  date: (iso: string) => string;
}

function shorten(text: string): string {
  return text.length > ORDER_HISTORY_PILL_MAX
    ? `${text.slice(0, ORDER_HISTORY_PILL_MAX - 1)}…`
    : text;
}

export function formatOrderHistoryValue(
  field: string,
  value: unknown,
  fmt: OrderHistoryFormatters,
  /** Nombre legible congelado en el evento (`from_label`/`to_label`). */
  label?: unknown,
): string {
  if (value === null || value === undefined || value === '') return 'vacío';
  if (typeof label === 'string' && label.trim()) return label.trim();
  if (MONEY_FIELDS.has(field) && (typeof value === 'number' || typeof value === 'string')) {
    return fmt.money(value);
  }
  if (DATE_FIELDS.has(field) && typeof value === 'string') return fmt.date(value);
  if (field === 'delivery_type' && typeof value === 'string') {
    return DELIVERY_TYPE_LABELS[value] ?? value;
  }
  if (field.endsWith('_id') && typeof value === 'number') return `#${value}`;
  if (typeof value === 'boolean') return value ? 'Sí' : 'No';
  return String(value);
}

/** Cambios campo a campo de un `order_updated` / `item_updated`. */
export function orderEventChanges(
  evt: Pick<OrderEvent, 'payload'> & Partial<Pick<OrderEvent, 'event_type'>>,
  fmt: OrderHistoryFormatters,
): OrderHistoryChangeView[] {
  const raw = evt.payload?.['changes'];
  if (!Array.isArray(raw)) return [];
  const isItem = evt.event_type === 'item_updated';
  return raw
    .filter(
      (c): c is {
        field: string;
        from: unknown;
        to: unknown;
        from_label?: unknown;
        to_label?: unknown;
      } =>
        !!c && typeof c === 'object' && typeof (c as { field?: unknown }).field === 'string',
    )
    .map((c) => {
      const label =
        (isItem ? ITEM_FIELD_LABELS[c.field] : undefined) ?? FIELD_LABELS[c.field] ?? c.field;
      const from = formatOrderHistoryValue(c.field, c.from, fmt, c.from_label);
      const to = formatOrderHistoryValue(c.field, c.to, fmt, c.to_label);
      const truncated =
        from.length > ORDER_HISTORY_PILL_MAX || to.length > ORDER_HISTORY_PILL_MAX;
      return {
        field: c.field,
        label,
        from: shorten(from),
        to: shorten(to),
        full: truncated ? `${label}: «${from}» → «${to}»` : null,
      };
    });
}

/** Motivo registrado en el evento (forzado, quitar ítems…), si existe. */
export function orderEventReason(
  evt: Pick<OrderEvent, 'payload'> & Partial<Pick<OrderEvent, 'event_type'>>,
): string | null {
  // El `reason` del precio manual es un código interno: el título ya lo dice.
  if (evt.event_type === 'shipping_price_overridden') return null;
  const reason = evt.payload?.['reason'];
  return typeof reason === 'string' && reason.trim() ? reason.trim() : null;
}

/** «1 × Camiseta: se repuso» por cada producto de la devolución (QUI-1402). */
function returnedLines(raw: unknown): string {
  return (Array.isArray(raw) ? (raw as Record<string, unknown>[]) : [])
    .map((line) => {
      const decided =
        line['decision'] === 'replace'
          ? line['replacement_status'] === 'pending' ? 'por reponer' : 'se repuso'
          : line['decision'] === 'customer_assumes' ? 'lo asumió el cliente' : 'una parte del dinero';
      return `${line['quantity']} × ${line['product_name']}: ${decided}`;
    })
    .join(', ');
}

function sellerLabel(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/**
 * Título de los eventos del historial de auditoría. Devuelve null para los
 * tipos que ya titula `orderEventLabel`.
 */
export function auditEventLabel(
  evt: Pick<OrderEvent, 'event_type' | 'from_state' | 'to_state' | 'payload'>,
  stateLabel: (state: string | null | undefined) => string,
  /** Formatea fechas en la zona horaria de la tienda (pedido programado). */
  fmt?: Pick<OrderHistoryFormatters, 'date'>,
): string | null {
  const payload = evt.payload ?? {};
  const productName =
    typeof payload['product_name'] === 'string' ? payload['product_name'] : 'ítem';
  switch (evt.event_type) {
    case 'order_created': {
      const channel = typeof payload['channel'] === 'string' ? payload['channel'] : '';
      const channelLabel = CHANNEL_LABELS[channel] ?? channel;
      return channelLabel ? `Orden creada — ${channelLabel}` : 'Orden creada';
    }
    case 'seller_changed': {
      const from = sellerLabel(payload['from_label']);
      const to = sellerLabel(payload['to_label']);
      if (from && to) return `Vendedor cambiado de ${from} a ${to}`;
      if (to) return `Vendedor asignado: ${to}`;
      return 'Vendedor cambiado';
    }
    case 'order_scheduled': {
      const start = payload['scheduled_start'];
      return typeof start === 'string' && fmt
        ? `Pedido programado — ${fmt.date(start)}`
        : 'Pedido programado';
    }
    case 'state_forced':
      return payload['forced'] === true
        ? `Estado forzado: ${stateLabel(evt.from_state)} → ${stateLabel(evt.to_state)}`
        : `Cambio manual de estado: ${stateLabel(evt.from_state)} → ${stateLabel(evt.to_state)}`;
    case 'order_updated': {
      const count = Array.isArray(payload['changes']) ? payload['changes'].length : 0;
      return count === 1 ? 'Orden editada — 1 campo' : `Orden editada — ${count} campos`;
    }
    case 'item_added': {
      const qty = payload['quantity'];
      return typeof qty === 'number'
        ? `Ítem agregado — ${qty} × ${productName}`
        : `Ítem agregado — ${productName}`;
    }
    case 'item_outcome_explained': {
      const outcome = EXPLAINED_OUTCOME_LABELS[String(payload['outcome'])];
      const note = typeof payload['note'] === 'string' ? payload['note'].trim() : '';
      const detail = [outcome, note].filter(Boolean).join(': ');
      return `Aclaró qué pasó con ${productName}${detail ? ` — ${detail}` : ''}`;
    }
    case 'item_cancelled': {
      // QUI-1333 — cancelación parcial: cuántas de cuántas. La línea entera
      // conserva el título de siempre («Ítem cancelado»).
      if (payload['partial'] !== true) return null;
      const cancelled = payload['quantity_cancelled'];
      const before = payload['quantity_before'];
      const after = payload['quantity_after'];
      if (typeof cancelled !== 'number' || typeof before !== 'number') {
        return 'Ítem cancelado parcialmente';
      }
      const rest = typeof after === 'number' ? ` (quedan ${after})` : '';
      return `Ítem cancelado parcialmente — ${cancelled} de ${before} × ${productName}${rest}`;
    }
    case 'return_decided': {
      const lines = returnedLines(payload['lines']);
      return lines ? `Devolución registrada — ${lines}` : null;
    }
    case 'replacement_delivered':
    case 'replacement_cancelled': {
      if (typeof payload['product_name'] !== 'string') return null;
      const title =
        evt.event_type === 'replacement_delivered' ? 'Reposición entregada' : 'Ya no se repone';
      return `${title} — ${payload['quantity']} × ${productName}`;
    }
    case 'item_removed':
      return `Ítem quitado — ${productName}`;
    case 'item_updated':
      return `Ítem modificado — ${productName}`;
    default:
      return null;
  }
}

/**
 * QUI-1357 — título del precio de un ítem cambiado a mano: producto, precio
 * cobrado y el anterior si quedó guardado. El motivo y quién lo hizo los pinta
 * la línea del historial. `null` para otros tipos.
 */
export function itemPriceOverrideEventLabel(
  evt: Pick<OrderEvent, 'event_type' | 'amount' | 'payload'>,
  formatAmount: (amount: number | string | null | undefined) => string,
): string | null {
  if (evt.event_type !== 'item_price_overridden') return null;
  const payload = evt.payload ?? {};
  const name = payload['product_name'];
  const previous = payload['previous_price'];
  const product = typeof name === 'string' && name ? ` — ${name}` : '';
  const charged = evt.amount != null ? `: ${formatAmount(evt.amount)}` : '';
  const before =
    typeof previous === 'number' || (typeof previous === 'string' && previous !== '')
      ? ` (antes ${formatAmount(previous)})`
      : '';
  return `Precio modificado${product}${charged}${before}`;
}

/**
 * pos-envio-flujo — título del precio de envío puesto a mano: valor cobrado y
 * el que calculó el servidor (o «sin cálculo disponible»). Quién y cuándo los
 * pinta la línea del historial (actor + fecha del evento). `null` para otros
 * tipos.
 */
export function shippingOverrideEventLabel(
  evt: Pick<OrderEvent, 'event_type' | 'amount' | 'payload'>,
  formatAmount: (amount: number | string | null | undefined) => string,
): string | null {
  if (evt.event_type !== 'shipping_price_overridden') return null;
  const payload = evt.payload ?? {};
  const charged = payload['charged_cost'] ?? evt.amount;
  const calculated = payload['calculated_cost'];
  const calculatedText =
    typeof calculated === 'number' || (typeof calculated === 'string' && calculated !== '')
      ? `calculado ${formatAmount(calculated)}`
      : 'sin cálculo disponible';
  const chargedText =
    typeof charged === 'number' || typeof charged === 'string'
      ? `: ${formatAmount(charged)}`
      : '';
  // P2-2 r2 — sin precio escrito por el cajero: el cobro llegó con un costo
  // distinto del que recalculó el servidor; no se rotula «a mano».
  if (payload['reason'] === 'cost_mismatch') {
    return `Precio de envío distinto del recalculado${chargedText} (${calculatedText})`;
  }
  return `Precio de envío puesto a mano${chargedText} (${calculatedText})`;
}

/** QUI-1458 — qué espera una línea para entregarse sola (`item_awaiting_confirmation`). */
export function awaitingDeliveryLabel(waitsFor: unknown): string {
  if (waitsFor === 'payment') return 'Se entrega automáticamente al cobrar';
  if (waitsFor === 'sent') return 'Se entrega automáticamente al enviar el pedido';
  return 'Pedido por QR: se entrega al enviarse o cobrarse';
}
