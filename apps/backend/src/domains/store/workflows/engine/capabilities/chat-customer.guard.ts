import { WorkflowCapability, WorkflowChatGuard } from '@common/workflows/contract';
import { DIAN_FINAL_CONSUMER_DOCUMENT_NUMBER } from '../../../invoicing/validators/customer-fiscal-identity.validator';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';

/**
 * Release #1900 · «Responder con IA» only acts on the customer of ITS chat.
 * The customer is read from the conversation right before each call (also a
 * retried or approved one), never from what the person wrote or the model
 * proposed.
 */

/**
 * The only answer the AI gets when a call is refused here. The same one for a
 * record that does not exist, of another customer or of another store, and
 * for a chat without customer.
 */
export const CHAT_CUSTOMER_ERROR =
  'No se pudo comprobar que ese dato sea del cliente de este chat, así que no se hizo nada. ' +
  'No digas si existe ni de quién es: ofrece la ayuda de una persona del equipo.';

/** Told to the AI when saving identifying data fails: the reason could say who already exists. */
export const CHAT_SAVE_ERROR =
  'No se pudieron guardar esos datos. No des el motivo: ofrece la ayuda de una persona del equipo.';

export type ChatCallCheck = { ok: true; map: Record<string, unknown> } | { ok: false };

/** Store table behind each record guard; all of them hold `store_id` and `customer_id`. */
const RECORD_TABLE = {
  booking: 'bookings',
  order: 'orders',
  invoice: 'invoices',
  quotation: 'quotations',
  receivable: 'accounts_receivable',
  opportunity: 'crm_opportunities',
} as const satisfies Partial<Record<WorkflowChatGuard, keyof StorePrismaService>>;

type RecordGuard = keyof typeof RECORD_TABLE;

interface RecordDelegate {
  findFirst(args: {
    where: { id: number; store_id: number; customer_id: number };
    select: { id: true };
  }): Promise<{ id: number } | null>;
}

const REFUSED: ChatCallCheck = { ok: false };
const RECORD_ID = /^\d{1,9}$/;
const PHONE = /^\+?\d{8,15}$/;

const isRecordGuard = (guard: WorkflowChatGuard): guard is RecordGuard => guard in RECORD_TABLE;

/** The value as the action handlers read it (an empty one counts as not given). */
const valueOf = (v: unknown): string =>
  typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';

const digitsOf = (phone: string): string => phone.replace(/[\s().+-]/g, '');

/**
 * Whether a tool call of this chat only touches its customer, and the inputs
 * it may run with. `map` already holds the customer the server filled in
 * `scope_input`: it must still be the one linked to the chat. `approved`: a
 * sale asked before the store knew the customer takes the one linked since.
 */
export async function checkChatCall(
  prisma: StorePrismaService,
  chat: { storeId: number; conversationId: number | null },
  cap: WorkflowCapability,
  input: Record<string, unknown>,
  approved = false,
): Promise<ChatCallCheck> {
  if (!cap.ai.enabled || !cap.ai.conversation || !chat.conversationId) return REFUSED;
  const map = { ...input };
  const bound: Array<{ guard: WorkflowChatGuard; value: string }> = [];
  for (const [key, guard] of Object.entries(cap.ai.chat_guards)) {
    if (guard === 'server') delete map[key];
    const value = valueOf(map[key]);
    const personal = isRecordGuard(guard) || guard === 'customer_email' || guard === 'customer_phone';
    if (personal && value !== '') bound.push({ guard, value });
  }
  if (bound.length === 0 && !cap.scope_input) return { ok: true, map };

  const conversation = (await prisma.crm_conversations.findFirst({
    where: { id: chat.conversationId, store_id: chat.storeId },
    select: { customer_id: true, contact_address: true, customer: { select: { email: true, document_number: true } } },
  })) as {
    customer_id: number | null;
    contact_address: string | null;
    customer: { email: string | null; document_number: string | null } | null;
  } | null;
  if (!conversation?.customer_id) {
    // QUI-1547: an order of somebody the store does not know yet touches no
    // customer at all: it carries the name and phone they gave.
    const anonymous =
      !!conversation &&
      cap.scope_optional &&
      bound.length === 0 &&
      (!cap.scope_input || valueOf(map[cap.scope_input]) === '');
    return anonymous ? { ok: true, map } : REFUSED;
  }
  const customerId = conversation.customer_id;
  // «Consumidor final» is shared by the sales of many people: nobody's own data.
  const document = (conversation.customer?.document_number ?? '').replace(/\D/g, '');
  if (document === DIAN_FINAL_CONSUMER_DOCUMENT_NUMBER) return REFUSED;
  if (approved && cap.scope_input && cap.scope_optional && valueOf(map[cap.scope_input]) === '') {
    map[cap.scope_input] = customerId;
  }
  if (cap.scope_input && valueOf(map[cap.scope_input]) !== String(customerId)) return REFUSED;

  for (const { guard, value } of bound) {
    if (isRecordGuard(guard)) {
      if (!RECORD_ID.test(value)) return REFUSED;
      const table = prisma[RECORD_TABLE[guard]] as unknown as RecordDelegate;
      const own = await table.findFirst({
        where: { id: Number(value), store_id: chat.storeId, customer_id: customerId },
        select: { id: true },
      });
      if (!own) return REFUSED;
    } else if (guard === 'customer_email') {
      const email = conversation.customer?.email?.trim().toLowerCase();
      if (!email || value.toLowerCase() !== email) return REFUSED;
    } else {
      // The number this chat is with: the one of the profile can be edited from the chat.
      const phone = conversation.contact_address ?? '';
      if (!PHONE.test(phone) || digitsOf(value) !== digitsOf(phone)) return REFUSED;
    }
  }
  return { ok: true, map };
}

/** Whether a failure of this action could tell the chat who already exists. */
export function hidesFailureInChat(cap: WorkflowCapability): boolean {
  return Object.values(cap.ai.chat_guards).includes('new_value');
}
