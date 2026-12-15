import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { findOnlyStoreCustomer } from '../../messaging/contacts/contact-customer-resolver';
import { maskEmail } from './outbound-email-address';

const logger = new Logger('OutboundEmailConversation');

/**
 * QUI-1198: finds or creates the email conversation of an address for an
 * automatic outbound email. A new conversation is created closed, unassigned
 * and without unread messages (like campaigns), so automatic emails never
 * flood the inbox. r10 H1: like campaigns, an automatic email never moves the
 * `last_message_at` of a closed conversation (new or existing), so a closed
 * system thread never climbs to the top of "Todas" or "Sin asignar", which
 * stay ordered by human activity; only an open conversation (a live thread
 * with the customer) moves. It is never reopened nor marked unread. An unlinked conversation is linked to the
 * store customer with that address, even one who became a customer while
 * this email was being recorded (r7 H12).
 */
export async function resolveOutboundEmailConversation(
  prisma: GlobalPrismaService,
  input: { store_id: number; address: string; customer_id: number | null; at: Date },
): Promise<{ id: number; customer_id: number | null }> {
  type Row = { id: number; customer_id: number | null; status: string };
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
      },
      update: {},
      select: { id: true, customer_id: true, status: true },
    });

  let conversation: Row;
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

  if (conversation.status !== 'closed') {
    // Guarded by status: an agent closing it meanwhile keeps it in place.
    await prisma.crm_conversations.updateMany({
      where: { id: conversation.id, status: { not: 'closed' } },
      data: { last_message_at: input.at },
    });
  }

  // r7 H12: the caller looked the customer up before this upsert. A guest who
  // registered in between (`customer.created` found no conversation yet), or
  // a user who joined the store without that event, is looked up again now.
  const customerId =
    conversation.customer_id || input.customer_id
      ? input.customer_id
      : await lateCustomerLookup(prisma, input.store_id, input.address);
  if (!conversation.customer_id && customerId) {
    // A contact recorded before being a customer: link it now. Never
    // reassigns a conversation that already belongs to a customer.
    await prisma.crm_conversations.updateMany({
      where: { id: conversation.id, customer_id: null },
      data: { customer_id: customerId },
    });
    conversation = { ...conversation, customer_id: customerId };
  }
  return { id: conversation.id, customer_id: conversation.customer_id };
}

/** Best effort: a failure leaves the contact grouped by address, as before. */
async function lateCustomerLookup(
  prisma: GlobalPrismaService,
  storeId: number,
  address: string,
): Promise<number | null> {
  try {
    return await findStoreCustomerIdByEmail(prisma, storeId, address);
  } catch (error) {
    logger.warn(
      `Customer lookup after recording failed (store ${storeId}, ${maskEmail(address)}): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
}

/**
 * Customer of the store whose account email is `address`, or `null` when
 * nobody or more than one customer matches. The rule (customer role,
 * membership in that store, not archived, any case) is the shared one of the
 * inbox (QUI-1256): `findStoreCustomersByContact`.
 */
export async function findStoreCustomerIdByEmail(
  prisma: GlobalPrismaService,
  storeId: number,
  address: string,
): Promise<number | null> {
  const match = await findOnlyStoreCustomer(prisma, storeId, {
    kind: 'email',
    value: address,
  });
  return match.customer_id;
}
