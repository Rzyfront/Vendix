import type { Prisma } from '@prisma/client';

/** Refunds a session paid out by themselves: their movement says `refund:<id>`. */
export function linkedRefundIds(
  movements: readonly { type: string; reference: string | null }[],
): number[] {
  return movements
    .filter((m) => m.type === 'refund' && m.reference?.startsWith('refund:'))
    .map((m) => Number(m.reference!.slice('refund:'.length)))
    .filter((n) => Number.isInteger(n));
}

/**
 * Which refunds belong to a cash session: the single definition for the closing
 * and for everything that lists them.
 *
 * Vínculo exacto por `refunds.cash_session_id` (B03) o `refund:<id>`; solo los
 * refunds sin sesión registrada (legacy) caen en la heurística por ventana y
 * cajero. Solo reembolsos con salida de dinero en curso o hecha: una solicitud
 * pendiente de aprobación aún no sale de la caja ni del medio de pago.
 */
export function cashSessionRefundsWhere(
  session: {
    id: number;
    opened_by: number | null;
    closed_by: number | null;
    opened_at: Date;
    closed_at: Date | null;
  },
  linked_ids: number[],
): Prisma.refundsWhereInput {
  const cashier_ids = [
    ...new Set([session.opened_by, session.closed_by].filter((v): v is number => !!v)),
  ];
  return {
    state: { in: ['approved', 'processing', 'completed'] },
    OR: [
      ...(linked_ids.length ? [{ id: { in: linked_ids } }] : []),
      { cash_session_id: session.id },
      {
        cash_session_id: null,
        processed_at: { gte: session.opened_at, lte: session.closed_at ?? new Date() },
        processed_by_user_id: { in: cashier_ids },
      },
    ],
  };
}

/** How the note of a refund left by cancelling its order begins. */
export const CANCELLATION_REFUND_NOTES = [
  'Cancelación; pagos en efectivo',
  'Cancelación ADR-13;',
] as const;

/** The refund was left by cancelling its order, whatever the order is now. */
export const isCancellationRefund = (notes: string | null | undefined): boolean =>
  CANCELLATION_REFUND_NOTES.some((start) => notes?.startsWith(start));

/** Cash movement of a cancelled order. Its refund does not say the session. */
export const CANCELLATION_CASH_OUT = {
  reference: 'order_cancelled',
  payment_method: 'cash',
} as const;

/** Marcador de un `sale` ya compensado y desvinculado de su pago (BL-1). */
export const UNLINKED_SALE_NOTES_PREFIX = 'Desvinculado del pago #';

/** QUI-1171 — mensaje al pedir el reporte de una caja abierta en cierre ciego. */
export const BLIND_CLOSE_OPEN_REPORT_MESSAGE =
  'El cierre de caja ciego está activo: el reporte de una caja abierta no se muestra. Cuando la caja se cierre, el detalle queda en Cajas registradoras y llega por correo al dueño.';
