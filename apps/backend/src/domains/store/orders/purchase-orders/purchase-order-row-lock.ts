import type { Prisma } from '@prisma/client';
import type { PurchaseDueTerms } from '../../accounts-payable/utils/ap-due-date.util';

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
 *
 * Devuelve la fecha de pago (medianoche UTC) y la regla de vencimiento vigentes,
 * leídas con el bloqueo tomado.
 */
export async function lockPurchaseOrderRow(
  tx: Prisma.TransactionClient,
  purchaseOrderId: number,
): Promise<PurchaseDueTerms | undefined> {
  const [order] = await tx.$queryRaw<PurchaseDueTerms[]>`
    SELECT payment_due_date, payment_due_rule, payment_due_days FROM purchase_orders
    WHERE id = ${purchaseOrderId}
    FOR NO KEY UPDATE`;
  return order;
}

/** Clave de los candados de recepción: `pg_advisory_xact_lock(KEY, orden)`. */
const PURCHASE_ORDER_RECEIPT_LOCK_KEY = 1_357_001;

/**
 * Dos recepciones de la misma orden van una detrás de otra: la segunda (doble
 * clic, reintento, otra persona) espera y vuelve a leer lo pendiente. Sin esto
 * ambas leían lo mismo, entraba mercancía de más y ninguna se sabía la última.
 *
 * No usa `lockPurchaseOrderRow` a propósito: una recepción grande tarda, y con
 * la fila bloqueada esperarían hasta fallar los pagos y la cuenta por
 * pagar de la recepción anterior.
 *
 * Devuelve `true` si mientras esperaba se guardó otra recepción de la orden: su
 * asiento se crea después de guardar, así que puede no existir todavía.
 */
export async function lockPurchaseOrderReceipt(
  tx: Prisma.TransactionClient,
  purchaseOrderId: number,
): Promise<boolean> {
  const lastReception = async () => {
    const [row] = await tx.$queryRaw<Array<{ id: number }>>`
      SELECT id FROM purchase_order_receptions
      WHERE purchase_order_id = ${purchaseOrderId}
      ORDER BY id DESC
      LIMIT 1`;
    return row?.id;
  };
  const before = await lastReception();
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PURCHASE_ORDER_RECEIPT_LOCK_KEY}::integer, ${purchaseOrderId}::integer)`;
  return (await lastReception()) !== before;
}
