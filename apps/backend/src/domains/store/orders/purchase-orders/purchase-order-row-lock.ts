import type { Prisma } from '@prisma/client';

/**
 * QUI-714 — bloquea la fila de la orden de compra dentro de la transacción en
 * curso, hasta su commit o rollback.
 *
 * Es el PRIMER bloqueo de toda transacción que lee y escribe el dinero de una
 * OC (pago desde la OC, pago desde Cuentas por Pagar de una CxP que nace de
 * una OC, materialización del plan al recibir). Así se serializan entre sí y
 * todas toman los bloqueos en el mismo orden: orden de compra → cuotas →
 * cuenta por pagar. Un orden distinto entre dos caminos es un abrazo mortal.
 *
 * `FOR NO KEY UPDATE` (no `FOR UPDATE`): choca con otro bloqueo igual, pero no
 * con el `FOR KEY SHARE` que Postgres toma al insertar una fila hija con FK a
 * la orden (un pago, un vínculo). Esos inserts siguen sin esperar.
 */
export async function lockPurchaseOrderRow(
  tx: Prisma.TransactionClient,
  purchaseOrderId: number,
): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM purchase_orders
    WHERE id = ${purchaseOrderId}
    FOR NO KEY UPDATE`;
}
