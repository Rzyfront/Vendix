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

/**
 * Chip de respaldo de la línea de chips en celular (ronda 3): toda fila
 * lleva su línea secundaria. Si la línea no tiene estado de cocina,
 * producción, entrega, reembolso ni anulación, muestra su cita (servicios)
 * o un chip neutro «Sin estado» (en escritorio esa celda muestra «—»).
 */
export function buildOrderItemFallbackChip(
  booking: OrderItemFallbackBooking | null | undefined,
  formatDate: (date: string) => string,
): OrderItemFallbackChip {
  if (!booking) {
    return {
      label: 'Sin estado',
      icon: 'minus-circle',
      hint: 'Este ítem no pasa por cocina ni producción y no tiene cita',
    };
  }
  const date = formatDate(booking.date);
  const status = BOOKING_STATUS_LABELS[booking.status] ?? booking.status;
  return {
    label: `Cita · ${date} ${booking.start_time}`,
    icon: 'calendar',
    hint: `Servicio con cita el ${date}, de ${booking.start_time} a ${booking.end_time}. Estado: ${status}`,
  };
}
