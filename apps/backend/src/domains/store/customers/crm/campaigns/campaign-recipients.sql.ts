import { Prisma } from '@prisma/client';
import { OPT_OUT_KEYWORDS, OPT_OUT_MAX_LENGTH } from '../../../../../messaging/utils/opt-out-keywords.util';
import { OPT_OUT_ORIGIN_KEYS } from '../contact-link/link-conversation';
import { EMAIL_AUTO_REPLY_ORIGIN_KEY } from '../inbound/crm-email-reply.types';
import { CAMPAIGN_CHANNEL_TRAITS, type CampaignChannel } from './crm-campaign-audience';

/** Days after receiving a campaign in which a message of the customer answers it. */
export const CAMPAIGN_REPLY_DAYS = 7;

/**
 * Results a send can be filtered by (QUI-1482). Each one is a figure of the
 * summary, so the list always has as many rows as the figure says. The last
 * three split who got the message for the follow-up: `unread` + `read_no_reply`
 * + `replied` = `sent`. `no_reply` is the split of SMS, which never tells reads.
 */
export const CAMPAIGN_RESULTS = [
  'sent',
  'delivered',
  'read',
  'replied',
  'failed',
  'pending',
  'opted_out',
  'unread',
  'read_no_reply',
  'no_reply',
] as const;
export type CampaignResult = (typeof CAMPAIGN_RESULTS)[number];

export interface RecipientResultRow {
  id: number;
  conversation_id: number;
  customer_id: number | null;
  reply_id: number | null;
  replied_at: Date | null;
  opted_out_at: Date | null;
}

const LEFT = Prisma.sql`('sent', 'delivered', 'read')`;
const CONSENT_COLUMN: Record<CampaignChannel, Prisma.Sql> = {
  whatsapp: Prisma.sql`su."whatsapp_consent"`,
  sms: Prisma.sql`su."sms_consent"`,
  email: Prisma.sql`su."email_consent"`,
  loyalty_card: Prisma.sql`NULL`,
};

/** When a message reached the customer; the state may be told before the send is. */
const arrival = (alias: Prisma.Sql) =>
  Prisma.sql`COALESCE(${alias}."sent_at", ${alias}."delivered_at", ${alias}."read_at", ${alias}."created_at")`;

/**
 * Whether an inbound message only asks to stop. Messages from before the
 * marks existed are told by their text, normalized as `isOptOutKeyword` does.
 */
const asksToStop = (alias: Prisma.Sql) => Prisma.sql`(
  COALESCE(${alias}."origin_key", '') = ANY(${[...OPT_OUT_ORIGIN_KEYS]}::text[])
  OR (char_length(COALESCE(${alias}."body", '')) <= ${OPT_OUT_MAX_LENGTH}::int
    AND btrim(regexp_replace(
      upper(regexp_replace(normalize(COALESCE(${alias}."body", ''), NFD), ${'[\\u0300-\\u036f]'}, '', 'g')),
      '[^A-Z]+', ' ', 'g')) = ANY(${[...OPT_OUT_KEYWORDS]}::text[])))`;

/** Whether an inbound message answers something: not an opt-out nor an automatic email. */
const isAnswer = (alias: Prisma.Sql) => Prisma.sql`(
  COALESCE(${alias}."origin_key", '') <> ${EMAIL_AUTO_REPLY_ORIGIN_KEY}::text AND NOT ${asksToStop(alias)})`;

/** The first message of the customer after getting the campaign. */
const firstAnswer = Prisma.sql`SELECT i."id", COALESCE(i."sent_at", i."created_at") AS "at"
      FROM "crm_messages" i
      WHERE w."status" IN ${LEFT}
        AND i."conversation_id" = w."conversation_id" AND i."direction"::text = 'inbound'
        AND ${isAnswer(Prisma.sql`i`)}
        AND COALESCE(i."sent_at", i."created_at") > w."since"
        AND COALESCE(i."sent_at", i."created_at") <= w."until"`;

/**
 * On the card nobody answers: what counts is the first purchase after getting
 * the benefit, «Volvió» (QUI-1492). A sale that was undone is not one.
 */
const cameBack = (storeId: number) => Prisma.sql`SELECT e."id", (e."paid_at" AT TIME ZONE 'UTC') AS "at"
      FROM "loyalty_evaluations" e
      WHERE w."status" IN ${LEFT}
        AND e."account_id" = NULLIF(substring(w."contact_address" from '^loyalty:([0-9]+)$'), '')::int
        AND e."store_id" = ${storeId}
        AND COALESCE(e."reason_code", '') NOT IN ('sale_void', 'not_paid')
        AND (e."paid_at" AT TIME ZONE 'UTC') > w."since"
        AND (e."paid_at" AT TIME ZONE 'UTC') <= w."until"`;

/**
 * Recipients of a send with their first answer and their opt-out, both read
 * from what happened and not from a saved mark, so old sends are right too.
 *
 * Answered: the first message of the customer in the same chat (one chat per
 * channel and contact) after getting the campaign, within
 * {@link CAMPAIGN_REPLY_DAYS}, and before the next campaign got there: with
 * two campaigns, the answer counts for the last one. «BAJA» and automatic
 * emails are not answers (see {@link isAnswer}). Opted out follows the
 * same window, and only when the customer did it: writing «BAJA» is enough,
 * also when no change of permission was recorded for it.
 *
 * Raw SQL: the store is filtered here, the scope of Prisma does not apply.
 */
function recipientsCte(storeId: number, campaignId: number, channel: string): Prisma.Sql {
  const consent = CONSENT_COLUMN[channel as CampaignChannel] ?? CONSENT_COLUMN.whatsapp;
  return Prisma.sql`WITH mine AS (
    SELECT m."id", m."conversation_id", m."status"::text AS "status", c."customer_id", c."contact_address",
      ${arrival(Prisma.sql`m`)} AS "since"
    FROM "crm_messages" m
    JOIN "crm_conversations" c ON c."id" = m."conversation_id"
    WHERE m."store_id" = ${storeId} AND m."campaign_id" = ${campaignId}
  ), windowed AS (
    SELECT mine.*, LEAST(mine."since" + make_interval(days => ${CAMPAIGN_REPLY_DAYS}::int), nxt."at") AS "until"
    FROM mine
    LEFT JOIN LATERAL (
      SELECT MIN(${arrival(Prisma.sql`n`)}) AS "at"
      FROM "crm_messages" n
      WHERE n."conversation_id" = mine."conversation_id"
        AND n."campaign_id" IS NOT NULL AND n."campaign_id" <> ${campaignId}
        AND n."status"::text IN ${LEFT}
        AND ${arrival(Prisma.sql`n`)} > mine."since"
    ) nxt ON mine."status" IN ${LEFT}
  ), recipients AS (
    SELECT w."id", w."status", w."conversation_id", w."customer_id",
      reply."id" AS "reply_id", reply."at" AS "replied_at",
      COALESCE(told."at", asked."at", CASE
        WHEN w."status" IN ${LEFT} AND ${consent}::text = 'opted_out'
          AND su."consent_updated_at" > w."since" AND su."consent_updated_at" <= w."until"
          AND NOT EXISTS (
            SELECT 1 FROM "crm_consent_events" e
            WHERE e."store_id" = ${storeId} AND e."customer_id" = w."customer_id" AND e."consent" = ${channel}
          )
        THEN su."consent_updated_at" END) AS "opted_out_at"
    FROM windowed w
    LEFT JOIN LATERAL (
      ${channel === 'loyalty_card' ? cameBack(storeId) : firstAnswer}
      ORDER BY 2, 1 LIMIT 1
    ) reply ON TRUE
    LEFT JOIN LATERAL (
      SELECT MIN(e."created_at") AS "at"
      FROM "crm_consent_events" e
      WHERE w."status" IN ${LEFT}
        AND e."store_id" = ${storeId} AND e."customer_id" = w."customer_id"
        AND e."consent" = ${channel} AND e."new_value"::text = 'opted_out'
        AND e."source" IN ('whatsapp_keyword', 'whatsapp_button', 'unsubscribe_link')
        AND e."created_at" > w."since" AND e."created_at" <= w."until"
    ) told ON TRUE
    LEFT JOIN LATERAL (
      SELECT MIN(COALESCE(i."sent_at", i."created_at")) AS "at"
      FROM "crm_messages" i
      WHERE ${CAMPAIGN_CHANNEL_TRAITS[channel as CampaignChannel]?.keyword_opt_out ? Prisma.sql`TRUE` : Prisma.sql`FALSE`}
        AND w."status" IN ${LEFT}
        AND i."conversation_id" = w."conversation_id" AND i."direction"::text = 'inbound'
        AND ${asksToStop(Prisma.sql`i`)}
        AND COALESCE(i."sent_at", i."created_at") > w."since"
        AND COALESCE(i."sent_at", i."created_at") <= w."until"
    ) asked ON TRUE
    LEFT JOIN "store_users" su ON su."store_id" = ${storeId} AND su."user_id" = w."customer_id"
  )`;
}

function resultCondition(result: CampaignResult | undefined): Prisma.Sql {
  switch (result) {
    case undefined:
      return Prisma.sql`TRUE`;
    case 'sent':
      return Prisma.sql`r."status" IN ${LEFT}`;
    case 'delivered':
      return Prisma.sql`r."status" IN ('delivered', 'read')`;
    case 'read':
      return Prisma.sql`r."status" = 'read'`;
    case 'replied':
      return Prisma.sql`r."reply_id" IS NOT NULL`;
    case 'failed':
      return Prisma.sql`r."status" IN ('failed', 'bounced')`;
    case 'pending':
      return Prisma.sql`r."status" IN ('queued', 'sending')`;
    case 'opted_out':
      return Prisma.sql`r."opted_out_at" IS NOT NULL`;
    case 'unread':
      return Prisma.sql`r."status" IN ('sent', 'delivered') AND r."reply_id" IS NULL`;
    case 'read_no_reply':
      return Prisma.sql`r."status" = 'read' AND r."reply_id" IS NULL`;
    case 'no_reply':
      return Prisma.sql`r."status" IN ${LEFT} AND r."reply_id" IS NULL`;
  }
}

/** Who asked to stop is never followed up, whatever group they are in. */
const FOLLOWED = Prisma.sql`r."customer_id" IS NOT NULL AND r."opted_out_at" IS NULL`;
const followed = (group: CampaignResult) =>
  Prisma.sql`(COUNT(DISTINCT r."customer_id") FILTER (WHERE ${FOLLOWED} AND ${resultCondition(group)}))::int`;

export interface CampaignAnswersRow {
  replied: number;
  replied_read: number;
  opted_out: number;
  follow_unread: number;
  follow_read_no_reply: number;
  follow_no_reply: number;
  follow_replied: number;
}

/**
 * Answers and opt-outs of a send; `replied_read` are the answers of who read
 * it, and `follow_*` the customers {@link campaignCustomersSql} returns.
 */
export function campaignAnswersSql(storeId: number, campaignId: number, channel: string): Prisma.Sql {
  return Prisma.sql`${recipientsCte(storeId, campaignId, channel)}
    SELECT COUNT(r."reply_id")::int AS "replied",
      (COUNT(r."reply_id") FILTER (WHERE r."status" = 'read'))::int AS "replied_read",
      COUNT(r."opted_out_at")::int AS "opted_out",
      ${followed('unread')} AS "follow_unread",
      ${followed('read_no_reply')} AS "follow_read_no_reply",
      ${followed('no_reply')} AS "follow_no_reply",
      ${followed('replied')} AS "follow_replied"
    FROM recipients r`;
}

/** One page of recipients with `result`, and in every row how many there are. */
export function campaignRecipientsSql(
  storeId: number,
  campaignId: number,
  channel: string,
  query: { result?: CampaignResult; search?: string; offset: number; limit: number },
): Prisma.Sql {
  const words = (query.search ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const named = words.map(
    (word) =>
      Prisma.sql`AND strpos(lower(concat_ws(' ', u."first_name", u."last_name", u."legal_name")), ${word}) > 0`,
  );
  return Prisma.sql`${recipientsCte(storeId, campaignId, channel)}
    SELECT r."id", r."conversation_id", r."customer_id", r."reply_id", r."replied_at", r."opted_out_at",
      COUNT(*) OVER ()::int AS "total"
    FROM recipients r
    LEFT JOIN "users" u ON u."id" = r."customer_id"
    WHERE ${resultCondition(query.result)} ${named.length ? Prisma.join(named, ' ') : Prisma.empty}
    ORDER BY r."id" LIMIT ${query.limit} OFFSET ${query.offset}`;
}

/** Customers of a follow-up group, once each, without who opted out nor contacts without a customer. */
export function campaignCustomersSql(
  storeId: number,
  campaignId: number,
  channel: string,
  result: CampaignResult,
): Prisma.Sql {
  return Prisma.sql`${recipientsCte(storeId, campaignId, channel)}
    SELECT DISTINCT r."customer_id" FROM recipients r
    WHERE ${FOLLOWED} AND ${resultCondition(result)}
    ORDER BY 1`;
}
