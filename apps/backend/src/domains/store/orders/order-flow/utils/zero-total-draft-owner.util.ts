import type { StorePrismaService } from 'src/prisma/services/store-prisma.service';

/**
 * PR #1683 P2-1 (QUI-1160) / QUI-1307 — a $0 draft closes from the order detail
 * only when no other flow owns it: the folio of a hotel reservation, the bill
 * of an open table or of a running service session keeps its own closing flow.
 *
 * Shared by the write guard (`OrderFlowService.assertZeroTotalDraftIsFree`) and
 * both read paths that offer «Finalizar Orden» (`OrderFlowService
 * .getAvailableActions`, `OrdersService.findOne`), so the button is never
 * offered for a draft its endpoint then rejects.
 */
export type ZeroTotalDraftOwner =
  | { kind: 'lodging_folio' }
  | { kind: 'table_session'; table_session_id: number }
  | { kind: 'service_session'; service_session_id: number };

type OwnerPrisma = Pick<StorePrismaService, 'table_sessions' | 'service_sessions'>;

export interface ZeroTotalDraftOwnerSnapshot {
  id: number;
  store_id: number;
  state: string;
  lodging_folio?: { id: number } | null;
  service_session_id?: number | null;
}

/** `null` when the order is not a draft or no other flow owns it. */
export async function findZeroTotalDraftOwner(
  prisma: OwnerPrisma,
  order: ZeroTotalDraftOwnerSnapshot,
): Promise<ZeroTotalDraftOwner | null> {
  if (order.state !== 'draft') return null;
  if (order.lodging_folio) return { kind: 'lodging_folio' };
  const table = await prisma.table_sessions.findFirst({
    where: { order_id: order.id, store_id: order.store_id, closed_at: null },
    select: { id: true },
  });
  if (table) return { kind: 'table_session', table_session_id: table.id };
  const service = await prisma.service_sessions.findFirst({
    where: {
      store_id: order.store_id,
      status: { in: ['open', 'paused'] },
      OR: [
        { order_id: order.id },
        { rental_order_id: order.id },
        ...(order.service_session_id != null ? [{ id: order.service_session_id }] : []),
      ],
    },
    select: { id: true },
  });
  if (service) return { kind: 'service_session', service_session_id: service.id };
  return null;
}
