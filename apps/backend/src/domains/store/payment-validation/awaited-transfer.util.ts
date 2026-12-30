import type { Prisma } from '@prisma/client';
import type { OrderHistoryService } from '../orders/order-history/order-history.service';

interface AwaitedPayment {
  state?: string | null;
  gateway_response?: unknown;
  receipt_uploaded_at?: Date | string | null;
}

type AwaitedMetadata = { awaiting_bank?: boolean; awaiting_since?: string; bank_rejected_at?: string };

const metadataOf = (payment: AwaitedPayment): AwaitedMetadata =>
  (payment.gateway_response as { metadata?: AwaitedMetadata } | null)?.metadata ?? {};

/** QUI-1488 — transferencia de «Esperar la confirmación» rechazada en Pagos y sin un comprobante nuevo. */
export function isRejectedAwaitedTransfer(payment: AwaitedPayment): boolean {
  const { awaiting_bank, bank_rejected_at } = metadataOf(payment);
  if (payment.state !== 'pending' || awaiting_bank !== true || !bank_rejected_at) return false;
  const receiptAt = payment.receipt_uploaded_at;
  return !receiptAt || new Date(receiptAt).getTime() <= new Date(bank_rejected_at).getTime();
}

/** QUI-1488 — la venta sigue esperando que esta transferencia llegue al banco. */
export function isAwaitingBank(payment: AwaitedPayment): boolean {
  return (
    payment.state === 'pending' &&
    metadataOf(payment).awaiting_bank === true &&
    !isRejectedAwaitedTransfer(payment)
  );
}

/** QUI-1488 — pago por QR de un comensal que ya espera al banco: se confirma en su mesa, con la orden abierta. */
export function isAwaitedTablePayment(payment: AwaitedPayment): boolean {
  const sessionId = (payment.gateway_response as { table_session_id?: number | null } | null)?.table_session_id;
  return sessionId != null && isAwaitingBank(payment);
}

/** QUI-1488 — cuándo confirmó el mesero el pago del comensal; antes nadie lo esperaba en el banco. */
export function awaitingBankSince(payment: AwaitedPayment): Date | null {
  const { awaiting_since } = metadataOf(payment);
  return awaiting_since ? new Date(awaiting_since) : null;
}

/** QUI-1488 — suma de lo que ya espera al banco. */
export function awaitingBankAmount(payments: ReadonlyArray<AwaitedPayment & { amount?: unknown }>): number {
  return payments.filter(isAwaitingBank).reduce((sum, payment) => sum + Number(payment.amount ?? 0), 0);
}

/** `gateway_response` de un pago del comensal que el mesero confirmó y ahora espera al banco. */
export function withAwaitedTablePayment(gatewayResponse: unknown, tableSessionId: number, at: Date): Prisma.InputJsonObject {
  const response = (gatewayResponse ?? {}) as Prisma.InputJsonObject;
  return {
    ...response,
    table_session_id: response.table_session_id ?? tableSessionId,
    metadata: {
      ...((response.metadata as Prisma.InputJsonObject) ?? {}),
      awaiting_bank: true,
      awaiting_since: at.toISOString(),
    },
  };
}

/** `gateway_response` de una transferencia en espera que Pagos acaba de rechazar. */
export function withBankRejection(gatewayResponse: unknown, at: Date): Prisma.InputJsonObject {
  const response = (gatewayResponse ?? {}) as Prisma.InputJsonObject;
  return {
    ...response,
    metadata: { ...((response.metadata as Prisma.InputJsonObject) ?? {}), bank_rejected_at: at.toISOString() },
  };
}

/**
 * Antes de volver a cobrar: anula las transferencias en espera que Pagos rechazó.
 * Si quedaran pendientes, la nueva no se podría verificar.
 */
export async function cancelRejectedAwaitedTransfers(
  tx: Prisma.TransactionClient,
  history: Pick<OrderHistoryService, 'record'> | undefined,
  order: { id: number; store_id: number; organization_id?: number | null },
  payments: ReadonlyArray<AwaitedPayment & { id: number; amount: unknown }>,
): Promise<void> {
  for (const payment of payments.filter(isRejectedAwaitedTransfer)) {
    const { count } = await tx.payments.updateMany({
      where: { id: payment.id, order_id: order.id, state: 'pending' },
      data: { state: 'cancelled', updated_at: new Date() },
    });
    if (count !== 1) continue;
    await history?.record(tx, {
      orderId: order.id,
      storeId: order.store_id,
      organizationId: order.organization_id ?? undefined,
      type: 'payment_cancelled',
      paymentId: payment.id,
      amount: Number(payment.amount),
    });
  }
}
