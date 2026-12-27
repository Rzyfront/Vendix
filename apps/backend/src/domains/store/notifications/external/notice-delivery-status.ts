import type { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { DELIVERY_BACKOFF_MINUTES, DELIVERY_MAX_ATTEMPTS } from '../notification-delivery.constants';

/**
 * Estado que Meta reporta de un WhatsApp de aviso externo (webhook). Estos
 * mensajes no pasan por la bandeja de clientes: llevan cifras de la tienda.
 * Un fallo pasajero vuelve a la cola, dentro del mismo tope de intentos.
 * Devuelve `false` si el mensaje no es de un aviso.
 */
export async function applyNoticeWhatsappStatus(
  prisma: GlobalPrismaService,
  store_id: number,
  provider_message_id: string,
  status: string,
  at: Date = new Date(),
  retryable = false,
): Promise<boolean> {
  const failed = status === 'failed';
  const delivery = await prisma.notice_recipient_deliveries.findFirst({
    where: { store_id, provider_message_id },
    select: { id: true, attempts: true, recipient_id: true, flow_key: true, source_id: true },
  });
  if (delivery) {
    const retry =
      failed &&
      retryable &&
      delivery.attempts < DELIVERY_MAX_ATTEMPTS &&
      !(await resentLater(prisma, store_id, delivery));
    if (retry) {
      const wait = DELIVERY_BACKOFF_MINUTES[Math.max(delivery.attempts, 1) - 1];
      // Conserva el identificador: si Meta repite el aviso, la fila ya no está
      // en `sent` y nada cambia; si al final llegó, se marca entregado.
      await prisma.notice_recipient_deliveries.updateMany({
        where: { id: delivery.id, status: 'sent', delivered_at: null },
        data: {
          status: 'pending',
          next_attempt_at: new Date(Date.now() + wait * 60_000),
          error: 'WhatsApp no pudo entregar el mensaje.',
        },
      });
    } else if (failed) {
      await prisma.notice_recipient_deliveries.updateMany({
        where: { id: delivery.id, status: 'sent', delivered_at: null },
        data: { status: 'failed', error: 'WhatsApp no pudo entregar el mensaje.' },
      });
    } else if (status === 'delivered' || status === 'read') {
      await prisma.notice_recipient_deliveries.updateMany({
        where: { id: delivery.id, delivered_at: null },
        data: { status: 'sent', delivered_at: at, error: null },
      });
    }
    return true;
  }
  const recipient = await prisma.notice_recipients.findFirst({
    where: { store_id, confirmation_message_id: provider_message_id },
    select: { id: true },
  });
  if (!recipient) return false;
  if (failed) {
    await prisma.notice_recipients.updateMany({
      where: { id: recipient.id, status: 'pending' },
      data: { confirmation_error: 'WhatsApp no pudo entregar la confirmación.', confirmation_sent_at: null },
    });
  }
  return true;
}

/** Alguien ya lo reenvió a mano: reintentar este lo mandaría dos veces. */
async function resentLater(
  prisma: GlobalPrismaService,
  store_id: number,
  delivery: { id: number; recipient_id: number | null; flow_key: string; source_id: number },
): Promise<boolean> {
  const { id, recipient_id, flow_key, source_id } = delivery;
  const later = await prisma.notice_recipient_deliveries.count({
    where: { store_id, flow_key, source_id, recipient_id, id: { gt: id } },
  });
  return later > 0;
}
