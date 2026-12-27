/**
 * Costo con el que un traslado salió del origen (QUI-1400).
 *
 * `StockLevelManager` guarda el costo de cada salida en `inventory_transactions`
 * (capas FIFO o promedio, según la tienda). Ese es el valor de la mercancía que
 * viajó; `stock_levels.cost_per_unit` cambia con cada compra y, leído al recibir,
 * daba otro número. La salida se reconoce por su motivo, que lleva el número del
 * traslado (único por organización).
 */
export const transferExitReason = {
  store: (transfer_number: string) =>
    `Stock transfer ${transfer_number} - source`,
  organizationQuick: (transfer_number: string) =>
    `Transfer ${transfer_number} - source`,
  organizationDispatch: (transfer_number: string) =>
    `Transfer ${transfer_number} dispatched`,
};

export interface TransferCostSource {
  organization_id: number;
  transfer_number: string;
  from_location_id: number;
}

export interface TransferCostLine {
  product_id: number;
  product_variant_id?: number | null;
}

/**
 * Costo unitario de salida de una línea. Sin una salida con costo (todavía no
 * sale, fila histórica o producto que no tenía costo) usa el vigente en el
 * origen: existencias, luego variante, luego producto.
 */
export async function transferUnitCost(
  client: any,
  transfer: TransferCostSource,
  line: TransferCostLine,
): Promise<number> {
  const product_variant_id = line.product_variant_id ?? null;
  const exits: Array<{ quantity_change: number; total_cost: unknown }> =
    await client.inventory_transactions.findMany({
      where: {
        organization_id: transfer.organization_id,
        product_id: line.product_id,
        product_variant_id,
        quantity_change: { lt: 0 },
        notes: {
          in: Object.values(transferExitReason).map((reason) =>
            reason(transfer.transfer_number),
          ),
        },
      },
      select: { quantity_change: true, total_cost: true },
    });
  const units = exits.reduce((sum, exit) => sum - exit.quantity_change, 0);
  const cost = exits.reduce((sum, exit) => sum + Number(exit.total_cost || 0), 0);
  if (units > 0 && cost > 0) return cost / units;

  const level = await client.stock_levels.findFirst({
    where: {
      product_id: line.product_id,
      product_variant_id,
      location_id: transfer.from_location_id,
    },
    select: {
      cost_per_unit: true,
      products: { select: { cost_price: true } },
      product_variants: { select: { cost_price: true } },
    },
  });
  return (
    Number(level?.cost_per_unit || 0) ||
    Number(level?.product_variants?.cost_price || 0) ||
    Number(level?.products?.cost_price || 0)
  );
}

/** Valor de lo que llegó al destino, al costo con el que salió del origen. */
export async function transferReceivedCost(
  client: any,
  transfer: TransferCostSource & {
    stock_transfer_items: Array<
      TransferCostLine & { quantity_received?: number | null }
    >;
  },
): Promise<number> {
  let total = 0;
  for (const line of transfer.stock_transfer_items) {
    const received = Number(line.quantity_received ?? 0);
    if (received <= 0) continue;
    total += received * (await transferUnitCost(client, transfer, line));
  }
  return total;
}

/**
 * Traslado entre dos tiendas que termina (cierre con pérdida o cancelación)
 * después de recibir una parte: lo recibido ya cambió de tienda y le falta su
 * asiento, que hasta ahora solo salía con la recepción completa.
 */
export function endedPartiallyReceived(transfer: {
  from_location?: { store_id?: number | null } | null;
  to_location?: { store_id?: number | null } | null;
  stock_transfer_items: Array<{ quantity_received?: number | null }>;
}): boolean {
  return (
    transfer.from_location?.store_id !== transfer.to_location?.store_id &&
    transfer.stock_transfer_items.some(
      (line) => Number(line.quantity_received ?? 0) > 0,
    )
  );
}
