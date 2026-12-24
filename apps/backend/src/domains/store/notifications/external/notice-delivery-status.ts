import type { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';

/**
 * Estado que Meta reporta de un WhatsApp de aviso externo (webhook). Estos
 * mensajes no pasan por la bandeja de clientes: llevan cifras de la tienda.
 * Devuelve `false` si el mensaje no es de un aviso.
 */
export async function applyNoticeWhatsappStatus(
  prisma: GlobalPrismaService,
  store_id: number,
  provider_message_id: string,
  status: string,
  at: Date = new Date(),
): Promise<boolean> {
  const failed = status === 'failed';
  const delivery = await prisma.notice_recipient_deliveries.findFirst({
    where: { store_id, provider_message_id },
    select: { id: true },
  });
  if (delivery) {
    if (failed) {
      await prisma.notice_recipient_deliveries.updateMany({
        where: { id: delivery.id, delivered_at: null },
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
