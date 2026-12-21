/**
 * QUI-1333 — cuántas unidades de una línea se pueden elegir al cancelarla.
 *
 * Espejo de `partialCancelBlockReason` del backend: una línea por peso, con
 * unidades reembolsadas o con una adición cobrada por línea solo se cancela
 * entera (1 = sin selector, flujo de siempre). En el resto, de 1 a su
 * cantidad. Módulo puro (sin Angular) para probarlo sin TestBed.
 */
export interface CancellableUnitsLine {
  quantity?: number | string | null;
  weight?: number | string | null;
  refunded_qty?: number | null;
  order_item_options?: ReadonlyArray<{ scope?: string | null } | null> | null;
}

export function partialCancelMaxUnits(line: CancellableUnitsLine | null | undefined): number {
  const qty = Math.floor(Number(line?.quantity ?? 0));
  if (!Number.isFinite(qty) || qty <= 1) return 1;
  if (Number(line?.weight ?? 0) > 0) return 1;
  if ((line?.refunded_qty ?? 0) > 0) return 1;
  if (line?.order_item_options?.some((o) => o?.scope === 'per_line')) return 1;
  return qty;
}

/**
 * Campos de cantidad del body de cancelación. Sin selector (línea de 1 unidad
 * o que solo se cancela entera): nada extra, el flujo de siempre. Con
 * selector: las unidades elegidas y la cantidad que se vio, para que un doble
 * clic (o un cambio desde otro equipo) no cancele de más; elegir todas sigue
 * siendo la cancelación de siempre del lado del servidor.
 */
export function partialCancelFields(
  lineQuantity: number,
  units: number | null | undefined,
): { quantity?: number; expected_quantity?: number } {
  const qty = Math.floor(Number(lineQuantity));
  if (units == null || !(qty > 1) || !(units >= 1)) return {};
  return { quantity: Math.min(qty, Math.floor(units)), expected_quantity: qty };
}
