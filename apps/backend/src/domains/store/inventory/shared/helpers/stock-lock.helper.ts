import { Prisma } from '@prisma/client';
import { isPrismaBusyError } from '@common/errors/prisma-busy.util';

/**
 * QUI-1365 — bloqueo de los saldos de inventario.
 *
 * El saldo se lee, se calcula y se reescribe completo: sin bloquear la fila
 * ANTES de leerla, dos movimientos simultáneos parten del mismo número y uno
 * pisa al otro. Todo esto solo sirve dentro de una transacción.
 *
 * Orden fijo: primero las reservas, después `stock_levels`.
 */

interface StockLevelIdentity {
  product_id: number;
  product_variant_id?: number | null;
  location_id: number;
}

/**
 * Espera su turno sobre el saldo. Llamar ANTES de leerlo. Responde si la fila
 * existía: sin fila no hay nada tomado y el saldo se leería sin bloqueo.
 */
export async function lockStockLevel(
  tx: any,
  { product_id, product_variant_id, location_id }: StockLevelIdentity,
): Promise<boolean> {
  const rows: unknown[] | undefined = await tx.$queryRaw`
    SELECT id FROM stock_levels
    WHERE product_id = ${product_id}
      AND location_id = ${location_id}
      AND product_variant_id IS NOT DISTINCT FROM ${product_variant_id || null}::int
    ORDER BY id FOR UPDATE
  `;
  return (rows?.length ?? 0) > 0;
}

/** Espera su turno sobre las reservas activas de un documento. */
export async function lockActiveReservations(
  tx: any,
  reserved_for_type: string,
  reserved_for_id: number,
): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM stock_reservations
    WHERE reserved_for_type::text = ${reserved_for_type}
      AND reserved_for_id = ${reserved_for_id}
      AND status::text = 'active'
    ORDER BY id FOR UPDATE
  `;
}

/** Otra transacción tiene alguna de las filas: se deshace y se reintenta. */
export class StockRowsBusyError extends Error {
  constructor(table: string) {
    super(`Inventario ocupado por otra operación (${table})`);
    this.name = 'StockRowsBusyError';
  }
}

/**
 * Toma de una vez todas las filas que una entrega de varios productos va a
 * escribir, o falla sin esperar. Como nunca espera teniendo filas tomadas, no
 * puede formar un bloqueo cruzado con una venta, la cocina o una edición de
 * producto que las toquen en otro orden.
 */
export async function claimDeliveryRows(
  tx: any,
  p: {
    orderId: number | null;
    reservedForType: string;
    reservedForId: number;
    productIds: number[];
  },
): Promise<void> {
  const claim = async (table: string, where: Prisma.Sql) => {
    const name = Prisma.raw(table);
    const [row] = await tx.$queryRaw`
      WITH taken AS (
        SELECT id FROM ${name} WHERE ${where}
        ORDER BY id FOR NO KEY UPDATE SKIP LOCKED
      )
      SELECT (SELECT COUNT(*) FROM ${name} WHERE ${where})::int AS total,
             (SELECT COUNT(*) FROM taken)::int AS taken
    `;
    if (row.taken < row.total) throw new StockRowsBusyError(table);
  };

  if (p.orderId != null) {
    await claim('order_items', Prisma.sql`order_id = ${p.orderId}`);
  }
  await claim(
    'stock_reservations',
    Prisma.sql`reserved_for_type::text = ${p.reservedForType}
      AND reserved_for_id = ${p.reservedForId} AND status::text = 'active'`,
  );
  if (p.productIds.length === 0) return;
  const ids = Prisma.join(p.productIds);
  await claim('products', Prisma.sql`id IN (${ids})`);
  await claim('product_variants', Prisma.sql`product_id IN (${ids})`);
  await claim('stock_levels', Prisma.sql`product_id IN (${ids})`);
}

/**
 * Repite `attempt` mientras las filas estén ocupadas o la base no entregue
 * conexión (hasta `maxMs`). En los dos casos la transacción se deshizo entera.
 */
export async function retryWhileStockBusy<T>(
  attempt: () => Promise<T>,
  maxMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + maxMs;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      const retryable =
        error instanceof StockRowsBusyError ||
        isPrismaBusyError(error) ||
        (error as { code?: string } | null)?.code === 'P2034';
      if (!retryable || Date.now() >= deadline) throw error;
      // Espera corta y desigual, sin ocupar una conexión mientras tanto.
      await new Promise((resolve) => setTimeout(resolve, 25 + Math.random() * 100));
    }
  }
}
