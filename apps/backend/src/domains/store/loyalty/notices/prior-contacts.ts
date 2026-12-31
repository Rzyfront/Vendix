import type { Prisma } from '@prisma/client';
import type { PriorContact } from '../../accounts-receivable/utils/ley-2300-contact-policy.util';

const WINDOW_MS = 8 * 86_400_000;

/**
 * Lo comercial que ya le llegó a cada persona, en cualquier sede: los avisos de su tarjeta
 * y las campañas por WhatsApp, SMS o correo dirigidas a quienes la tienen. Una campaña por
 * la tarjeta no se suma aparte: su aviso ya está en la primera lista.
 */
export async function priorContacts(
  db: Prisma.TransactionClient,
  input: { organization_id: number; customer_ids: number[]; now: Date; except_notice_id?: number },
): Promise<Map<number, PriorContact[]>> {
  const contacts = new Map<number, PriorContact[]>();
  if (!input.customer_ids.length) return contacts;
  const since = new Date(input.now.getTime() - WINDOW_MS);
  const add = (customer_id: number, contact: PriorContact) =>
    contacts.set(customer_id, [...(contacts.get(customer_id) ?? []), contact]);

  const notices = await db.loyalty_notices.findMany({
    where: {
      ...(input.except_notice_id ? { id: { not: input.except_notice_id } } : {}),
      organization_id: input.organization_id,
      account: { customer_id: { in: input.customer_ids } },
      class: 'commercial',
      sent_at: { gt: since },
    },
    select: { sent_at: true, channel: true, account: { select: { customer_id: true } } },
  });
  for (const row of notices) {
    add(row.account.customer_id, { contacted_at: row.sent_at!, channel: row.channel });
  }

  const messages = await db.crm_messages.findMany({
    where: {
      store: { organization_id: input.organization_id },
      conversation: { customer_id: { in: input.customer_ids } },
      campaign: { loyalty_program_id: { not: null } },
      channel: { not: 'loyalty_card' },
      direction: 'outbound',
      // El que está por salir también cuenta: dos campañas seguidas no le llegan ambas.
      status: { in: ['queued', 'sending', 'sent', 'delivered', 'read'] },
      OR: [{ sent_at: { gt: since } }, { sent_at: null, created_at: { gt: since } }],
    },
    select: { sent_at: true, created_at: true, channel: true, conversation: { select: { customer_id: true } } },
  });
  for (const row of messages) {
    const at = row.sent_at ?? row.created_at;
    // Las fechas de CRM y el reloj de la revisión no son el mismo: nada queda en el futuro.
    add(row.conversation.customer_id!, { contacted_at: at > input.now ? input.now : at, channel: row.channel });
  }
  return contacts;
}
