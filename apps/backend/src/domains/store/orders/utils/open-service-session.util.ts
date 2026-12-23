import type { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { ACTIVE_SERVICE_SESSION_STATUSES } from '../../service-sessions/utils/session-status.util';

/**
 * QUI-1311 — ¿una atención de estación abierta usa esta orden (consumo o
 * alquiler)? La orden nueva no se la lleva: sus productos quedarían fuera de la
 * cuenta que la estación va a cobrar.
 */
export async function hasOpenServiceSession(
  prisma: Pick<StorePrismaService, 'service_sessions'>,
  orderId: number,
): Promise<boolean> {
  const session = await prisma.service_sessions.findFirst({
    where: {
      status: { in: ACTIVE_SERVICE_SESSION_STATUSES },
      OR: [{ order_id: orderId }, { rental_order_id: orderId }],
    },
    select: { id: true },
  });
  return session != null;
}
