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
  created_at?: Date | null;
}

export interface TransferCostLine {
  product_id: number;
  product_variant_id?: number | null;
}

/** Costo unitario de salida por producto y variante; solo trae salidas con costo. */
export type TransferExitCosts = Map<string, number>;

const lineKey = (line: TransferCostLine) =>
  `${line.product_id}:${line.product_variant_id ?? ''}`;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Lee en una sola consulta el costo con el que salieron todas las líneas. La
 * fecha acota la búsqueda (`organization_id, created_at` es el único índice que
 * ayuda): nada sale antes de crear el traslado. El día de margen cubre relojes
 * distintos entre la aplicación y la base.
 */
export async function transferExitCosts(
  client: any,
  transfer: TransferCostSource,
  lines: TransferCostLine[],
): Promise<TransferExitCosts> {
  const costs: TransferExitCosts = new Map();
  if (lines.length === 0) return costs;
  const exits: Array<
    TransferCostLine & { quantity_change: number; total_cost: unknown }
  > = await client.inventory_transactions.findMany({
    where: {
      organization_id: transfer.organization_id,
      ...(transfer.created_at && {
        created_at: { gte: new Date(transfer.created_at.getTime() - DAY_MS) },
      }),
      product_id: { in: [...new Set(lines.map((line) => line.product_id))] },
      quantity_change: { lt: 0 },
      notes: {
        in: Object.values(transferExitReason).map((reason) =>
          reason(transfer.transfer_number),
        ),
      },
    },
    select: {
      product_id: true,
      product_variant_id: true,
      quantity_change: true,
      total_cost: true,
    },
  });
  const totals = new Map<string, { units: number; cost: number }>();
  for (const exit of exits) {
    const total = totals.get(lineKey(exit)) ?? { units: 0, cost: 0 };
    total.units -= exit.quantity_change;
    total.cost += Number(exit.total_cost || 0);
    totals.set(lineKey(exit), total);
  }
  for (const [key, { units, cost }] of totals) {
    if (units > 0 && cost > 0) costs.set(key, cost / units);
  }
  return costs;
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
  exitCosts: TransferExitCosts,
): Promise<number> {
  const exitCost = exitCosts.get(lineKey(line));
  if (exitCost) return exitCost;

  const level = await client.stock_levels.findFirst({
    where: {
      product_id: line.product_id,
      product_variant_id: line.product_variant_id ?? null,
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
  const received = transfer.stock_transfer_items.filter(
    (line) => Number(line.quantity_received ?? 0) > 0,
  );
  const exitCosts = await transferExitCosts(client, transfer, received);
  let total = 0;
  for (const line of received) {
    total +=
      Number(line.quantity_received) *
      (await transferUnitCost(client, transfer, line, exitCosts));
  }
  return total;
}

/**
 * Valor de lo recibido para el aviso contable. El traslado ya se guardó: si el
 * costo no se puede leer, el aviso sale en cero en vez de perderse. Entre dos
 * tiendas con contabilidad propia eso deja el pendiente de cada una, y al
 * reintentarlo el costo se vuelve a leer.
 */
export async function transferCostForAccounting(
  client: any,
  transfer: Parameters<typeof transferReceivedCost>[1],
  logger: { error(message: string): void },
): Promise<number> {
  try {
    return await transferReceivedCost(client, transfer);
  } catch (error) {
    logger.error(
      `Could not read the cost of transfer ${transfer.transfer_number}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return 0;
  }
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
