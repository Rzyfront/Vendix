/**
 * Números de serie de una recepción por remisión.
 *
 * El servidor exige, al confirmar la remisión, un serial por cada unidad de los
 * productos que lo llevan (`SERIAL_REQUIRED_001`). Estas funciones dicen cuáles
 * faltan ANTES de crear nada y arman lo que viaja en la confirmación.
 */

/** Producto (o variante) de la compra que lleva número de serie. */
export interface ReceiptSerialLine {
  /** `${product_id}-${product_variant_id || 0}`: suma las líneas repetidas. */
  key: string;
  product_id: number;
  product_variant_id: number | null;
  product_name: string;
  /** Unidades de existencias que entran: 1 docena son 12 seriales. */
  quantity: number;
}

/** Seriales capturados por producto, con la clave de {@link ReceiptSerialLine}. */
export type ReceiptSerialsMap = Map<string, string[]>;

interface SerialCartItem {
  product?: { id?: number | null; name?: string | null } | null;
  variant?: { id?: number | null; name?: string | null } | null;
  quantity: number;
  is_prebulk?: boolean;
}

interface SerialPreviewItem {
  product_id: number;
  requires_serial_numbers?: boolean;
  purchase_factor?: number;
}

interface SerialConflict {
  line_index: number;
  product_id?: number;
  product_variant_id?: number | null;
  product_name?: string;
  requires_serial_numbers?: boolean;
  purchase_factor?: number;
}

interface SerialOrderItem {
  id: number;
  product_id: number;
  product_variant_id?: number | null;
  quantity_ordered?: number | string | null;
  quantity_received?: number | string | null;
  purchase_factor?: number;
}

interface SerialNoteItem {
  id: number;
  purchase_order_item_id?: number | null;
  dispatched_quantity: number | string;
}

export interface ReceiptSerialsBody {
  item_serials: Array<{
    dispatch_note_item_id: number;
    serial_numbers: string[];
  }>;
}

/**
 * Números de serie que lleva una cantidad comprada: uno por unidad de
 * existencias. `purchase_factor` lo manda el servidor (1 docena = 12).
 */
export function serialUnits(
  quantity: number | string | null | undefined,
  purchase_factor: number | null | undefined,
): number {
  return Math.round((Number(quantity) || 0) * (Number(purchase_factor) || 1));
}

const keyOf = (product_id: number, variant_id?: number | null): string =>
  `${product_id}-${variant_id || 0}`;

/**
 * Líneas del carrito que llevan número de serie. Quién lo lleva lo dice el
 * servidor (vista previa de costos) y no el carrito, que puede ser viejo. Una
 * línea nueva cuyo código ya es de un producto con serial también cuenta: la
 * cantidad se le suma a ese producto.
 */
export function cartSerialLines(
  items: ReadonlyArray<SerialCartItem> | null | undefined,
  preview: ReadonlyArray<SerialPreviewItem> | null | undefined,
  conflicts: ReadonlyArray<SerialConflict> | null | undefined,
): ReceiptSerialLine[] {
  const factors = new Map(
    (preview ?? [])
      .filter((p) => p.requires_serial_numbers)
      .map((p) => [p.product_id, p.purchase_factor]),
  );
  const lines = new Map<string, ReceiptSerialLine>();

  (items ?? []).forEach((item, index) => {
    let product_id: number | null | undefined;
    let variant_id: number | null | undefined;
    let name: string | null | undefined;
    let factor: number | undefined;
    if (item.product?.id && !item.is_prebulk) {
      if (!factors.has(item.product.id)) return;
      factor = factors.get(item.product.id);
      product_id = item.product.id;
      variant_id = item.variant?.id;
      name = [item.product.name, item.variant?.name].filter(Boolean).join(' · ');
    } else {
      const match = (conflicts ?? []).find(
        (c) => c.line_index === index && c.requires_serial_numbers,
      );
      product_id = match?.product_id;
      variant_id = match?.product_variant_id;
      name = match?.product_name;
      factor = match?.purchase_factor;
    }
    const quantity = serialUnits(item.quantity, factor);
    if (!product_id || quantity <= 0) return;

    const key = keyOf(product_id, variant_id);
    const current = lines.get(key);
    if (current) {
      current.quantity += quantity;
      return;
    }
    lines.set(key, {
      key,
      product_id,
      product_variant_id: variant_id ?? null,
      product_name: name || 'Producto',
      quantity,
    });
  });

  return Array.from(lines.values());
}

/** «Faltan números de serie: 3 de «A», 1 de «B».» o `null` si no falta nada. */
export function missingSerialsMessage(
  lines: ReadonlyArray<{ name: string; needed: number; captured: number }>,
): string | null {
  const missing = lines
    .filter((l) => l.captured < l.needed)
    .map((l) => `${l.needed - l.captured} de «${l.name}»`);
  return missing.length
    ? `Faltan números de serie: ${missing.join(', ')}.`
    : null;
}

/**
 * Reparte lo capturado por producto entre las líneas de la orden, en orden de
 * id. Lo que ya se recibió de una línea gastó sus primeros seriales: al
 * reintentar solo se devuelven los de lo pendiente.
 */
export function allocateSerialsToOrderItems(
  orderItems: ReadonlyArray<SerialOrderItem> | null | undefined,
  serials: ReceiptSerialsMap,
): Map<number, string[]> {
  const result = new Map<number, string[]>();
  if (serials.size === 0) return result;

  const used = new Map<string, number>();
  const sorted = [...(orderItems ?? [])].sort((a, b) => a.id - b.id);
  for (const item of sorted) {
    const key = keyOf(item.product_id, item.product_variant_id);
    const captured = serials.get(key);
    if (!captured?.length) continue;
    const start = used.get(key) ?? 0;
    const end = start + serialUnits(item.quantity_ordered, item.purchase_factor);
    used.set(key, end);
    const own = captured.slice(
      start + serialUnits(item.quantity_received, item.purchase_factor),
      end,
    );
    if (own.length) result.set(item.id, own);
  }
  return result;
}

/**
 * Cuerpo de la confirmación: cada línea de la remisión con los seriales de SU
 * línea de la orden. `undefined` cuando no hay ninguno.
 */
export function buildReceiptSerialsBody(
  noteItems: ReadonlyArray<SerialNoteItem> | null | undefined,
  serialsByOrderItem: ReadonlyMap<number, string[]>,
  orderItems: ReadonlyArray<{ id?: number; purchase_factor?: number }>,
): ReceiptSerialsBody | undefined {
  const factors = new Map(orderItems.map((o) => [o.id, o.purchase_factor]));
  const item_serials: ReceiptSerialsBody['item_serials'] = [];
  for (const item of noteItems ?? []) {
    if (item.purchase_order_item_id == null) continue;
    const serials = serialsByOrderItem.get(item.purchase_order_item_id);
    if (!serials?.length) continue;
    item_serials.push({
      dispatch_note_item_id: item.id,
      serial_numbers: serials.slice(
        0,
        serialUnits(
          item.dispatched_quantity,
          factors.get(item.purchase_order_item_id),
        ),
      ),
    });
  }
  return item_serials.length ? { item_serials } : undefined;
}
