import type { ReturnNote, UndeliveredReturn } from './undelivered-return.util';

/**
 * Una nota hecha a mano desde la factura puede llevar lo que volvió de la ruta sin
 * ser justo la nota de esa devolución: mezcla otros productos, junta varias
 * entregas o lleva solo una parte. Aquí se decide qué unidades de cada devolución
 * lleva y cuánto valen: solo eso baja la deuda.
 */

export interface ManualReturnItem {
  order_item_id: number | null;
  source_invoice_item_id: number;
  quantity: number;
}

export interface ManualReturnLink {
  return_id: number;
  /** Valor de esas unidades dentro de la nota, con impuestos. */
  amount: number;
  items: ManualReturnItem[];
}

export interface ManualNoteLine {
  source_invoice_item_id: number;
  quantity: number;
  /** Total de la línea con impuestos. */
  total_amount: number;
}

const units = (value: number): number => Math.round(value * 10_000) / 10_000;

export function planManualNote(input: {
  invoice_id: number;
  returns: readonly UndeliveredReturn[];
  lines: readonly ManualNoteLine[];
  /** Unidades de los reembolsos que la persona incluyó: su dinero ya se devolvió. */
  refunded: ReadonlyArray<{ order_item_id: number; quantity: number }>;
}): {
  links: ManualReturnLink[];
  /** Nota sin aceptar de una entrega que ya lleva parte de estas unidades. */
  repeated: ReturnNote | null;
} {
  const open = input.returns.filter(
    (row) => !row.replaced && row.proposal?.invoice.id === input.invoice_id,
  );
  const refunded = new Map<number, number>();
  for (const { order_item_id, quantity } of input.refunded) {
    refunded.set(order_item_id, (refunded.get(order_item_id) ?? 0) + quantity);
  }
  const links = new Map<number, { cents: number; items: ManualReturnItem[] }>();
  let repeated: ReturnNote | null = null;

  for (const line of input.lines) {
    if (line.quantity <= 0) continue;
    const source_id = line.source_invoice_item_id;
    const candidates = open.flatMap((row) =>
      row
        .proposal!.items.filter((item) => item.source_invoice_item_id === source_id)
        .map((item) => ({
          row,
          quantity: Number(item.quantity),
          order_item_id: row.proposal!.order_items?.[source_id] ?? null,
        })),
    );
    const noted = input.returns
      .flatMap((row) => row.noted_lines ?? [])
      .filter((item) => item.source_invoice_item_id === source_id && item.note.status !== 'accepted');
    const line_ids = new Set(
      [...candidates, ...noted].flatMap((item) => item.order_item_id ?? []),
    );
    let left = line.quantity;
    for (const id of line_ids) {
      const taken = Math.min(refunded.get(id) ?? 0, left);
      refunded.set(id, (refunded.get(id) ?? 0) - taken);
      left = units(left - taken);
    }

    const pending = candidates.reduce((sum, item) => sum + item.quantity, 0);
    if (noted.length > 0 && left > units(pending)) repeated ??= noted[0].note;

    // Acumulado, para que las partes de una línea sumen justo su total.
    const centsAt = (quantity: number) =>
      Math.round((line.total_amount * 100 * quantity) / line.quantity);
    let used = 0;
    for (const { row, quantity, order_item_id } of candidates) {
      const taken = units(Math.min(quantity, left - used));
      if (taken <= 0) continue;
      const link = links.get(row.id) ?? { cents: 0, items: [] };
      link.cents += centsAt(used + taken) - centsAt(used);
      link.items.push({ order_item_id, source_invoice_item_id: source_id, quantity: taken });
      links.set(row.id, link);
      used = units(used + taken);
    }
  }
  return {
    links: [...links].map(([return_id, { cents, items }]) => ({
      return_id,
      amount: cents / 100,
      items,
    })),
    repeated,
  };
}

/** Las unidades guardadas en `dispatch_return_manual_notes.items`. */
export function readManualItems(value: unknown): ManualReturnItem[] {
  return Array.isArray(value) ? (value as ManualReturnItem[]) : [];
}
