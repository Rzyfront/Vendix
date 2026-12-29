import { Prisma } from '@prisma/client';
import type {
  StockLevelManager,
  UpdateStockParams,
} from '../services/stock-level-manager.service';

/**
 * QUI-1419 — costo unitario con el que estos movimientos sacaron el producto del inventario.
 * `null` si no guardaron costo (ventas antiguas).
 */
export async function soldUnitCost(
  tx: Prisma.TransactionClient,
  sold: Prisma.inventory_transactionsWhereInput,
  params: Pick<UpdateStockParams, 'product_id' | 'variant_id'>,
): Promise<number | null> {
  const rows = await tx.inventory_transactions.findMany({
    where: {
      ...sold,
      product_id: params.product_id,
      product_variant_id: params.variant_id ?? null,
      quantity_change: { lt: 0 },
      total_cost: { not: null },
    },
    select: { quantity_change: true, total_cost: true },
  });
  const units = rows.reduce((sum, row) => sum + Math.abs(row.quantity_change), 0);
  if (units === 0) return null;
  return rows.reduce((sum, row) => sum + Math.abs(Number(row.total_cost)), 0) / units;
}

/** Unidades que vuelven de una misma salida, y los movimientos con que se fueron. */
export interface SoldLot {
  units: number;
  sold: Prisma.inventory_transactionsWhereInput;
}

/**
 * QUI-1419 — devuelve a la bodega algo vendido, al costo con el que salió, y repone
 * su capa de costo. `lots`: de qué salidas es. `cost` es lo que regresó al inventario (0 si
 * el producto no lleva inventario o salió sin costo) y `costs`, la parte de cada salida.
 */
export async function restockAtSoldCost(
  tx: Prisma.TransactionClient,
  stockLevels: Pick<StockLevelManager, 'updateStock'>,
  lots: readonly SoldLot[],
  params: Omit<UpdateStockParams, 'movement_type' | 'movement_unit_cost' | 'restores_cost'>,
) {
  const units = lots.reduce((sum, lot) => sum + lot.units, 0);
  const shares: Array<{ share: number; unit_cost: number | null }> = [];
  for (const lot of lots) {
    shares.push({
      share: units > 0 ? lot.units / units : 1 / lots.length,
      unit_cost: await soldUnitCost(tx, lot.sold, params),
    });
  }
  // Una salida sin costo guardado toma el de las demás.
  const known = shares.filter((lot) => lot.unit_cost !== null);
  const unit_cost =
    known.length === 0
      ? null
      : known.reduce((sum, lot) => sum + lot.unit_cost! * lot.share, 0) /
        known.reduce((sum, lot) => sum + lot.share, 0);
  const moved = await stockLevels.updateStock(
    {
      ...params,
      movement_type: 'return',
      restores_cost: true,
      ...(unit_cost !== null && { movement_unit_cost: unit_cost }),
    },
    tx,
  );
  const cost = !moved?.cost_snapshot
    ? 0
    : unit_cost !== null
      ? unit_cost * params.quantity_change
      : Math.abs(Number(moved.cost_snapshot.total_cost ?? 0));
  const costs = shares.map((lot) =>
    unit_cost ? (cost * lot.share * (lot.unit_cost ?? unit_cost)) / unit_cost : cost * lot.share,
  );
  return { moved, cost, costs };
}
