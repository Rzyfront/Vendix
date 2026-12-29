export const CRM_OUTBOUND_QUEUE = 'crm-outbound';

export interface CrmOutboundJob {
  /** `crm_messages.id` of an outbound row in status `queued`. */
  message_id: number;
}

/** Messages per second one store's campaign hands to the outbound queue. */
export const DEFAULT_CAMPAIGN_RATE_PER_STORE = 10;

/** `CRM_OUTBOUND_RATE_PER_STORE`, or its default. */
export function storeOutboundRate(configured: string | undefined): number {
  const rate = Number(configured);
  return Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_CAMPAIGN_RATE_PER_STORE;
}
