import { Prisma, support_tickets } from '@prisma/client';
import { OrganizationPrismaService } from '../../../prisma/services/organization-prisma.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';

/**
 * Store filter for a support ticket, same rule as the ticket list: a store
 * session works with its store; an organization session, with all its stores.
 * The organization filter comes from `OrganizationPrismaService`.
 */
export function ticketStoreWhere(): { store_id?: number } {
  const storeId = RequestContextService.getStoreId();
  return storeId && !RequestContextService.isSuperAdmin()
    ? { store_id: storeId }
    : {};
}

/** Internal notes belong to the Vendix support team. */
export function visibleTicketCommentsWhere(): Prisma.support_commentsWhereInput {
  return RequestContextService.isSuperAdmin() ? {} : { is_internal: false };
}

/** PQRs have their own endpoints: the generic ticket routes answer 404. */
export function assertSupportTicket<T extends { tags?: string[] | null }>(
  ticket: T | null | undefined,
): asserts ticket is T {
  if (!ticket || ticket.tags?.includes('pqr')) {
    throw new VendixHttpException(ErrorCodes.SUP_TICKET_001);
  }
}

/** The ticket a generic route is about to change, or 404. */
export async function loadTicketForWrite(
  prisma: OrganizationPrismaService,
  ticketId: number,
): Promise<support_tickets> {
  const ticket: support_tickets | null =
    await prisma.support_tickets.findUnique({
      where: { id: ticketId, ...ticketStoreWhere() },
    });
  assertSupportTicket(ticket);
  return ticket;
}

/** Tags only the PQR flow may write. */
export function withoutPqrTag(tags: string[]): string[] {
  return tags.filter((tag) => tag !== 'pqr');
}
