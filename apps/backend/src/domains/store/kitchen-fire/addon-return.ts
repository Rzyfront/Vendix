import { Prisma, refunds_state_enum } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import { restockAtSoldCost } from '../inventory/shared/helpers/restock-at-sold-cost.helper';
import { addReturnedCosts, type CostExit } from '../orders/shared/cost-exit';
import type { ReturnedPart } from '../orders/shared/returned-parts.util';
import { decidedUnitsBack } from '../orders/order-flow/utils/return-decision.util';
import { createAddonStockConverter, expandProduction } from './addon-consumption';

/** Nota del movimiento con que salen y vuelven las adiciones de una línea vendida. */
export const lineAddonsNote = (order_item_id: number, reason: string): string =>
  `Adiciones de la línea ${order_item_id} (${reason})`;

const HOUR_MS = 3_600_000;

/**
 * Movimientos con que salieron las adiciones de una línea. No llevan `order_item_id`:
 * se reconocen por su nota, alrededor del momento en que se descontaron.
 */
export function lineAddonsSold(line: {
  id: number;
  addons_consumed_at: Date | null;
}): Prisma.inventory_transactionsWhereInput {
  const at = line.addons_consumed_at?.getTime() ?? 0;
  return {
    organization_id: RequestContextService.getOrganizationId(),
    created_at: { gte: new Date(at - HOUR_MS), lte: new Date(at + HOUR_MS) },
    notes: { startsWith: `Adiciones de la línea ${line.id} (` },
  };
}

/**
 * Adiciones que salieron con una línea de mostrador, por cantidad de unidades. `null`
 * si nunca se descontaron. La usan la devolución y la reposición (QUI-1402).
 */
export async function stockLineAddonConsumption(
  tx: Prisma.TransactionClient,
  order_item_id: number,
) {
  const line = await tx.order_items.findFirst({
    where: {
      id: order_item_id,
      fulfillment_destination: 'stock',
      addons_consumed_at: { not: null },
    },
    select: {
      id: true,
      product_id: true,
      product_variant_id: true,
      quantity: true,
      addons_consumed_at: true,
      order_item_options: true,
    },
  });
  if (!line?.order_item_options?.length) return null;

  const addonToStock = createAddonStockConverter(tx);
  const of = async (quantity: number) => {
    const { consumption } = await expandProduction(
      [
        {
          id: line.id,
          product_id: line.product_id,
          product_variant_id: line.product_variant_id,
          quantity,
          product_type: null,
          inventory_consumed: true,
          options: line.order_item_options.map((o) => ({ ...o, quantity: Number(o.quantity) })),
        },
      ],
      async () => null,
      async () => [],
      addonToStock,
    );
    return consumption;
  };
  return { line, of };
}

/**
 * QUI-1277 — devuelve al inventario las adiciones de una línea que se
 * descontaron junto con la venta (destino `stock`, `consumeStockLineAddons`).
 * Es el espejo exacto de ese descuento: usa la misma expansión
 * (`expandProduction`), así que lo devuelto en varias partes suma lo que salió
 * y una adición POR LÍNEA vuelve solo con la última unidad.
 *
 * No hace nada si las adiciones nunca se descontaron. Los platos de cocina no
 * pasan por aquí: su consumo queda escrito por línea y lo revierte la
 * disposición del plato. Una línea de producción tampoco: el producto ya se
 * fabricó con sus adiciones dentro.
 *
 * Devuelve el costo de lo que volvió.
 */
export async function restockStockLineAddons(
  tx: Prisma.TransactionClient,
  stockLevelManager: Pick<StockLevelManager, 'updateStock' | 'getDefaultLocationForProduct'>,
  args: {
    order_item_id: number;
    /** Unidades vendidas que vuelven ahora. */
    units: number;
    /** Unidades de la línea ya devueltas antes. */
    units_before?: number;
    reason: string;
    source_module: string;
    user_id?: number | null;
    /**
     * QUI-1419: vuelven al costo con el que salieron y con su capa de costo. `parts` dice
     * de qué salidas son y en `exits` se suma lo que regresa a cada una.
     */
    returned?: { parts: readonly ReturnedPart[]; exits: CostExit[] };
    /** Avisos de existencias que esperan a que la transacción quede. */
    afterCommit?: Array<() => void>;
  },
): Promise<number> {
  const consumedBy = await stockLineAddonConsumption(tx, args.order_item_id);
  if (!consumedBy) return 0;
  const { line } = consumedBy;

  const before = Math.max(0, Number(line.quantity) - (args.units_before ?? 0));
  const after = Math.max(0, before - args.units);
  const kept = await consumedBy.of(after);
  let total_cost = 0;
  for (const component of await consumedBy.of(before)) {
    const stays =
      kept.find(
        (k) => k.product_id === component.product_id && k.variant_id === component.variant_id,
      )?.quantity ?? 0;
    const quantity = component.quantity - stays;
    if (quantity <= 0) continue;
    const location_id = await stockLevelManager.getDefaultLocationForProduct(
      component.product_id,
      component.variant_id ?? undefined,
      tx,
    );
    const params = {
      product_id: component.product_id,
      ...(component.variant_id ? { variant_id: component.variant_id } : {}),
      location_id,
      quantity_change: quantity,
      reason: lineAddonsNote(line.id, args.reason),
      source_module: args.source_module,
      user_id: args.user_id ?? undefined,
      create_movement: true,
      validate_availability: false,
      // Vendido en negativo: se repone sobre el saldo real, sin inventar stock.
      allow_negative: true,
      ...(args.afterCommit ? { afterCommit: args.afterCommit } : {}),
    };
    if (args.returned) {
      const { parts, exits } = args.returned;
      const lots = parts.map((part) => ({ units: part.units, sold: part.addons_sold }));
      const { cost, costs } = await restockAtSoldCost(tx, stockLevelManager, lots, params);
      addReturnedCosts(exits, parts.map((part) => part.addons_exit), costs);
      total_cost += cost;
      continue;
    }
    const moved = await stockLevelManager.updateStock({ ...params, movement_type: 'return' }, tx);
    total_cost += Math.abs(Number(moved?.cost_snapshot?.total_cost ?? 0));
  }
  return total_cost;
}

/**
 * QUI-1277 — unidades de la línea que reembolsos ANTERIORES ya devolvieron al
 * inventario: base `units_before` de `restockStockLineAddons` en un reembolso.
 *
 * Solo cuentan los reembolsos vigentes (`ledger_states`) cuya línea repuso
 * stock (`inventory_action = 'restock'`): una devolución sin reposición o dada
 * de baja no devolvió adiciones, así que no adelanta la de por línea.
 *
 * La orden ya llega bloqueada: el reembolso toma `FOR UPDATE` sobre ella al
 * empezar su transacción (`refund-flow.service.ts`), así que los reembolsos
 * parciales concurrentes ya se serializan. El `FOR UPDATE` de abajo es
 * re-entrante y no agrega espera; solo deja la consulta segura si otro
 * llamador la usa fuera de ese flujo.
 */
export async function restockedRefundUnitsBefore(
  tx: Prisma.TransactionClient,
  args: {
    order_id: number;
    store_id: number;
    order_item_id: number;
    /** Reembolso en curso: sus filas no cuentan como «antes». */
    refund_id: number;
    ledger_states: readonly refunds_state_enum[];
  },
): Promise<number> {
  await tx.$queryRaw`SELECT id FROM orders WHERE id = ${args.order_id} AND store_id = ${args.store_id} FOR UPDATE`;
  const rows = await tx.refund_items.findMany({
    where: {
      order_item_id: args.order_item_id,
      refund_id: { not: args.refund_id },
      inventory_action: 'restock',
      refunds: { state: { in: [...args.ledger_states] } },
    },
    select: { quantity: true },
  });
  return (
    rows.reduce((sum, row) => sum + Number(row.quantity ?? 0), 0) +
    (await restockedDecisionUnits(tx, args.order_item_id, args.ledger_states))
  );
}

/** QUI-1402 — unidades que volvieron a la venta sin devolver su dinero. */
export async function restockedDecisionUnits(
  tx: Prisma.TransactionClient,
  order_item_id: number,
  ledger_states: readonly refunds_state_enum[],
): Promise<number> {
  const rows = (await tx.order_return_decisions?.findMany({ where: { order_item_id } })) ?? [];
  // Los reembolsos solo dicen qué unidad repuso una reposición que «no volvió».
  const refunded = rows.some(
    (row) => row.replacement_status === 'delivered' && row.inventory_action === 'no_return',
  )
    ? await tx.refund_items.findMany({
        where: {
          order_item_id,
          inventory_action: 'no_return',
          refunds: { state: { in: [...ledger_states] } },
        },
        select: { quantity: true, inventory_action: true, created_at: true },
      })
    : [];
  return decidedUnitsBack(refunded, rows, 'restock');
}
