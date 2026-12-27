/**
 * D.4 (CP-pos-order-flows-remediation) — espejo frontend del recálculo de
 * totales que el backend aplica al cancelar un ítem
 * (`OrderFlowService.cancelOrderItem` / `cancelDeliveredOrderItem`).
 *
 * Reglas copiadas literalmente del backend (no "parecidas"):
 *  - Base viva = Σ `total_price` + Σ `order_item_taxes[].tax_amount` de las
 *    líneas activas (`cancelled_at IS NULL`) excluyendo la línea objetivo.
 *    NUNCA `tax_amount_item` (F-082: mezcla convenciones por unidad/línea).
 *  - Propina porcentual (`tip_type === 'percentage'`, `tip_value > 0`) se
 *    re-deriva sobre la base viva con el mismo redondeo del cobro
 *    (`Math.round((raw + EPSILON) * 100) / 100`). Fija o sin tipo: se respeta
 *    el `tip_amount` persistido.
 *  - Nuevo total = max(0, subtotal + impuesto + envío + propina − descuento).
 *    Al cancelar lo entregado, el descuento guardado en la línea sale con ella.
 *
 * Módulo puro (sin imports de Angular) para que los specs puedan importarlo
 * sin levantar el TestBed.
 */

export type ItemCancellationDestination = 'waste' | 'reuse';

/** Mínimo que el preview necesita de cada línea (ambos carriles la cumplen). */
export interface CancellationPreviewLine {
  id: number;
  /** QUI-1333 — unidades de la línea (para la cancelación parcial). */
  quantity?: number | string | null;
  /** QUI-1333 — precio por unidad y escala: lo que queda = `unit_price × unidades`. */
  unit_price?: number | string | null;
  price_unit_quantity?: number | string | null;
  weight?: number | string | null;
  discount_amount?: number | string | null;
  total_price: number | string;
  cancelled_at?: string | null;
  order_item_taxes?: Array<{
    tax_amount?: number | string | null;
    tax_rate?: number | string | null;
  } | null> | null;
}

/** Mínimo que el preview necesita del Order cargado (valores vivos). */
export interface CancellationPreviewOrder {
  shipping_cost?: number | string | null;
  discount_amount?: number | string | null;
  tip_amount?: number | string | null;
  tip_type?: string | null;
  tip_value?: number | string | null;
}

export interface ItemCancellationPreview {
  liveSubtotal: number;
  liveTax: number;
  currentTip: number;
  newTip: number;
  tipRederived: boolean;
  previewTotal: number;
}

function toNum(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Espejo exacto de `OrderFlowService.rederivePercentageTip` (D.4, F-001).
 * Retorna null cuando la propina NO se re-deriva (fija, sin tipo, o
 * porcentaje no positivo) y el caller debe conservar el monto persistido.
 */
export function rederivePercentageTip(
  tipType: string | null | undefined,
  tipValue: number | string | null | undefined,
  subtotal: number,
  tax: number,
): number | null {
  if (tipType !== 'percentage') return null;
  const pct = Number(tipValue ?? 0);
  if (!(pct > 0)) return null;
  const raw = (Number(subtotal || 0) + Number(tax || 0)) * (pct / 100);
  return Math.round((raw + Number.EPSILON) * 100) / 100;
}

const round2 = (n: number): number =>
  Number.isFinite(n) ? Math.round(n * 100) / 100 : 0; // = roundMoney2 del backend

/** Espejo de `resolveLineUnits` del backend (peso, escala o cantidad pura). */
function lineUnits(quantity: number, line: CancellationPreviewLine): number {
  const weight = toNum(line.weight);
  if (weight > 0) return weight;
  const scale = toNum(line.price_unit_quantity);
  const units = scale > 1 ? quantity / scale : quantity;
  return units > 0 ? units : 0;
}

/**
 * QUI-1333 — espejo exacto de `splitLineForPartialCancel` del backend: lo que
 * queda de la línea tras cancelar unidades. Total = `round2(unit_price ×
 * unidades restantes)` (sin `unit_price`, la parte proporcional); descuento
 * propio proporcional a la nueva base; cada impuesto = `round2(base_neta ×
 * tarifa)`.
 */
export function keptPartialLineAmounts(
  line: CancellationPreviewLine,
  keepUnits: number,
): { totalPrice: number; taxRows: number[] } {
  const qty = Math.floor(toNum(line.quantity));
  const oldTotal = toNum(line.total_price);
  const unitPrice = toNum(line.unit_price);
  const keep = qty > 0 ? keepUnits / qty : 1;
  const totalPrice =
    unitPrice > 0 ? round2(unitPrice * lineUnits(keepUnits, line)) : round2(oldTotal * keep);
  const ratio = oldTotal > 0 ? totalPrice / oldTotal : keep;
  const oldDiscount = line.discount_amount != null ? toNum(line.discount_amount) : null;
  const newDiscount =
    oldDiscount != null ? round2(Math.min(totalPrice, oldDiscount * ratio)) : null;
  const oldNet = oldTotal - (oldDiscount ?? 0);
  const newNet = totalPrice - (newDiscount ?? 0);
  const taxRows = (line.order_item_taxes ?? []).map((row) => {
    const rate = toNum(row?.tax_rate);
    const effective = rate > 0 ? rate : oldNet > 0 ? toNum(row?.tax_amount) / oldNet : 0;
    return round2(newNet * effective);
  });
  return { totalPrice, taxRows };
}

/**
 * Totales previstos tras cancelar `targetItemId`. Lee los valores vivos del
 * Order ya cargado en la página (el payload de cancelación NO trae totales).
 * Retorna null si la línea objetivo no está en la lista (sin base que
 * excluir no hay preview honesto que mostrar).
 */
export function previewItemCancellation(
  lines: CancellationPreviewLine[],
  targetItemId: number,
  order: CancellationPreviewOrder,
  /**
   * QUI-1333 — unidades canceladas de la línea objetivo. Ausente o ≥ su
   * cantidad = la línea entera. Menos: la línea sigue con la parte de las
   * unidades restantes, con la misma fórmula del backend
   * (`keptPartialLineAmounts` = `splitLineForPartialCancel`).
   */
  cancelUnits?: number | null,
  /** QUI-1440 — producto ya entregado: su descuento sale con la línea entera. */
  delivered = false,
): ItemCancellationPreview | null {
  if (!lines.some((line) => line.id === targetItemId)) return null;
  let liveSubtotal = 0;
  let liveTax = 0;
  let discount = toNum(order.discount_amount);
  for (const line of lines) {
    if (line.cancelled_at != null) continue;
    if (line.id === targetItemId) {
      const qty = Math.floor(toNum(line.quantity));
      if (cancelUnits == null || !(qty > 1) || cancelUnits >= qty) {
        if (delivered) discount = round2(Math.max(0, discount - toNum(line.discount_amount)));
        continue;
      }
      const kept = keptPartialLineAmounts(line, qty - Math.max(1, Math.floor(cancelUnits)));
      liveSubtotal += kept.totalPrice;
      for (const tax of kept.taxRows) liveTax += tax;
      continue;
    }
    liveSubtotal += toNum(line.total_price);
    for (const row of line.order_item_taxes ?? []) liveTax += toNum(row?.tax_amount);
  }
  const currentTip = toNum(order.tip_amount);
  const rederived = rederivePercentageTip(
    order.tip_type ?? null,
    order.tip_value ?? null,
    liveSubtotal,
    liveTax,
  );
  const newTip = rederived ?? currentTip;
  const previewTotal = Math.max(
    0,
    liveSubtotal + liveTax + toNum(order.shipping_cost) + newTip - discount,
  );
  return { liveSubtotal, liveTax, currentTip, newTip, tipRederived: rederived != null, previewTotal };
}

/**
 * Destino del modal → `cancellation_type` canónico del seam de cancelación.
 * Sin decisión de destino (plato sin disparar o ticket aún pendiente) se
 * omite; el backend resuelve `before_fire` o retorno automático según KDS.
 */
export function cancellationTypeForDestination(
  destination: ItemCancellationDestination,
  needsDisposition: boolean,
): 'after_fire_reused' | 'after_fire_waste' | undefined {
  if (!needsDisposition) return undefined;
  return destination === 'reuse' ? 'after_fire_reused' : 'after_fire_waste';
}
