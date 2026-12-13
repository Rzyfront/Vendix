import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';

/** `crm_source` written on a customer that arrives through a Meta ad. */
export const META_AD_CUSTOMER_SOURCE = 'meta_ad';

/**
 * Ad data Meta sends in `messages[].referral` on the first message of a chat
 * opened from a «Click to WhatsApp» ad. Meta does NOT send the campaign:
 * that needs the Marketing API (out of scope, QUI-1216), so the owner groups
 * ads by hand with `crm_ad_campaigns`.
 */
export interface MetaAdReferral {
  source_id: string;
  source_type: string;
  headline: string | null;
  body: string | null;
  source_url: string | null;
  ctwa_clid: string | null;
}

const text = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
};

/** The ad link only when it is a well-formed http(s) URL; it ends in an href. */
const httpUrl = (value: unknown): string | null => {
  const url = text(value, 1000);
  if (!url) return null;
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
};

/**
 * The ad referral of an inbound message, or null when the message has none or
 * it is not an ad (Meta also sends `source_type: "post"` for page posts).
 */
export function parseMetaAdReferral(message: unknown): MetaAdReferral | null {
  const referral = (message as { referral?: unknown } | null)?.referral;
  if (!referral || typeof referral !== 'object') return null;
  const raw = referral as Record<string, unknown>;
  const sourceType = text(raw.source_type, 20);
  const sourceId = text(raw.source_id, 120);
  if (sourceType !== 'ad' || !sourceId) return null;
  return {
    source_id: sourceId,
    source_type: sourceType,
    headline: text(raw.headline, 300),
    body: text(raw.body, 5000),
    source_url: httpUrl(raw.source_url),
    ctwa_clid: text(raw.ctwa_clid, 255),
  };
}

/** The Prisma delegates the capture needs (global client, store from the channel). */
export type MetaAdReferralPrisma = Pick<
  GlobalPrismaService,
  'crm_ads' | 'crm_ad_chats' | 'crm_conversations' | 'store_users'
>;

export interface CaptureMetaAdReferralInput {
  store_id: number;
  conversation_id: number;
  customer_id: number | null;
  provider_message_id: string;
  /** The message opened the conversation and no customer had the phone. */
  new_contact: boolean;
  at: Date;
  referral: MetaAdReferral;
}

/**
 * Saves where a chat came from (QUI-1216). Idempotent: the ad is unique per
 * `(store_id, source_id)` and the chat per `(ad_id, conversation_id)`, so a
 * re-delivered webhook or a second click on the same ad adds no chat.
 *
 * - The conversation keeps the latest ad that opened it.
 * - The customer keeps the first ad, only when it had no origin
 *   (`crm_source` null), and its `crm_source` becomes `meta_ad`.
 *
 * Every write carries the channel's `store_id`.
 */
export async function captureMetaAdReferral(
  prisma: MetaAdReferralPrisma,
  input: CaptureMetaAdReferralInput,
): Promise<{ ad_id: number; chat_created: boolean }> {
  const { referral, store_id, at } = input;
  const ad = await prisma.crm_ads.upsert({
    where: {
      store_id_source_id: { store_id, source_id: referral.source_id },
    },
    create: {
      store_id,
      source_id: referral.source_id,
      source_type: referral.source_type,
      headline: referral.headline,
      body: referral.body,
      source_url: referral.source_url,
      first_seen_at: at,
      last_seen_at: at,
    },
    update: {
      // Meta may edit the creative: keep the latest texts, never blank them.
      ...(referral.headline ? { headline: referral.headline } : {}),
      ...(referral.body ? { body: referral.body } : {}),
      ...(referral.source_url ? { source_url: referral.source_url } : {}),
      last_seen_at: at,
    },
    select: { id: true },
  });

  const chat = await prisma.crm_ad_chats.createMany({
    data: [
      {
        store_id,
        ad_id: ad.id,
        conversation_id: input.conversation_id,
        provider_message_id: input.provider_message_id,
        ctwa_clid: referral.ctwa_clid,
        new_contact: input.new_contact,
        first_chat_at: at,
      },
    ],
    skipDuplicates: true,
  });

  await prisma.crm_conversations.updateMany({
    where: {
      id: input.conversation_id,
      store_id,
      // A late retry of an older referral never replaces a newer ad.
      OR: [{ ad_referred_at: null }, { ad_referred_at: { lte: at } }],
    },
    data: { ad_id: ad.id, ad_referred_at: at },
  });

  if (input.customer_id) {
    await assignCustomerAdOrigin(prisma, store_id, input.customer_id, ad.id, at);
  }
  return { ad_id: ad.id, chat_created: chat.count > 0 };
}

/**
 * Marks the customer as arrived through the ad, only when it had no origin.
 * Also used when a conversation that came from an ad is linked later.
 */
export async function assignCustomerAdOrigin(
  prisma: Pick<MetaAdReferralPrisma, 'store_users'>,
  storeId: number,
  customerId: number,
  adId: number,
  at: Date,
): Promise<void> {
  await prisma.store_users.updateMany({
    where: { store_id: storeId, user_id: customerId, crm_source: null },
    data: {
      crm_source: META_AD_CUSTOMER_SOURCE,
      crm_ad_id: adId,
      crm_ad_at: at,
    },
  });
}
