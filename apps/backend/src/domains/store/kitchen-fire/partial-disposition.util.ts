/**
 * QUI-1333 — cancelación parcial de un plato preparado ya disparado.
 *
 * Al cancelar N de Q unidades de una línea que cocina ya consumió, se dispone
 * (reuso o merma) solo la parte proporcional de lo consumido por ESE ticket.
 * Esa disposición parcial queda en `audit_logs` con la acción
 * `PARTIAL_DISPOSITION_ACTION`; toda lectura posterior de lo consumido
 * (`KitchenFireService.findTicketConsumedLeaves`, que alimenta la disposición
 * completa desde la orden, desde cocina y desde el reembolso) descuenta lo ya
 * dispuesto, así la suma de las partes nunca devuelve más de lo que salió.
 *
 * Módulo puro: sin Prisma ni Nest, para probarlo sin dobles.
 */

export const PARTIAL_DISPOSITION_ACTION = 'order_item.prepared_disposition_partial';

type Decimalish = { toString(): string } | number | string | null | undefined;

/** Fila de consumo (`inventory_transactions`, `quantity_change < 0`). */
export interface ConsumedRow {
  product_id: number;
  product_variant_id: number | null;
  quantity_change: number;
  unit_cost: Decimalish;
  total_cost: Decimalish;
}

/** Hoja ya dispuesta por una cancelación parcial (metadata del audit). */
export interface DisposedLeaf {
  product_id: number;
  product_variant_id: number | null;
  quantity: number;
  total_cost?: number;
}

/** Hoja a disponer en esta cancelación parcial. */
export interface PartialLeaf {
  product_id: number;
  product_variant_id: number | null;
  quantity: number;
  unit_cost: number;
  total_cost: number;
  unknown_cost: boolean;
}

const keyOf = (productId: number, variantId: number | null | undefined): string =>
  `${productId}:${variantId ?? 'base'}`;

const num = (value: Decimalish): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};

const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

/**
 * Lee las hojas de los `metadata.leaves` de los audits parciales. Ignora
 * filas mal formadas (nunca lanza: es una lectura defensiva de JSON).
 */
export function disposedLeavesFromAudits(
  audits: ReadonlyArray<{ metadata: unknown }>,
): DisposedLeaf[] {
  const out: DisposedLeaf[] = [];
  for (const row of audits) {
    const leaves = (row.metadata as { leaves?: unknown } | null)?.leaves;
    if (!Array.isArray(leaves)) continue;
    for (const raw of leaves) {
      const leaf = raw as Partial<DisposedLeaf> | null;
      const productId = Number(leaf?.product_id);
      const quantity = Number(leaf?.quantity);
      if (!Number.isInteger(productId) || !(quantity > 0)) continue;
      out.push({
        product_id: productId,
        product_variant_id: leaf?.product_variant_id ?? null,
        quantity,
        total_cost: num(leaf?.total_cost),
      });
    }
  }
  return out;
}

/**
 * Resta de las filas de consumo lo ya dispuesto en cancelaciones parciales,
 * por producto/variante. Cada fila baja su cantidad (y su costo en la misma
 * proporción, a su costo unitario histórico); las filas que quedan en 0 se
 * descartan. No muta la entrada.
 */
export function netConsumedOfPartialDispositions<T extends ConsumedRow>(
  rows: ReadonlyArray<T>,
  disposed: ReadonlyArray<DisposedLeaf>,
): T[] {
  if (disposed.length === 0) return [...rows];
  const pending = new Map<string, number>();
  for (const leaf of disposed) {
    const key = keyOf(leaf.product_id, leaf.product_variant_id);
    pending.set(key, (pending.get(key) ?? 0) + leaf.quantity);
  }
  const out: T[] = [];
  for (const row of rows) {
    const key = keyOf(row.product_id, row.product_variant_id);
    const qty = Math.abs(row.quantity_change);
    const toSubtract = Math.min(qty, pending.get(key) ?? 0);
    if (toSubtract <= 0) {
      out.push(row);
      continue;
    }
    pending.set(key, (pending.get(key) ?? 0) - toSubtract);
    const left = qty - toSubtract;
    if (left <= 0) continue;
    const totalCost = num(row.total_cost);
    const unitCost = row.unit_cost != null ? num(row.unit_cost) : qty > 0 ? totalCost / qty : 0;
    out.push({
      ...row,
      quantity_change: -left,
      total_cost: row.total_cost == null ? row.total_cost : round4(unitCost * left),
    });
  }
  return out;
}

/**
 * Parte proporcional (`cancelUnits / liveUnits`) de lo consumido que aún no se
 * dispuso, agrupada por producto/variante. Las cantidades de stock son enteras:
 * se redondean HACIA ABAJO (r3 MINOR-1: nunca se devuelve al stock lo que
 * consumieron los platos que siguen vivos) y la última cancelación (la de la
 * línea entera) o el reembolso se lleva el resto, así la suma converge exacta.
 */
export function proportionalPartialLeaves(
  rows: ReadonlyArray<ConsumedRow>,
  cancelUnits: number,
  liveUnits: number,
): PartialLeaf[] {
  if (!(cancelUnits > 0) || !(liveUnits > 0)) return [];
  const units = Math.min(cancelUnits, liveUnits);
  const groups = new Map<
    string,
    { product_id: number; product_variant_id: number | null; quantity: number; cost: number; unknown: boolean }
  >();
  for (const row of rows) {
    const key = keyOf(row.product_id, row.product_variant_id);
    const g = groups.get(key) ?? {
      product_id: row.product_id,
      product_variant_id: row.product_variant_id ?? null,
      quantity: 0,
      cost: 0,
      unknown: false,
    };
    g.quantity += Math.abs(row.quantity_change);
    g.cost += num(row.total_cost);
    if (row.total_cost == null) g.unknown = true;
    groups.set(key, g);
  }
  const out: PartialLeaf[] = [];
  for (const g of groups.values()) {
    // Aritmética entera (sin `× ratio` en coma flotante: 3 × 2/3 no siempre da 2).
    const quantity = Math.floor((g.quantity * units) / liveUnits);
    if (quantity <= 0) continue;
    const unitCost = g.quantity > 0 ? g.cost / g.quantity : 0;
    const totalCost = round4(unitCost * quantity);
    out.push({
      product_id: g.product_id,
      product_variant_id: g.product_variant_id,
      quantity,
      unit_cost: unitCost,
      total_cost: totalCost,
      unknown_cost: g.unknown || totalCost <= 0,
    });
  }
  return out;
}
