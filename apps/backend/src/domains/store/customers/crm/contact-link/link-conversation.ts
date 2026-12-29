import { Prisma } from '@prisma/client';
import { OPT_OUT_MAX_LENGTH, isOptOutKeyword } from '../../../../../messaging/utils/opt-out-keywords.util';
import { ConsentDb, recordConsentChanges } from '../../consent/customer-consent';

/**
 * `crm_messages.origin_key` of an inbound «BAJA»/«STOP». The text is enough to
 * recognise a keyword; a button may carry it only in its payload, which the
 * message does not keep.
 */
export const OPT_OUT_ORIGIN_KEYS = ['whatsapp_keyword', 'whatsapp_button'] as const;
export type OptOutOrigin = (typeof OPT_OUT_ORIGIN_KEYS)[number];

const OPT_OUT_NOTE = 'Pidió la baja en un mensaje anterior de WhatsApp';

interface LinkInput {
  store_id: number;
  conversation_id: number;
  customer_id: number;
}

interface InboundText {
  body: string | null;
  origin_key: string | null;
  sent_at: Date | null;
  created_at: Date;
}

/** The delegates used here (global, store-scoped or a transaction). */
interface LinkTx {
  crm_conversations: { updateMany(args: any): PromiseLike<{ count: number }> };
  crm_messages: { findMany(args: any): PromiseLike<InboundText[]> };
  store_users: {
    findFirst(
      args: any,
    ): PromiseLike<{ whatsapp_consent: string; consent_updated_at: Date | null } | null>;
  };
  crm_consent_events: { findFirst(args: any): PromiseLike<{ created_at: Date } | null> };
}

/** `GlobalPrismaService` and `StorePrismaService` both fit. */
interface LinkClient {
  $transaction: (fn: (tx: any) => Promise<any>) => Promise<any>;
}

/**
 * The only way a conversation gets its customer. Links it when it still has
 * none (what a person chose is never replaced) and, in the same transaction,
 * gives the customer the opt-out they asked for while nobody knew who they
 * were. Returns whether it was linked.
 *
 * The `UPDATE` goes first on purpose: it locks the conversation, so a «BAJA»
 * arriving at the same time is either already stored and seen here, or its
 * handler reads the customer linked here.
 */
export function linkConversationToCustomer(db: LinkClient, input: LinkInput): Promise<boolean> {
  return db.$transaction(async (tx: LinkTx) => {
    const { count } = await tx.crm_conversations.updateMany({
      where: { id: input.conversation_id, store_id: input.store_id, customer_id: null },
      data: { customer_id: input.customer_id },
    });
    if (!count) return false;
    await applyConversationOptOut(tx, input);
    return true;
  });
}

/** `GlobalPrismaService` fits; every query below names its store. */
interface PendingOptOutDb
  extends Pick<LinkTx, 'crm_messages' | 'store_users' | 'crm_consent_events'> {
  $queryRaw<T = unknown>(query: Prisma.Sql): PromiseLike<T>;
}

/** Who is about to receive WhatsApp marketing, and at which number (E.164). */
export interface OptOutCandidate {
  customer_id: number;
  address: string;
}

/** Recipients looked up per query. */
const OPT_OUT_LOOKUP_CHUNK = 1000;

interface ShortInboundRow {
  conversation_id: number;
  customer_id: number | null;
  contact_address: string;
  body: string | null;
  origin_key: string | null;
}

/**
 * Right before WhatsApp marketing goes out: records the «BAJA» that stayed
 * only in the messages, because the chat was linked before opt-outs were
 * carried over, is still unlinked, or used a phrase nobody recognised then.
 * Looks at every chat of these customers and of these numbers. Returns the
 * customers who may not be messaged.
 *
 * One query per 1000 recipients; only a chat that did ask costs more.
 */
export async function applyPendingOptOuts(
  db: PendingOptOutDb,
  store_id: number,
  candidates: OptOutCandidate[],
): Promise<Set<number>> {
  const asked = new Map<number, number>();
  for (let i = 0; i < candidates.length; i += OPT_OUT_LOOKUP_CHUNK) {
    const chunk = candidates.slice(i, i + OPT_OUT_LOOKUP_CHUNK);
    const ownerOf = new Map(chunk.map((row) => [row.address, row.customer_id]));
    // The SQL only narrows by length; `isOptOutKeyword` decides.
    const rows = await db.$queryRaw<ShortInboundRow[]>(Prisma.sql`
      SELECT DISTINCT c."id" AS "conversation_id", c."customer_id", c."contact_address",
             m."body", m."origin_key"
      FROM "crm_conversations" c
      JOIN "crm_messages" m ON m."conversation_id" = c."id"
      WHERE c."store_id" = ${store_id}::int
        AND c."channel" = 'whatsapp'
        AND (c."customer_id" = ANY(${chunk.map((row) => row.customer_id)}::int[])
          OR c."contact_address" = ANY(${chunk.map((row) => row.address)}::text[]))
        AND m."store_id" = ${store_id}::int
        AND m."channel" = 'whatsapp'
        AND m."direction" = 'inbound'
        AND (char_length(m."body") <= ${OPT_OUT_MAX_LENGTH}::int
          OR m."origin_key" = ANY(${[...OPT_OUT_ORIGIN_KEYS]}::text[]))`);
    for (const row of rows) {
      if (!optOutOrigin(row) && !isOptOutKeyword(row.body)) continue;
      // A linked chat speaks for its customer; an unlinked one, for the recipient.
      const customer = row.customer_id ?? ownerOf.get(row.contact_address);
      if (customer) asked.set(Number(row.conversation_id), Number(customer));
    }
  }
  const optedOut = new Set<number>();
  for (const [conversation_id, customer_id] of asked) {
    if (await applyConversationOptOut(db, { store_id, conversation_id, customer_id })) {
      optedOut.add(customer_id);
    }
  }
  return optedOut;
}

/**
 * Opts the customer out of WhatsApp marketing when this chat asked for it.
 * A «sí» recorded after the «BAJA» stands; going back to «sin dato» is not a
 * «sí». Returns whether the chat leaves the customer opted out.
 */
export async function applyConversationOptOut(
  db: Pick<LinkTx, 'crm_messages' | 'store_users' | 'crm_consent_events'>,
  { store_id, conversation_id, customer_id }: LinkInput,
): Promise<boolean> {
  const messages = await db.crm_messages.findMany({
    where: {
      store_id,
      conversation_id,
      channel: 'whatsapp',
      direction: 'inbound',
      OR: [{ body: { not: null } }, { origin_key: { in: [...OPT_OUT_ORIGIN_KEYS] } }],
    },
    select: { body: true, origin_key: true, sent_at: true, created_at: true },
    orderBy: { created_at: 'desc' },
  });
  const asked = messages.find((row) => optOutOrigin(row) || isOptOutKeyword(row.body));
  if (!asked) return false;
  const at = asked.sent_at ?? asked.created_at;

  const current = await db.store_users.findFirst({
    where: { store_id, user_id: customer_id },
    select: { whatsapp_consent: true, consent_updated_at: true },
  });
  if (!current) return false;
  if (current.whatsapp_consent === 'opted_out') return true;
  const last = await db.crm_consent_events.findFirst({
    where: { store_id, customer_id, consent: 'whatsapp', new_value: 'opted_in' },
    select: { created_at: true },
    orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
  });
  // A «sí» older than the history only has the date of the row.
  const answeredAt =
    last?.created_at ??
    (current.whatsapp_consent === 'opted_in' ? current.consent_updated_at : null);
  if (answeredAt && answeredAt > at) return false;

  await recordConsentChanges(db as unknown as ConsentDb, {
    store_id,
    customer_id,
    changes: { whatsapp: 'opted_out' },
    source: optOutOrigin(asked) ?? 'whatsapp_keyword',
    actor_user_id: null,
    note: OPT_OUT_NOTE,
    at,
  });
  return true;
}

/**
 * QUI-1495: whether whoever a WhatsApp marketing message was for opted out
 * by now, read again because the message waited (hours or days) for the legal
 * hours. Without a customer of the store, a «BAJA» in this chat since `since`
 * counts; nobody has to be linked for the message to go out.
 */
export async function optedOutWhileWaiting(
  db: PendingOptOutDb,
  input: {
    store_id: number;
    conversation_id: number;
    address: string;
    customer_ids: Array<number | null | undefined>;
    since: Date;
  },
): Promise<boolean> {
  const { store_id, conversation_id, address } = input;
  const customers = [...new Set(input.customer_ids.filter((id): id is number => !!id))];
  let answered = false;
  for (const customer_id of customers) {
    const row = await db.store_users.findFirst({
      where: { store_id, user_id: customer_id },
      select: { whatsapp_consent: true, consent_updated_at: true },
    });
    if (row?.whatsapp_consent === 'opted_out') return true;
    if ((await applyPendingOptOuts(db, store_id, [{ customer_id, address }])).size > 0) return true;
    answered ||= !!row;
  }
  // Their answer is on file, with any «sí» given after a «BAJA».
  if (answered) return false;
  const inbound = await db.crm_messages.findMany({
    where: {
      store_id,
      conversation_id,
      channel: 'whatsapp',
      direction: 'inbound',
      created_at: { gte: input.since },
    },
    select: { body: true, origin_key: true, sent_at: true, created_at: true },
  });
  return inbound.some((row) => !!optOutOrigin(row) || isOptOutKeyword(row.body));
}

function optOutOrigin(row: Pick<InboundText, 'origin_key'>): OptOutOrigin | undefined {
  return OPT_OUT_ORIGIN_KEYS.find((key) => key === row.origin_key);
}
