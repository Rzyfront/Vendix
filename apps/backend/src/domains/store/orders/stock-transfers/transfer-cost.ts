import { lockStockLevel } from '../../inventory/shared/helpers/stock-lock.helper';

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

/** Motivo con el que entra al destino lo que llega en una recepción. */
export const transferReceiptReason = {
  store: (transfer_number: string) =>
    `Stock transfer ${transfer_number} - destination`,
  organization: (transfer_number: string) =>
    `Transfer ${transfer_number} received`,
};

/** Motivo con el que vuelve al origen lo que nunca salió (QUI-1452). */
export const transferReturnReason = (transfer_number: string) =>
  `Transfer ${transfer_number} returned to origin`;

export interface TransferCostSource {
  id?: number;
  organization_id: number;
  transfer_number: string;
  from_location_id: number;
  created_at?: Date | null;
}

export interface TransferCostLine {
  product_id: number;
  product_variant_id?: number | null;
  /** Unidades repuestas: salieron después, quizá con otro costo. */
  quantity_replaced?: number | null;
}

/** Costo unitario de salida por producto y variante; solo trae salidas con costo. */
export type TransferExitCosts = Map<string, number>;

const lineKey = (line: TransferCostLine) =>
  `${line.product_id}:${line.product_variant_id ?? ''}`;

const DAY_MS = 24 * 60 * 60 * 1000;

const isReplaced = (line: TransferCostLine) =>
  Number(line.quantity_replaced ?? 0) > 0;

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
  // Con unidades repuestas hubo dos salidas, quizá a costos distintos. Lo ya
  // recibido, perdido o devuelto se registró a su propio costo: se resta, y lo
  // que sigue en camino vale exactamente lo que queda de lo que salió.
  if (lines.some(isReplaced)) {
    for (const gone of await settledTransferCosts(client, transfer, lines)) {
      const total = totals.get(lineKey(gone));
      if (!total) continue;
      total.units -= gone.units;
      total.cost -= gone.cost;
    }
  }
  for (const [key, { units, cost }] of totals) {
    if (units > 0 && cost > 0) costs.set(key, cost / units);
  }
  return costs;
}

/** Unidades que salieron y ya no están en camino, con su costo. */
async function settledTransferCosts(
  client: any,
  transfer: TransferCostSource,
  lines: TransferCostLine[],
): Promise<Array<TransferCostLine & { units: number; cost: number }>> {
  const losses = await client.stock_transfer_events.findMany({
    where: { stock_transfer_id: transfer.id, event_type: 'lost' },
    select: {
      quantity: true,
      unit_cost: true,
      stock_transfer_items: {
        select: { product_id: true, product_variant_id: true },
      },
    },
  });
  const entries = await transferEntries(client, transfer, lines, [
    transferReturnReason(transfer.transfer_number),
    ...receiptReasons(transfer),
  ]);
  return [
    ...losses
      .filter((loss: any) => loss.stock_transfer_items)
      .map((loss: any) => ({
        ...loss.stock_transfer_items,
        units: loss.quantity,
        cost: loss.quantity * Number(loss.unit_cost || 0),
      })),
    ...entries,
  ];
}

const receiptReasons = (transfer: TransferCostSource) =>
  Object.values(transferReceiptReason).map((reason) =>
    reason(transfer.transfer_number),
  );

/** Entradas de inventario del traslado con esos motivos, a su propio costo. */
async function transferEntries(
  client: any,
  transfer: TransferCostSource,
  lines: TransferCostLine[],
  reasons: string[],
): Promise<Array<TransferCostLine & { units: number; cost: number }>> {
  const entries = await client.inventory_transactions.findMany({
    where: {
      organization_id: transfer.organization_id,
      ...(transfer.created_at && {
        created_at: { gte: new Date(transfer.created_at.getTime() - DAY_MS) },
      }),
      product_id: { in: [...new Set(lines.map((line) => line.product_id))] },
      quantity_change: { gt: 0 },
      notes: { in: reasons },
    },
    select: {
      product_id: true,
      product_variant_id: true,
      quantity_change: true,
      total_cost: true,
    },
  });
  return entries.map((entry: any) => ({
    product_id: entry.product_id,
    product_variant_id: entry.product_variant_id,
    units: entry.quantity_change,
    cost: Number(entry.total_cost || 0),
  }));
}

/**
 * Costos con los que un traslado entra a una bodega: lo que llega al destino
 * (QUI-1497) y lo que vuelve al origen. El movimiento lleva su costo real y las
 * existencias quedan al promedio, también con PEPS: su valor sube
 * exactamente lo que dice el asiento. `updateStock` guarda `unit_cost` tal cual
 * como costo de TODO el saldo, por eso nunca se le pasa el costo de lo que llega.
 */
export async function transferArrivalCosts(
  tx: any,
  line: TransferCostLine,
  location_id: number,
  quantity: number,
  movement_unit_cost: number,
): Promise<{ unit_cost?: number; movement_unit_cost: number }> {
  if (!(movement_unit_cost > 0)) return { movement_unit_cost };
  const identity = {
    product_id: line.product_id,
    product_variant_id: line.product_variant_id ?? null,
    location_id,
  };
  // El promedio parte del saldo: se lee con la fila bloqueada.
  if (!(await lockStockLevel(tx, identity))) {
    // Primera llegada a esta bodega: sin fila no hay nada que bloquear. Otra
    // llegada del mismo producto espera aquí y después encuentra la fila.
    const key = `transfer-arrival:${location_id}:${identity.product_id}:${identity.product_variant_id ?? 0}`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))::text`;
    await lockStockLevel(tx, identity);
  }
  const level = await tx.stock_levels.findFirst({
    where: identity,
    select: {
      quantity_on_hand: true,
      cost_per_unit: true,
      products: { select: { cost_price: true } },
      product_variants: { select: { cost_price: true } },
    },
  });
  const onHand = Math.max(0, Number(level?.quantity_on_hand ?? 0));
  // Existencias sin costo: el de la ficha, como al recibir una compra.
  const current =
    Number(level?.cost_per_unit) ||
    Number(level?.product_variants?.cost_price) ||
    Number(level?.products?.cost_price) ||
    0;
  return {
    unit_cost:
      (onHand * current + quantity * movement_unit_cost) / (onHand + quantity),
    movement_unit_cost,
  };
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

/**
 * Unidades recibidas que van en el asiento del traslado. Lo que llegó después de
 * darse por perdido tiene su propio asiento (QUI-1452).
 */
export const receivedForEntry = (line: {
  quantity_received?: number | null;
  quantity_recovered?: number | null;
}): number =>
  Number(line.quantity_received ?? 0) - Number(line.quantity_recovered ?? 0);

/**
 * Valor de lo que llegó al destino, al costo con el que salió del origen. Con
 * unidades repuestas cada recepción pudo entrar a un costo distinto: vale lo que
 * suman sus entradas.
 */
export async function transferReceivedCost(
  client: any,
  transfer: TransferCostSource & {
    stock_transfer_items: Array<
      TransferCostLine & {
        quantity_received?: number | null;
        quantity_recovered?: number | null;
      }
    >;
  },
): Promise<number> {
  const received = transfer.stock_transfer_items.filter(
    (line) => receivedForEntry(line) > 0,
  );
  const exitCosts = await transferExitCosts(client, transfer, received);
  const replaced = received.filter(isReplaced);
  if (replaced.length > 0) {
    const totals = new Map<string, { units: number; cost: number }>();
    for (const entry of await transferEntries(
      client,
      transfer,
      replaced,
      receiptReasons(transfer),
    )) {
      const total = totals.get(lineKey(entry)) ?? { units: 0, cost: 0 };
      total.units += entry.units;
      total.cost += entry.cost;
      totals.set(lineKey(entry), total);
    }
    for (const line of replaced) {
      const total = totals.get(lineKey(line));
      if (total && total.cost > 0) {
        exitCosts.set(lineKey(line), total.cost / total.units);
      }
    }
  }
  let total = 0;
  for (const line of received) {
    total +=
      receivedForEntry(line) *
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
  stock_transfer_items: Array<{
    quantity_received?: number | null;
    quantity_recovered?: number | null;
  }>;
}): boolean {
  return (
    transfer.from_location?.store_id !== transfer.to_location?.store_id &&
    transfer.stock_transfer_items.some((line) => receivedForEntry(line) > 0)
  );
}
