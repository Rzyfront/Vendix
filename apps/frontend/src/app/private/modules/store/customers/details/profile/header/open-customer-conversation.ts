import { firstValueFrom } from 'rxjs';
import type { CrmService } from '../../../crm/shared/crm.service';
import type { CrmInboxService } from '../../../crm/inbox/crm-inbox.service';
import type { CrmConversation } from '../../../crm/inbox/crm-inbox.interface';

/**
 * Opens (or reuses) the WhatsApp conversation of a customer, by the phone on
 * file or, without one, the chat the customer started; returns it complete, ready for the inbox composer or the payment
 * link modal. Shared by both quick actions of the profile (QUI-1219 S2).
 */
export async function openCustomerConversation(
  crm: Pick<CrmService, 'openConversation'>,
  inbox: Pick<CrmInboxService, 'get'>,
  customerId: number,
): Promise<CrmConversation> {
  const { id } = await firstValueFrom(crm.openConversation(customerId));
  return firstValueFrom(inbox.get(id));
}
