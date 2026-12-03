import type { OrderLineBreakdown } from '../../interfaces/order.interface';

/**
 * Resúmenes compactos de la fila de ítem en celular (items-orden-stitch,
 * ronda 2). La fila móvil no pinta chips ni desglose: muestra un resumen
 * corto («3 opciones») y el precio total; el detalle va en el tooltip.
 */
export interface OrderItemDetailInput {
  attributes: ReadonlyArray<{ name?: string | null; value: string }>;
  promotion?: string | null;
  priceTier?: string | null;
  /** Texto ya armado de «Descontó N unid. de stock (paquete x M)». */
  packageStock?: string | null;
}

export interface OrderItemDetailSummary {
  label: string;
  hint: string;
}

export function buildOrderItemDetailSummary(
  input: OrderItemDetailInput,
): OrderItemDetailSummary | null {
  const options = input.attributes.map((a) => (a.name ? `${a.name}: ${a.value}` : a.value));
  const others: string[] = [];
  if (input.promotion) others.push(`Promoción: ${input.promotion}`);
  if (input.priceTier) others.push(`Tarifa: ${input.priceTier}`);
  if (input.packageStock) others.push(input.packageStock);

  const parts = [...options, ...others];
  if (parts.length === 0) return null;

  const n = parts.length;
  const label =
    others.length === 0
      ? `${n} ${n === 1 ? 'opción' : 'opciones'}`
      : `${n} ${n === 1 ? 'detalle' : 'detalles'}`;
  return { label, hint: parts.join(' · ') };
}

/** Desglose del total de la línea en una sola frase, para el tooltip. */
export function buildOrderItemPriceHint(
  line: OrderLineBreakdown | null | undefined,
  format: (amount: number) => string,
  fallback?: { quantity: string; unitPrice: number },
): string {
  if (!line) {
    return fallback ? `${fallback.quantity} x ${format(fallback.unitPrice)}` : '';
  }
  const hasDiscount = line.discount > 0;
  if (line.taxes.length === 0 && !hasDiscount) return 'Sin impuesto';

  const parts: string[] = [];
  if (hasDiscount && (line.total_before_discount ?? 0) > line.total) {
    parts.push(`Antes: ${format(line.total_before_discount as number)}`);
  }
  parts.push(`Base: ${format(line.base)}`);
  if (hasDiscount) parts.push(`Descuento: -${format(line.discount)}`);
  for (const tax of line.taxes) parts.push(`${tax.name}: ${format(tax.amount)}`);
  return parts.join(' · ');
}

/**
 * Desglose corto bajo el total en celular (diseño móvil): «Sin impuesto», o
 * «Base …» y una segunda línea con el impuesto (su nombre si es uno solo,
 * «Imp.» sumado si son varios) o el descuento si no hay impuesto. Máximo dos
 * líneas para que todas las filas midan igual; el resto va en el tooltip.
 */
export function buildOrderItemPriceLines(
  line: OrderLineBreakdown | null | undefined,
  format: (amount: number) => string,
  fallback?: { quantity: string; unitPrice: number },
): string[] {
  if (!line) {
    return fallback ? [`${fallback.quantity} x ${format(fallback.unitPrice)}`] : [];
  }
  const hasDiscount = line.discount > 0;
  if (line.taxes.length === 0 && !hasDiscount) return ['Sin impuesto'];

  const lines = [`Base ${format(line.base)}`];
  if (line.taxes.length === 1) {
    lines.push(`${line.taxes[0].name} ${format(line.taxes[0].amount)}`);
  } else if (line.taxes.length > 1) {
    lines.push(`Imp. ${format(line.tax_total)}`);
  } else {
    lines.push(`Desc. -${format(line.discount)}`);
  }
  return lines;
}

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
 * Chip de respaldo de la línea de chips en celular (ronda 3): toda fila
 * lleva su línea secundaria. Si la línea no tiene estado de cocina,
 * producción, entrega, reembolso ni anulación, muestra su cita (servicios)
 * o un chip neutro «Sin estado» (en escritorio esa celda muestra «—»).
 * Con varias citas candidatas (emparejamiento ambiguo) no atribuye ninguna:
 * cuenta las citas del servicio y las lista en la ayuda.
 */
export function buildOrderItemFallbackChip(
  booking: OrderItemFallbackBooking | readonly OrderItemFallbackBooking[] | null | undefined,
  formatDate: (date: string) => string,
): OrderItemFallbackChip {
  if (isBookingList(booking)) {
    if (booking.length === 0) return buildOrderItemFallbackChip(null, formatDate);
    const list = booking
      .map(
        (b) =>
          `${formatDate(b.date)} de ${b.start_time} a ${b.end_time} (${bookingStatusLabel(b.status)})`,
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
    return {
      label: 'Sin estado',
      icon: 'minus-circle',
      hint: 'Este ítem no pasa por cocina ni producción y no tiene cita',
    };
  }
  const date = formatDate(booking.date);
  const status = bookingStatusLabel(booking.status);
  return {
    label: `Cita · ${date} ${booking.start_time}`,
    icon: 'calendar',
    hint: `Servicio con cita el ${date}, de ${booking.start_time} a ${booking.end_time}. Estado: ${status}`,
  };
}

function isBookingList(
  value: OrderItemFallbackBooking | readonly OrderItemFallbackBooking[] | null | undefined,
): value is readonly OrderItemFallbackBooking[] {
  return Array.isArray(value);
}

function bookingStatusLabel(status: string): string {
  return BOOKING_STATUS_LABELS[status] ?? status;
}
