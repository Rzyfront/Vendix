import { RequestContextService } from '@common/context/request-context.service';

/** Audit reasons that say who sent or scheduled a campaign. */
const SENT_REASONS = ['crm_campaign_send', 'crm_campaign_scheduled', 'crm_campaign_rescheduled'];

/** Who the person confirmed the send through; `null` = the Vendix screen. */
export type CampaignSendVia = 'vex' | 'external_ai' | null;

/** A send made by the assistant, or by an AI connected from outside. */
export function assistantVia(): Exclude<CampaignSendVia, null> {
  return RequestContextService.getContext()?.external_ai ? 'external_ai' : 'vex';
}

/** Internal: never part of what the customer receives. */
export interface CampaignSender {
  id: number;
  name: string;
  via: CampaignSendVia;
}

interface SenderReader {
  audit_logs: {
    findMany: (args: {
      where: { store_id: number; resource: string; resource_id: { in: number[] } };
      orderBy: { id: 'desc' };
      select: { resource_id: true; user_id: true; metadata: true };
    }) => Promise<Array<{ resource_id: number | null; user_id: number | null; metadata: unknown }>>;
  };
  withoutScope(): {
    users: {
      findMany: (args: {
        where: { id: { in: number[] } };
        select: { id: true; first_name: true; last_name: true };
      }) => PromiseLike<Array<{ id: number; first_name: string | null; last_name: string | null }>>;
    };
  };
}

/**
 * Person who confirmed each send, from its audit trail (QUI-1482): a draft may
 * be created by one person and sent by another; a scheduled one shows who
 * scheduled it, or moved its date, last. Sends without that trail show who created them. With
 * `includeRetries`, whoever asked to retry the failed ones last.
 */
export async function campaignSenders(
  prisma: SenderReader,
  storeId: number,
  campaigns: Array<{ id: number; created_by_user_id: number | null }>,
  { includeRetries = false } = {},
): Promise<Map<number, CampaignSender>> {
  const senders = new Map<number, CampaignSender>();
  const reasons = includeRetries ? [...SENT_REASONS, 'crm_campaign_retry'] : SENT_REASONS;
  if (!campaigns.length) return senders;
  const logs = await prisma.audit_logs.findMany({
    where: {
      store_id: storeId,
      resource: 'crm_campaigns',
      resource_id: { in: campaigns.map((campaign) => campaign.id) },
    },
    orderBy: { id: 'desc' },
    select: { resource_id: true, user_id: true, metadata: true },
  });
  const confirmed = new Map<number, { user_id: number; via: CampaignSendVia }>();
  for (const log of logs) {
    const { reason, via } = (log.metadata ?? {}) as { reason?: unknown; via?: unknown };
    if (!log.resource_id || !log.user_id || confirmed.has(log.resource_id)) continue;
    if (typeof reason !== 'string' || !reasons.includes(reason)) continue;
    confirmed.set(log.resource_id, {
      user_id: log.user_id,
      via: via === 'vex' || via === 'external_ai' ? via : null,
    });
  }
  const userOf = (campaign: { id: number; created_by_user_id: number | null }) =>
    confirmed.get(campaign.id)?.user_id ?? campaign.created_by_user_id;
  const ids = [...new Set(campaigns.map(userOf).filter((id): id is number => !!id))];
  const people = ids.length
    ? await prisma.withoutScope().users.findMany({
        where: { id: { in: ids } },
        select: { id: true, first_name: true, last_name: true },
      })
    : [];
  for (const campaign of campaigns) {
    const person = people.find((row) => row.id === userOf(campaign));
    if (!person) continue;
    senders.set(campaign.id, {
      id: person.id,
      name: personName(person),
      via: confirmed.get(campaign.id)?.via ?? null,
    });
  }
  return senders;
}

export function personName(
  person: { first_name: string | null; last_name: string | null } | null | undefined,
): string {
  return [person?.first_name, person?.last_name]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(' ');
}
