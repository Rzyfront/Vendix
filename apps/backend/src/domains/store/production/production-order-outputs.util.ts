import { Prisma } from '@prisma/client';
import { mergeConsumptions, type LineConsumption } from './production-order-lines.util';

/**
 * QUI-1013 fase 2 — one `production_order_outputs` row per delivery of a
 * production order (every `complete()`, partial or full), with its real date,
 * plus the supplies it consumed (`production_order_output_lines`). The plant
 * reports add these rows by `produced_at`, so a partial production counts in
 * the period where it happened instead of the order's last delivery.
 *
 * Insert-only. Written inside the `complete()` transaction, so a delivery and
 * its row commit or roll back together.
 */

type Decimalish = Prisma.Decimal | number | string | null | undefined;

/** Order columns read before the delivery is applied. */
export interface OutputOrderSnapshot {
  id: number;
  store_id: number;
  plant_id?: number | null;
  planned_qty: Decimalish;
  planned_cost?: Decimalish;
  /** Accumulated BEFORE this delivery. */
  produced_qty?: Decimalish;
  /** Accumulated BEFORE this delivery. */
  actual_cost?: Decimalish;
  /** Date of the previous delivery (NULL when this is the first one). */
  produced_at?: Date | null;
}

interface OutputRow {
  store_id: number;
  production_order_id: number;
  plant_id: number | null;
  produced_qty: Prisma.Decimal;
  standard_cost: Prisma.Decimal | null;
  actual_cost: Prisma.Decimal;
  produced_at: Date;
}

interface OutputLineRow {
  store_id: number;
  output_id: number;
  plant_id: number | null;
  component_product_id: number;
  consumed_qty: Prisma.Decimal;
  total_cost: Prisma.Decimal;
  produced_at: Date;
}

/**
 * Minimal transaction client. Narrow on purpose: the write must not depend on
 * a regenerated Prisma client (same convention as the order columns read
 * through casts in `ProductionOrdersService`).
 */
export interface OutputWriter {
  production_order_outputs: {
    count(args: { where: { production_order_id: number } }): Promise<number>;
    create(args: { data: OutputRow; select: { id: true } }): Promise<{ id: number }>;
  };
  production_order_output_lines: {
    createMany(args: { data: OutputLineRow[] }): Promise<{ count: number }>;
  };
  production_order_lines: {
    findMany(args: {
      where: { order_id: number };
      select: { component_product_id: true; consumed_qty: true; total_cost: true };
    }): Promise<Array<{ component_product_id: number; consumed_qty: Decimalish; total_cost: Decimalish }>>;
  };
}

const num = (v: Decimalish) => (v == null ? 0 : Number(v));
const dec = (n: number) => new Prisma.Decimal(n.toFixed(4));

/** Planned cost of `qty` units: planned_cost × qty / planned_qty (NULL without a plan). */
export function standardCostFor(order: OutputOrderSnapshot, qty: number): number | null {
  const plannedQty = num(order.planned_qty);
  if (order.planned_cost == null || plannedQty <= 0) return null;
  return (num(order.planned_cost) * qty) / plannedQty;
}

async function insertOutput(
  tx: OutputWriter,
  order: OutputOrderSnapshot,
  p: {
    producedQty: number;
    actualCost: number;
    producedAt: Date;
    lines: Array<{ component_product_id: number; consumed_qty: number; total_cost: number }>;
  },
): Promise<void> {
  const plantId = order.plant_id ?? null;
  const standard = standardCostFor(order, p.producedQty);
  const output = await tx.production_order_outputs.create({
    data: {
      store_id: order.store_id,
      production_order_id: order.id,
      plant_id: plantId,
      produced_qty: dec(p.producedQty),
      standard_cost: standard == null ? null : dec(standard),
      actual_cost: dec(p.actualCost),
      produced_at: p.producedAt,
    },
    select: { id: true },
  });
  const lines = p.lines.filter((l) => l.consumed_qty > 0);
  if (lines.length === 0) return;
  await tx.production_order_output_lines.createMany({
    data: lines.map((l) => ({
      store_id: order.store_id,
      output_id: output.id,
      plant_id: plantId,
      component_product_id: l.component_product_id,
      consumed_qty: dec(l.consumed_qty),
      total_cost: dec(l.total_cost),
      produced_at: p.producedAt,
    })),
  });
}

/**
 * Records one delivery. Call it inside the `complete()` transaction BEFORE the
 * order lines accumulate this delivery's consumption.
 *
 * An order that already produced before this table existed has no rows yet:
 * its previous production (order totals and lines as they stand) is carried
 * over first as one row dated at its last `produced_at`, the only date known
 * for it. Later deliveries then add on top, each on its own date.
 */
export async function recordProductionOutput(
  tx: OutputWriter,
  order: OutputOrderSnapshot,
  delivery: {
    producedQty: number;
    actualCost: number;
    consumptions: LineConsumption[];
    producedAt?: Date;
  },
): Promise<void> {
  const priorQty = num(order.produced_qty);
  if (priorQty > 0) {
    const existing = await tx.production_order_outputs.count({
      where: { production_order_id: order.id },
    });
    if (existing === 0) {
      const priorLines = await tx.production_order_lines.findMany({
        where: { order_id: order.id },
        select: { component_product_id: true, consumed_qty: true, total_cost: true },
      });
      await insertOutput(tx, order, {
        producedQty: priorQty,
        actualCost: num(order.actual_cost),
        producedAt: order.produced_at ?? new Date(),
        lines: priorLines.map((l) => ({
          component_product_id: l.component_product_id,
          consumed_qty: num(l.consumed_qty),
          total_cost: num(l.total_cost),
        })),
      });
    }
  }

  await insertOutput(tx, order, {
    producedQty: delivery.producedQty,
    actualCost: delivery.actualCost,
    producedAt: delivery.producedAt ?? new Date(),
    lines: mergeConsumptions(delivery.consumptions).map((c) => ({
      component_product_id: c.component_product_id,
      consumed_qty: c.consumed_qty,
      total_cost: Number(c.cost_snapshot?.total_cost ?? 0),
    })),
  });
}
