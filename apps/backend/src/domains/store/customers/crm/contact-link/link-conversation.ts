import { isOptOutKeyword } from '../../../../../messaging/utils/opt-out-keywords.util';
import { ConsentDb, recordConsentChanges } from '../../consent/customer-consent';

/**
 * `crm_messages.origin_key` of an inbound «BAJA»/«STOP». The text is enough to
 * recognise a keyword; a button may carry it only in its payload, which the
 * message does not keep.
 */
export const OPT_OUT_ORIGIN_KEYS = ['whatsapp_keyword', 'whatsapp_button'] as const;
export type OptOutOrigin = (typeof OPT_OUT_ORIGIN_KEYS)[number];

const OPT_OUT_NOTE = 'Pidió la baja por WhatsApp antes de estar vinculado como cliente';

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

/**
 * Opts the customer out of WhatsApp marketing when this chat asked for it.
 * An answer recorded after the «BAJA» (a later «sí») stands.
 */
export async function applyConversationOptOut(
  db: Pick<LinkTx, 'crm_messages' | 'store_users' | 'crm_consent_events'>,
  { store_id, conversation_id, customer_id }: LinkInput,
): Promise<void> {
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
  if (!asked) return;
  const at = asked.sent_at ?? asked.created_at;

  const current = await db.store_users.findFirst({
    where: { store_id, user_id: customer_id },
    select: { whatsapp_consent: true, consent_updated_at: true },
  });
  if (!current || current.whatsapp_consent === 'opted_out') return;
  const last = await db.crm_consent_events.findFirst({
    where: { store_id, customer_id, consent: 'whatsapp' },
    select: { created_at: true },
    orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
  });
  // A «sí» older than the history only has the date of the row.
  const answeredAt =
    last?.created_at ??
    (current.whatsapp_consent === 'opted_in' ? current.consent_updated_at : null);
  if (answeredAt && answeredAt > at) return;

  await recordConsentChanges(db as unknown as ConsentDb, {
    store_id,
    customer_id,
    changes: { whatsapp: 'opted_out' },
    source: optOutOrigin(asked) ?? 'whatsapp_keyword',
    actor_user_id: null,
    note: OPT_OUT_NOTE,
    at,
  });
}

function optOutOrigin(row: InboundText): OptOutOrigin | undefined {
  return OPT_OUT_ORIGIN_KEYS.find((key) => key === row.origin_key);
}
