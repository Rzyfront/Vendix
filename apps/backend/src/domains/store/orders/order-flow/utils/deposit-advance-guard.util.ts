import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { isDepositAdvancePayment } from '../../../service-deposits/deposit-advance-payment.util';
import type { StorePrismaService } from 'src/prisma/services/store-prisma.service';

/**
 * Paquete estaciones (QUI-1194): the deposit of a booking or an attention is a payment of its order
 * (`RSV-<id>-ADVANCE-n` / `SVC-<id>-ADVANCE-n`) that carries a real payment method. While it is not recognized
 * (no `applied` row) the deposit ledger still holds the money, so cancelling that payment or refunding the order
 * from Órdenes would return it through the method of the payment AND again from the deposit.
 */
type KnownPayments = ReadonlyArray<{ id: number; state?: string | null; transaction_id?: string | null }>;
type GuardPrisma = Pick<StorePrismaService, 'payments' | 'service_deposits'>;

/** Ids of the order's succeeded deposit-advance payments (from `knownPayments` when the caller already read them). */
async function advancePaymentIds(prisma: GuardPrisma, orderId: number, knownPayments?: KnownPayments): Promise<number[]> {
  const advances = knownPayments
    ? knownPayments.filter((payment) => payment.state === 'succeeded')
    : await prisma.payments.findMany({
        where: { order_id: orderId, state: 'succeeded', transaction_id: { contains: '-ADVANCE-' } },
        select: { id: true, transaction_id: true },
      });
  return advances.filter((payment) => isDepositAdvancePayment(payment.transaction_id)).map((payment) => payment.id);
}

/** Advance payment ids not yet recognized (no `applied` ledger row): the money the deposit ledger still holds. */
async function liveAdvanceIds(prisma: GuardPrisma, ids: number[]): Promise<number[]> {
  if (ids.length === 0) return [];
  const recognized = await prisma.service_deposits.findMany({
    where: { payment_id: { in: ids }, kind: 'applied' },
    select: { payment_id: true },
  });
  const done = new Set(recognized.map((row) => row.payment_id));
  return ids.filter((id) => !done.has(id));
}

export async function assertNoLiveDepositAdvance(
  prisma: GuardPrisma,
  orderId: number,
  message = 'La orden tiene el anticipo de una reserva o de una atención: cancélala desde la reserva (Agenda) o desde la atención (Estaciones) para decidir qué pasa con el anticipo.',
  /** Payments the caller already read (`id`, `state`, `transaction_id`): saves the query. */
  knownPayments?: KnownPayments,
  /**
   * Payment void (`cancelPayment`): a deposit advance is never reversed from Órdenes, recognized or not (voiding a
   * recognized one reverses its 2805 entry while the ledger keeps its `applied` row: charged again + orphan 2805).
   * Refunds do NOT pass this option: they only block LIVE advances; a recognized one is refunded like any payment.
   */
  options: { includeRecognized?: boolean } = {},
): Promise<void> {
  const ids = await advancePaymentIds(prisma, orderId, knownPayments);
  const blocked = options.includeRecognized ? ids : await liveAdvanceIds(prisma, ids);
  if (blocked.length === 0) return;
  throw new VendixHttpException(ErrorCodes.ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001, message, { payment_ids: blocked });
}

/**
 * Read-side twin of the refund guard: true when the order holds a LIVE (not yet recognized) deposit advance, i.e.
 * when `assertNoLiveDepositAdvance` would block a refund. Feeds `canRefund` so Órdenes never offers a refund that
 * the refund preview/creation then rejects.
 */
export async function hasLiveDepositAdvance(
  prisma: GuardPrisma,
  orderId: number,
  knownPayments?: KnownPayments,
): Promise<boolean> {
  return (await liveDepositAdvanceIds(prisma, orderId, knownPayments)).length > 0;
}

/** QUI-1440 — payments that are a deposit advance still held by the ledger: they do not charge the products yet. */
export async function liveDepositAdvanceIds(
  prisma: GuardPrisma,
  orderId: number,
  knownPayments?: KnownPayments,
): Promise<number[]> {
  return liveAdvanceIds(prisma, await advancePaymentIds(prisma, orderId, knownPayments));
}
