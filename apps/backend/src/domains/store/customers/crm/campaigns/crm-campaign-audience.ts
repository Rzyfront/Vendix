import {
  SmsPriceTable,
  estimateSmsCost,
  normalizeE164,
  pricePerSegment,
} from '../../../../../messaging/utils/sms.util';
import {
  EMAIL_FALLBACK_PRICE_USD,
  SMS_FALLBACK_PRICE_PER_SEGMENT_USD,
  WHATSAPP_FALLBACK_PRICE_USD as WHATSAPP_FALLBACK,
} from '../../../../../messaging/pricing/messaging-prices.constants';
import type { SegmentRecipientRow } from '../segments/crm-segment-query.service';
import {
  WA_TEMPLATE_SCOPE_GROUPS,
  WA_TEMPLATE_TOKENS,
  waTemplateToken,
} from '../templates/whatsapp-templates';
import { consentGranted } from '../../consent/customer-consent';

export const CAMPAIGN_CHANNELS = ['whatsapp', 'sms', 'email'] as const;
export type CampaignChannel = (typeof CAMPAIGN_CHANNELS)[number];

export const PROVIDER_BY_CAMPAIGN_CHANNEL: Record<CampaignChannel, string> = {
  whatsapp: 'meta_cloud',
  sms: 'sns_sms',
  email: 'ses_email',
};

/**
 * Closed catalog of per-recipient placeholders for body, subject and template
 * variables. Any other `{…}` token is rejected, never sent literally.
 */
export const CAMPAIGN_PLACEHOLDERS = ['first_name', 'last_name', 'store_name'] as const;
/**
 * QUI-1132: the business data a campaign knows (customer, store, send date)
 * from the shared token catalog, written `{customer.full_name}`.
 */
export const CAMPAIGN_TOKENS: readonly string[] = WA_TEMPLATE_TOKENS.filter((t) =>
  WA_TEMPLATE_SCOPE_GROUPS.campaign.includes(t.group),
).map((t) => t.token);
const PLACEHOLDER_PATTERN = /\{([a-z_]+(?:\.[a-z_]+)?)\}/g;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Fallback prices (USD), deliberately on the high side: an estimate never undershoots. */
export const WHATSAPP_FALLBACK_PRICE_USD = WHATSAPP_FALLBACK;
export const EMAIL_DEFAULT_PRICE_USD = EMAIL_FALLBACK_PRICE_USD;

export interface CampaignRecipient {
  customer_id: number;
  address: string;
  first_name: string;
  last_name: string;
  /** Receives it without a recorded answer about the channel (decision 7C). */
  unknown_consent?: boolean;
}

export interface CampaignAudience {
  eligible: CampaignRecipient[];
  /** Opted out of the channel, or (WhatsApp marketing) without a valid «sí». */
  excluded_no_consent: number;
  /** QUI-1217: part of `excluded_no_consent` that unsubscribed (said no or «BAJA»). */
  excluded_opted_out: number;
  /**
   * QUI-1217: part of `excluded_no_consent` with no recorded answer. Always 0
   * while UNKNOWN_CONSENT_COUNTS_AS is `opted_in` (decision 7C).
   */
  excluded_unknown: number;
  excluded_no_address: number;
  /** Second customer with the same phone or email: each address gets one message. */
  excluded_duplicate: number;
}

/**
 * Who a campaign may reach (PLAN-CRM §6, Ley 1581): an `opted_out` customer
 * is never a recipient, whatever segment they are in; WhatsApp marketing
 * further needs a «sí» (`opted_in`, or `unknown` under decision 7C,
 * UNKNOWN_CONSENT_COUNTS_AS). Evaluated again when the campaign is
 * dispatched and once more, per message, by `MessagingService`.
 */
export function buildAudience(
  rows: SegmentRecipientRow[],
  channel: CampaignChannel,
  defaultCountryCode = '57',
): CampaignAudience {
  const audience: CampaignAudience = {
    eligible: [],
    excluded_no_consent: 0,
    excluded_opted_out: 0,
    excluded_unknown: 0,
    excluded_no_address: 0,
    excluded_duplicate: 0,
  };
  const seen = new Set<string>();
  for (const row of rows) {
    const consent = consentOf(row, channel);
    if (!hasMarketingConsent(channel, consent)) {
      audience.excluded_no_consent += 1;
      if (consent === 'opted_out') audience.excluded_opted_out += 1;
      else audience.excluded_unknown += 1;
      continue;
    }
    const address = addressOf(row, channel, defaultCountryCode);
    if (!address) {
      audience.excluded_no_address += 1;
      continue;
    }
    if (seen.has(address)) {
      audience.excluded_duplicate += 1;
      continue;
    }
    seen.add(address);
    audience.eligible.push({
      customer_id: row.id,
      address,
      first_name: row.first_name,
      last_name: row.last_name,
      unknown_consent: consent !== 'opted_in',
    });
  }
  return audience;
}

/** Recipients without a recorded permission; the summary tells how many before confirming (QUI-1482). */
export function unknownConsentCount(recipients: CampaignRecipient[]): number {
  return recipients.filter((recipient) => recipient.unknown_consent).length;
}

/**
 * Union of the recipients of several segments (QUI-1133): a customer present
 * in more than one is kept once, ordered by id like a single segment.
 */
export function mergeSegmentRecipients(
  perSegment: SegmentRecipientRow[][],
): SegmentRecipientRow[] {
  if (perSegment.length === 1) return perSegment[0];
  const byId = new Map<number, SegmentRecipientRow>();
  for (const rows of perSegment) {
    for (const row of rows) {
      if (!byId.has(Number(row.id))) byId.set(Number(row.id), row);
    }
  }
  return [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

export function hasMarketingConsent(
  channel: CampaignChannel,
  consent: string | null | undefined,
): boolean {
  // QUI-1217 decision 7C: `unknown` follows UNKNOWN_CONSENT_COUNTS_AS.
  if (channel === 'whatsapp') return consentGranted(consent);
  return consent !== 'opted_out';
}

function consentOf(row: SegmentRecipientRow, channel: CampaignChannel): string {
  if (channel === 'whatsapp') return row.whatsapp_consent;
  if (channel === 'sms') return row.sms_consent;
  return row.email_consent;
}

function addressOf(
  row: SegmentRecipientRow,
  channel: CampaignChannel,
  defaultCountryCode: string,
): string | null {
  if (channel === 'email') {
    const email = row.email?.trim().toLowerCase();
    return email && EMAIL_PATTERN.test(email) ? email : null;
  }
  return normalizeE164(row.phone, defaultCountryCode);
}

/** Unknown placeholders in `text`, e.g. `{password}`. */
export function unknownPlaceholders(text: string | null | undefined): string[] {
  if (!text) return [];
  const unknown = new Set<string>();
  for (const match of text.matchAll(PLACEHOLDER_PATTERN)) {
    if (
      !(CAMPAIGN_PLACEHOLDERS as readonly string[]).includes(match[1]) &&
      !CAMPAIGN_TOKENS.includes(match[1])
    ) {
      unknown.add(match[0]);
    }
  }
  return [...unknown];
}

/**
 * `{first_name}`-style placeholders keep rendering as before (empty when the
 * customer has no value). Catalog tokens (`{customer.full_name}`) take the
 * recipient's value, then `tokens` (store data and send date the dispatcher
 * resolved once per campaign), then the catalog fallback, so a WhatsApp
 * parameter is never empty.
 */
export function renderPlaceholders(
  text: string,
  recipient: Pick<CampaignRecipient, 'first_name' | 'last_name'> & { address?: string },
  storeName: string,
  tokens: Record<string, string> = {},
): string {
  const first = recipient.first_name?.trim() ?? '';
  const last = recipient.last_name?.trim() ?? '';
  const values: Record<string, string> = {
    first_name: first,
    last_name: last,
    store_name: storeName,
  };
  const address = recipient.address ?? '';
  const dotted: Record<string, string> = {
    ...tokens,
    'customer.first_name': first,
    'customer.last_name': last,
    'customer.full_name': [first, last].filter(Boolean).join(' '),
    ...(address.includes('@') ? { 'customer.email': address } : { 'customer.phone': address }),
    'store.name': storeName || tokens['store.name'] || '',
  };
  return text.replace(PLACEHOLDER_PATTERN, (token, key: string) => {
    if (key in values) return values[key];
    if (!CAMPAIGN_TOKENS.includes(key)) return token;
    return dotted[key]?.trim() || waTemplateToken(key)?.fallback || '';
  });
}

/** Already-parsed prices (see `MessagingPricesService.resolve()`). */
export interface CostConfig {
  sms_price_table?: SmsPriceTable;
  whatsapp_price_table?: SmsPriceTable;
  email_price_usd?: number;
}

export interface CampaignContent {
  channel: CampaignChannel;
  body?: string | null;
}

/**
 * Estimated cost in USD of sending `content` to every eligible recipient,
 * rounded up to the 4 decimals of the SMS spend counter. SMS uses the same
 * segment count and price table the `sns_sms` provider reserves with, on the
 * rendered text of each recipient.
 */
export function estimateCampaignCost(
  audience: CampaignRecipient[],
  content: CampaignContent,
  storeName: string,
  config: CostConfig,
): number {
  let total = 0;
  if (content.channel === 'sms') {
    const table = config.sms_price_table ?? {};
    for (const recipient of audience) {
      const text = renderPlaceholders(content.body ?? '', recipient, storeName);
      total += estimateSmsCost(recipient.address, text, table, SMS_FALLBACK_PRICE_PER_SEGMENT_USD).cost;
    }
  } else if (content.channel === 'whatsapp') {
    const table = config.whatsapp_price_table ?? {};
    for (const recipient of audience) {
      total += pricePerSegment(recipient.address, table, WHATSAPP_FALLBACK_PRICE_USD);
    }
  } else {
    const price =
      config.email_price_usd && config.email_price_usd > 0
        ? config.email_price_usd
        : EMAIL_DEFAULT_PRICE_USD;
    total = audience.length * price;
  }
  return Math.ceil(Number((total * 10_000).toFixed(6))) / 10_000;
}
