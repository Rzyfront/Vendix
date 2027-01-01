import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';

/**
 * The last payment of the order is a deposit staff received: no charge printed its ticket yet. A later desk
 * payment already printed it, and money the customer paid online prints none.
 */
export async function lastPaidByDeskDeposit(
  db: Pick<StorePrismaService, 'payments'>,
  storeId: number,
  orderId: number,
): Promise<boolean> {
  const last = await db.payments.findFirst({
    where: { order_id: orderId, state: { in: ['succeeded', 'captured'] }, orders: { store_id: storeId } },
    orderBy: { id: 'desc' },
    select: { gateway_response: true },
  });
  const deposit = (last?.gateway_response as { service_deposit?: { collected_online?: boolean } } | null | undefined)
    ?.service_deposit;
  return !!deposit && deposit.collected_online !== true;
}
