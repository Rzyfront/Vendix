import { Prisma } from '@prisma/client';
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
