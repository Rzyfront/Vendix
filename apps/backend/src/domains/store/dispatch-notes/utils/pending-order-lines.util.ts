/**
 * Regla única de «línea despachable pendiente»: no cancelada y con unidades sin
 * remisión. La usan la creación (`createFromOrder` sin líneas explícitas) y las
 * vistas previas que la anticipan, así que lo previsto es lo que se crea.
 */
export interface DispatchableOrderLine {
  id: number;
  quantity: unknown;
  /** Una línea cancelada conserva su cantidad: lo cancelado no se entrega. */
  cancelled_at?: Date | string | null;
}

/** Unidades de cada línea de la orden que ya llevan sus remisiones vigentes. */
export function dispatchedUnitsByLine(
  notes: ReadonlyArray<{
    dispatch_note_items?: ReadonlyArray<{
      sales_order_item_id: number | null;
      dispatched_quantity: unknown;
    }> | null;
  }>,
): Map<number, number> {
  const units = new Map<number, number>();
  for (const note of notes) {
    for (const item of note.dispatch_note_items ?? []) {
      if (item.sales_order_item_id == null) continue;
      units.set(
        item.sales_order_item_id,
        (units.get(item.sales_order_item_id) ?? 0) +
          Number(item.dispatched_quantity ?? 0),
      );
    }
  }
  return units;
}

export function pendingOrderLines<T extends DispatchableOrderLine>(
  lines: ReadonlyArray<T>,
  dispatched: ReadonlyMap<number, number>,
): Array<T & { pending: number }> {
  return lines
    .filter((line) => !line.cancelled_at)
    .map((line) => ({
      ...line,
      pending: Number(line.quantity ?? 0) - (dispatched.get(line.id) ?? 0),
    }))
    .filter((line) => line.pending > 0);
}

export function pendingUnits(
  lines: ReadonlyArray<{ pending: number }>,
): number {
  return lines.reduce((sum, line) => sum + line.pending, 0);
}

/** La orden tiene líneas y todas están canceladas. */
export function isEveryLineCancelled(
  lines: ReadonlyArray<Pick<DispatchableOrderLine, 'cancelled_at'>>,
): boolean {
  return lines.length > 0 && lines.every((line) => !!line.cancelled_at);
}

export const EVERY_LINE_CANCELLED_MESSAGE =
  'Todos sus productos están cancelados: no hay nada que despachar';
