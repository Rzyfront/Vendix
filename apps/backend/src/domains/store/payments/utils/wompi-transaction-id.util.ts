import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';

/**
 * QUI-1359 — identificador de la transacción de Wompi de un pago.
 *
 * El checkout en línea crea el pago sin `transaction_id` y otras rutas le ponen uno
 * provisional de Vendix. Sin el real no se le puede pedir la devolución a Wompi ni
 * reconocer su aviso de anulación.
 */
type WompiPaymentRow = {
  transaction_id?: string | null;
  gateway_reference?: string | null;
  gateway_response?: unknown;
};

/** `wompi_<ts>_<rand>`, `TXN-<ts>-<rand>`, `POS-<ts>-<rand>` y `GR-<orden>-<pago>` (cobro por
 * retención): los pone Vendix, no Wompi. */
const PROVISIONAL_ID = /^(?:[a-z_]+_\d{10,}_[a-z0-9]+|(?:TXN|POS)-\d{10,}-[a-z0-9]+|GR-\d+-.+)$/i;

/** El pago todavía no guarda el identificador de la pasarela. */
export const lacksGatewayTransactionId = (id: string | null | undefined): boolean =>
  !id || PROVISIONAL_ID.test(id);

/**
 * El identificador real: el guardado o, si falta, el de la transacción APROBADA que
 * Wompi envió y quedó en `gateway_response`. `null`: no consta.
 */
export function knownWompiTransactionId(payment: WompiPaymentRow | null | undefined): string | null {
  if (!payment) return null;
  if (!lacksGatewayTransactionId(payment.transaction_id)) return payment.transaction_id!;
  const response = payment.gateway_response as any;
  const approved = [
    response?.gateway_event?.transaction,
    response?.data?.transaction,
    response?.transaction,
  ].find(
    (txn) =>
      txn?.id &&
      txn.status === 'APPROVED' &&
      (!payment.gateway_reference || !txn.reference || txn.reference === payment.gateway_reference),
  );
  return approved ? String(approved.id) : null;
}

/** Guarda en el pago el identificador real. `false`: ya es de otro pago (es único). */
export async function saveWompiTransactionId(
  client: Pick<StorePrismaService, 'payments'>,
  payment: { id: number; transaction_id?: string | null },
  transactionId: string,
): Promise<boolean> {
  if (payment.transaction_id === transactionId) return true;
  const owner = await client.payments.findFirst({
    where: { transaction_id: transactionId },
    select: { id: true },
  });
  if (owner) return owner.id === payment.id;
  await client.payments.updateMany({
    where: { id: payment.id, transaction_id: payment.transaction_id ?? null },
    data: { transaction_id: transactionId, updated_at: new Date() },
  });
  return true;
}
