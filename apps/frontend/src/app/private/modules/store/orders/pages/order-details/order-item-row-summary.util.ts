import type { BadgeVariant } from '../../../../../../shared/components/badge/badge.component';
import type { OrderLineBreakdown } from '../../interfaces/order.interface';
import { isTimelessBooking } from '../../../../../../shared/utils/booking-note.util';
import { panelClock } from '../../../../../../shared/utils/panel-reading.util';

/**
 * Datos visibles de la fila de ítem del detalle de orden (items-orden-stitch).
 * Regla de la ronda r2 del PR #1539: lo que develop mostraba como texto se
 * sigue viendo en todos los tamaños (celular incluido); nada queda solo en un
 * tooltip ni escondido detrás de un resumen o de una cadena de prioridad.
 */

// ── Desglose del total de la línea ───────────────────────────────────────

export interface OrderItemPriceRow {
  label: string;
  /** Monto con signo: el descuento llega negativo. */
  amount: number;
  tone: 'base' | 'discount' | 'tax' | 'total';
}

export interface OrderItemPriceRows {
  /** Total con impuesto antes de la promo (se muestra tachado) o null. */
  before: number | null;
  rows: OrderItemPriceRow[];
}

/**
 * Desglose persistido de la línea con los rótulos de develop (fix F-136):
 * «Sin impuesto» es la base, luego el descuento, cada impuesto con su nombre
 * y «Con impuesto» es el total. Siempre completo: sin resumir impuestos ni
 * omitir el descuento.
 */
export function buildOrderItemPriceRows(line: OrderLineBreakdown): OrderItemPriceRows {
  const rows: OrderItemPriceRow[] = [{ label: 'Sin impuesto', amount: line.base, tone: 'base' }];
  if (line.discount > 0) {
    rows.push({ label: 'Descuento', amount: -line.discount, tone: 'discount' });
  }
  for (const tax of line.taxes) {
    rows.push({ label: tax.name, amount: tax.amount, tone: 'tax' });
  }
  rows.push({ label: 'Con impuesto', amount: line.total, tone: 'total' });

  const before =
    line.discount > 0 && (line.total_before_discount ?? 0) > line.total
      ? (line.total_before_discount as number)
      : null;
  return { before, rows };
}

// ── Estados de la línea (columna «Cocina / Estado» o «Estado») ──────────

/** Cabecera de la columna de estado: solo un restaurante habla de cocina/KDS (QUI-1210). */
export function buildOrderItemStatusColumnHeader(isRestaurant: boolean): {
  label: string;
  hint: string;
} {
  return isRestaurant
    ? {
        label: 'Cocina / Estado',
        hint: 'Por dónde sale cada ítem: directo del stock, por la pantalla de cocina (KDS) o por producción, y en qué va',
      }
    : {
        label: 'Estado',
        hint: 'Por dónde sale cada ítem (directo del stock o por producción) y en qué va',
      };
}

export type OrderItemStateChipKind =
  | 'kitchen'
  | 'destination'
  | 'production'
  | 'selected'
  | 'delivered'
  | 'refunded'
  | 'cancelled'
  | 'fallback';

export interface OrderItemStateChip {
  kind: OrderItemStateChipKind;
  testId: string;
  variant: BadgeVariant;
  icon: string;
  label: string;
  /** Ayuda del tooltip. Si hay `at`, la plantilla le añade la fecha (`date: 'short'`). */
  hint: string;
  at?: string | null;
  hintEnd?: string;
  /** `data-production-status` del chip de la orden de producción. */
  productionStatus?: string;
  /** Fuerza el foco aunque no haya `hint` (el chip de respaldo). Los chips con `hint` siempre lo reciben. */
  focusable?: boolean;
}

export interface OrderItemStateInput {
  /** Estado de cocina del plato ya disparado (null si no pasó por cocina). */
  kitchen: {
    physical: boolean;
    label: string;
    variant: BadgeVariant;
    ticketId?: number | null;
  } | null;
  destination: string | null | undefined;
  production: {
    number: string;
    status: string;
    statusText: string;
    variant: BadgeVariant;
  } | null;
  selectedForFire: boolean;
  deliveredAt: string | null | undefined;
  refund: { refundedQty: number; quantity: number; isFull: boolean; isNcCovered: boolean };
  cancelledAt: string | null | undefined;
  /** Chip que se muestra solo si la línea no tiene ningún otro estado. */
  fallback: OrderItemFallbackChip;
}

/**
 * Todos los estados de la línea, juntos (como develop): cocina o destino,
 * orden de producción, selección para el lote, entregado, reembolsado y
 * cancelado. No hay prioridad que esconda uno detrás de otro; el respaldo
 * aparece solo cuando no hay ningún otro estado.
 */
export function buildOrderItemStateChips(input: OrderItemStateInput): OrderItemStateChip[] {
  const chips: OrderItemStateChip[] = [];
  const { kitchen, production } = input;

  if (kitchen) {
    chips.push({
      kind: 'kitchen',
      testId: 'order-item-kitchen-state',
      variant: kitchen.variant,
      icon: 'chef-hat',
      // Develop nombraba las dos cosas en cocina física: el destino (KDS) y el
      // estado del plato. Se conservan ambas palabras en el mismo chip.
      label: `${kitchen.physical ? 'Cocina (KDS)' : 'KDS'} · ${kitchen.label}`,
      hint:
        (kitchen.physical
          ? 'Estado del plato en cocina'
          : 'Estado del plato en la pantalla de cocina (KDS)') +
        (kitchen.ticketId ? `, comanda #${kitchen.ticketId}` : ''),
    });
  } else if (input.destination === 'stock') {
    chips.push({
      kind: 'destination',
      testId: 'order-item-destination',
      variant: 'neutral',
      icon: 'package',
      label: 'Directo · Stock',
      hint: 'Sale directo del inventario, sin pasar por cocina',
    });
  } else if (input.destination === 'kds') {
    chips.push({
      kind: 'destination',
      testId: 'order-item-destination',
      // QUI-1014: a destination is not a state; destinations are neutral and
      // only states carry the shared color (amber = en preparación).
      variant: 'neutral',
      icon: 'chef-hat',
      label: 'KDS',
      hint: 'Va a la pantalla de cocina (KDS); todavía no se ha enviado',
    });
  } else if (input.destination === 'production') {
    // Develop mostraba el destino «Producción» y, además, la orden de producción
    // cuando existe. Se conservan los dos: la palabra «Producción» no puede
    // quedar solo en el tooltip.
    chips.push({
      kind: 'destination',
      testId: 'order-item-destination',
      variant: 'neutral',
      icon: 'factory',
      label: 'Producción',
      hint: 'Se fabrica por producción',
    });
    if (production) {
      chips.push({
        kind: 'production',
        testId: 'production-order-chip',
        variant: production.variant,
        icon: 'factory',
        label: `${production.number} · ${production.statusText}`,
        hint: `Se fabrica en la orden de producción ${production.number}: ${production.statusText}`,
        productionStatus: production.status,
      });
    }
  }

  if (input.selectedForFire) {
    chips.push({
      kind: 'selected',
      testId: 'order-item-fire-selected',
      variant: 'primary',
      icon: 'list-checks',
      label: 'Seleccionado',
      hint: 'Marcado para enviarse a cocina con «Enviar a cocina» del encabezado',
    });
  }

  if (input.deliveredAt) {
    chips.push({
      kind: 'delivered',
      testId: 'order-item-delivered',
      variant: 'info',
      icon: 'check',
      label: 'Entregado',
      hint: 'Entregado el ',
      at: input.deliveredAt,
    });
  }

  const refund = input.refund;
  if (refund.refundedQty > 0) {
    chips.push({
      kind: 'refunded',
      testId: 'order-item-refunded',
      variant: 'warning',
      icon: 'rotate-ccw',
      label:
        (refund.isFull
          ? 'Reembolsado'
          : `Reembolsado parcial ${refund.refundedQty}/${refund.quantity}`) +
        (refund.isNcCovered ? ' · NC' : ''),
      hint:
        `Reembolsado ${refund.refundedQty} de ${refund.quantity}` +
        (refund.isNcCovered ? ', cubierto por nota crédito (NC)' : ''),
    });
  }

  if (input.cancelledAt) {
    chips.push({
      kind: 'cancelled',
      testId: 'order-item-cancelled',
      variant: 'error',
      icon: 'x-circle',
      label: 'Cancelado',
      hint: 'Cancelado el ',
      at: input.cancelledAt,
      hintEnd: '. No suma al total de la orden',
    });
  }

  if (chips.length === 0) {
    chips.push({
      kind: 'fallback',
      testId: 'order-item-fallback-chip',
      variant: 'neutral',
      icon: input.fallback.icon,
      label: input.fallback.label,
      hint: input.fallback.hint,
      focusable: true,
    });
  }
  return chips;
}

// ── Chip de respaldo (cita del servicio, plato sin enviar o sin estado) ──

export interface OrderItemFallbackBooking {
  date: string;
  start_time: string;
  end_time: string;
  status: string;
}

export interface OrderItemFallbackChip {
  label: string;
  hint: string;
  icon: string;
}

const BOOKING_STATUS_LABELS: Record<string, string> = {
  pending: 'Pendiente',
  confirmed: 'Confirmada',
  in_progress: 'En curso',
  completed: 'Completada',
  cancelled: 'Cancelada',
  no_show: 'No asistió',
};

export interface OrderItemBookingLine {
  id: number;
  product_id?: number | null;
  product_variant_id?: number | null;
}

export interface OrderItemBookingCandidate extends OrderItemFallbackBooking {
  id: number;
  product_id: number;
  product_variant_id?: number | null;
}

/** Cita de la línea: una sola inequívoca, varias candidatas o ninguna. */
export type OrderItemBookingMatch<B extends OrderItemBookingCandidate> =
  | { kind: 'none' }
  | { kind: 'single'; booking: B }
  | { kind: 'ambiguous'; bookings: B[] };

function bookingFitsLine(
  booking: OrderItemBookingCandidate,
  line: OrderItemBookingLine,
): boolean {
  if (line.product_id == null || booking.product_id !== line.product_id) {
    return false;
  }
  return (
    !line.product_variant_id ||
    !booking.product_variant_id ||
    booking.product_variant_id === line.product_variant_id
  );
}

/**
 * Cita(s) de una línea de la orden. El pedido no guarda qué línea originó
 * cada cita (`bookings.cart_item_id` apunta a la línea del carrito y
 * `order_items` no la persiste), así que solo se nombra UNA cita cuando el
 * emparejamiento es inequívoco: la línea tiene una sola cita candidata
 * (mismo producto y variante) y esa cita no encaja en ninguna otra línea.
 * Si no, se devuelven todas las candidatas para no mostrarle a una línea
 * la cita de otra.
 */
export function resolveOrderItemBookings<B extends OrderItemBookingCandidate>(
  line: OrderItemBookingLine,
  lines: readonly OrderItemBookingLine[],
  bookings: readonly B[],
): OrderItemBookingMatch<B> {
  const candidates = bookings.filter((b) => bookingFitsLine(b, line));
  if (candidates.length === 0) return { kind: 'none' };
  if (candidates.length === 1) {
    const [booking] = candidates;
    const sharedWithOtherLine = lines.some(
      (other) => other.id !== line.id && bookingFitsLine(booking, other),
    );
    if (!sharedWithOtherLine) return { kind: 'single', booking };
  }
  return { kind: 'ambiguous', bookings: [...candidates] };
}

/**
 * Chip de respaldo de la columna de estado: toda fila lleva al menos un
 * chip. Si la línea no tiene estado de cocina, producción, entrega,
 * reembolso ni anulación, muestra su cita (servicios), «Pendiente de cocina»
 * (plato que aún puede enviarse: `pendingKitchen`) o un chip neutro
 * «Sin estado». Con varias citas candidatas (emparejamiento ambiguo) no
 * atribuye ninguna: cuenta las citas del servicio y las lista en la ayuda.
 */
export function buildOrderItemFallbackChip(
  booking: OrderItemFallbackBooking | readonly OrderItemFallbackBooking[] | null | undefined,
  formatDate: (date: string) => string,
  options: { pendingKitchen?: boolean } = {},
): OrderItemFallbackChip {
  if (isBookingList(booking)) {
    if (booking.length === 0) return buildOrderItemFallbackChip(null, formatDate, options);
    const list = booking
      .map(
        (b) =>
          `${formatDate(b.date)}${bookingHours(b)} (${bookingStatusLabel(b.status)})`,
      )
      .join('; ');
    return {
      label: booking.length === 1 ? '1 cita del servicio' : `${booking.length} citas del servicio`,
      icon: 'calendar',
      hint:
        'La orden tiene varias líneas o citas de este servicio y no guarda cuál cita es de cada línea. ' +
        `Citas: ${list}`,
    };
  }
  if (!booking) {
    if (options.pendingKitchen) {
      return {
        label: 'Pendiente de cocina',
        icon: 'chef-hat',
        hint: 'Plato aún sin enviar a cocina. Envíalo desde el menú «…» o con «Enviar a cocina» del encabezado',
      };
    }
    return {
      label: 'Sin estado',
      icon: 'minus-circle',
      hint: 'Este ítem no pasa por cocina ni producción y no tiene cita',
    };
  }
  const date = formatDate(booking.date);
  const status = bookingStatusLabel(booking.status);
  // QUI-1152 — un servicio «solo fecha» sin hora elegida no muestra «00:00».
  if (isTimelessBooking(booking.start_time, booking.end_time)) {
    return {
      label: `Cita · ${date}`,
      icon: 'calendar',
      hint: `Servicio con cita el ${date}, sin hora. Estado: ${status}`,
    };
  }
  return {
    label: `Cita · ${date} ${panelClock(booking.start_time)}`,
    icon: 'calendar',
    hint: `Servicio con cita el ${date}, de ${panelClock(booking.start_time)} a ${panelClock(booking.end_time)}. Estado: ${status}`,
  };
}

/** « de 10:00 a 11:00» of a booking; empty for a date-only booking without time. */
function bookingHours(booking: OrderItemFallbackBooking): string {
  return isTimelessBooking(booking.start_time, booking.end_time)
    ? ''
    : ` de ${panelClock(booking.start_time)} a ${panelClock(booking.end_time)}`;
}

function isBookingList(
  value: OrderItemFallbackBooking | readonly OrderItemFallbackBooking[] | null | undefined,
): value is readonly OrderItemFallbackBooking[] {
  return Array.isArray(value);
}

/** Spanish label for a booking status (raw value as fallback). */
export function bookingStatusLabel(status: string): string {
  return BOOKING_STATUS_LABELS[status] ?? status;
}
