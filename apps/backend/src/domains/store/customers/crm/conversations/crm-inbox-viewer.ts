import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import {
  ErrorCodeEntry,
  ErrorCodes,
  VendixHttpException,
} from '../../../../../common/errors';
import { CRM_SEE_ALL_PERMISSION } from '../shared/crm-access';

/**
 * Seeing every conversation of the store comes with being able to assign them
 * (r7 N9: the same constant as the rest of the CRM, not a copy).
 */
export const CRM_INBOX_SEE_ALL_PERMISSION = CRM_SEE_ALL_PERMISSION;
export const CRM_INBOX_READ_PERMISSION = 'store:crm_inbox:read';

export interface InboxViewer {
  store_id: number;
  user_id: number;
  can_see_all: boolean;
}

/**
 * Store and user of the request. Without a store context the inbox answers
 * `notFound` (the caller's 404), never another store's data.
 */
export function resolveInboxViewer(
  notFound: ErrorCodeEntry = ErrorCodes.CRM_INBOX_001,
): InboxViewer {
  const context = RequestContextService.getContext();
  if (!context?.store_id || !context.user_id) {
    throw new VendixHttpException(notFound);
  }
  return {
    store_id: context.store_id,
    user_id: context.user_id,
    can_see_all:
      !!context.is_super_admin ||
      !!context.is_owner ||
      !!context.permissions?.includes(CRM_INBOX_SEE_ALL_PERMISSION),
  };
}

/** Without `store:crm_inbox:assign` a user only sees what is assigned to them. */
export function inboxVisibility(
  viewer: InboxViewer,
): Prisma.crm_conversationsWhereInput {
  return viewer.can_see_all ? {} : { assigned_user_id: viewer.user_id };
}

/**
 * Whether the user of the request may open a chat, for screens outside the
 * inbox that link to it (QUI-1482): the same rule the inbox applies.
 */
export function chatAccess(): (conversation: { assigned_user_id: number | null }) => boolean {
  const context = RequestContextService.getContext();
  const viewer = resolveInboxViewer();
  const reads =
    !!context?.is_super_admin ||
    !!context?.is_owner ||
    !!context?.permissions?.includes(CRM_INBOX_READ_PERMISSION);
  return (conversation) =>
    reads && (viewer.can_see_all || conversation.assigned_user_id === viewer.user_id);
}
