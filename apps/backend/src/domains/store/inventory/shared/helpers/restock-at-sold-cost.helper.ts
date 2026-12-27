import { Prisma } from '@prisma/client';
import type {
  StockLevelManager,
  UpdateStockParams,
} from '../services/stock-level-manager.service';

/**
 * QUI-1419 — costo unitario con el que la venta sacó este producto del inventario.
 * `null` si sus movimientos no guardaron costo (ventas antiguas).
 */
async function soldUnitCost(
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

/**
 * QUI-1419 — devuelve a la bodega algo vendido, al costo con el que salió, y repone
 * su capa de costo. `sold`: los movimientos con que lo sacó la venta. `cost` es lo que
 * regresó al inventario: 0 si el producto no lleva inventario o salió sin costo.
 */
export async function restockAtSoldCost(
  tx: Prisma.TransactionClient,
  stockLevels: Pick<StockLevelManager, 'updateStock'>,
  sold: Prisma.inventory_transactionsWhereInput,
  params: Omit<UpdateStockParams, 'movement_type' | 'movement_unit_cost' | 'restores_cost'>,
) {
  const unit_cost = await soldUnitCost(tx, sold, params);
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
  return { moved, cost };
}
