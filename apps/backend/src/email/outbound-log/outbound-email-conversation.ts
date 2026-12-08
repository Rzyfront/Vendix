import { Prisma } from '@prisma/client';
import type { GlobalPrismaService } from '../../prisma/services/global-prisma.service';

/**
 * QUI-1198: finds or creates the email conversation of an address for an
 * automatic outbound email. A new conversation is created closed, unassigned
 * and without unread messages (like campaigns), so automatic emails never
 * flood the inbox; an existing one only moves its `last_message_at`: it is
 * never reopened nor marked unread.
 */
export async function resolveOutboundEmailConversation(
  prisma: GlobalPrismaService,
  input: { store_id: number; address: string; customer_id: number | null; at: Date },
): Promise<{ id: number; customer_id: number | null }> {
  const upsert = () =>
    prisma.crm_conversations.upsert({
      where: {
        store_id_channel_contact_address: {
          store_id: input.store_id,
          channel: 'email',
          contact_address: input.address,
        },
      },
      create: {
        store_id: input.store_id,
        customer_id: input.customer_id,
        channel: 'email',
        contact_address: input.address,
        status: 'closed',
        closed_at: input.at,
        last_message_at: input.at,
      },
      update: { last_message_at: input.at },
      select: { id: true, customer_id: true },
    });

  let conversation: { id: number; customer_id: number | null };
  try {
    conversation = await upsert();
  } catch (error) {
    // Two sends to a new address at once: the loser of the insert race
    // retries and lands on the row the winner created.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      conversation = await upsert();
    } else {
      throw error;
    }
  }

  if (!conversation.customer_id && input.customer_id) {
    // A contact recorded before being a customer: link it now. Never
    // reassigns a conversation that already belongs to a customer.
    await prisma.crm_conversations.updateMany({
      where: { id: conversation.id, customer_id: null },
      data: { customer_id: input.customer_id },
    });
    conversation = { ...conversation, customer_id: input.customer_id };
  }
  return conversation;
}

/**
 * Customer of the store whose account email is `address` (case-insensitive),
 * or `null`. Only users with the `customer` role and a membership in that
 * store: staff and other stores' customers never match.
 */
export async function findStoreCustomerIdByEmail(
  prisma: GlobalPrismaService,
  storeId: number,
  address: string,
): Promise<number | null> {
  const user = await prisma.users.findFirst({
    where: {
      email: { equals: address, mode: 'insensitive' },
      store_users: { some: { store_id: storeId } },
      user_roles: { some: { roles: { name: 'customer' } } },
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  return user?.id ?? null;
}
