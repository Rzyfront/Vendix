import type { order_state_enum, Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import type { OrderHistoryService } from './order-history.service';

/**
 * QUI-1312 — la orden se creó desde mensajes seleccionados de una conversación.
 * SOLO servidor: lo arma `ChatOrdersService` y viaja sin decoradores en
 * `CreatePosPaymentDto`, así que el ValidationPipe lo rechaza si llega en la
 * petición. Queda en el historial de la orden, en la misma transacción.
 */
export interface ChatOrderOrigin {
  conversation_id: number;
  message_ids: number[];
  client_request_id: string;
  /** La persona ya vio que esos mensajes tienen orden y quiere otra. */
  confirm_duplicate: boolean;
  /** Fecha del primer mensaje: ninguna orden de ellos puede ser anterior. */
  first_message_at: Date;
  /** Cómo dijo el cliente que paga. No es un pago ni marca la orden pagada. */
  agreed_payments: AgreedPayment[];
}

export type AgreedPayment = {
  store_payment_method_id: number;
  label: string;
  /** null = todo el total. */
  amount: number | null;
};

export interface ChatOrderRef {
  order_id: number;
  order_number: string;
  state: order_state_enum;
  message_ids: number[];
  client_request_id: string | null;
}

/** La misma petición ya creó su orden: se devuelve esa, no se crea otra. */
export class ChatOrderAlreadyCreatedError extends Error {
  constructor(readonly order: ChatOrderRef) {
    super(`Chat order request already created order ${order.order_id}`);
  }
}

const DEAD_STATES: order_state_enum[] = ['cancelled', 'refunded'];

/** Órdenes creadas desde esta conversación a partir de `since`. */
export async function findChatOrders(
  db: Pick<Prisma.TransactionClient, 'order_events'>,
  storeId: number,
  conversationId: number,
  since: Date,
): Promise<ChatOrderRef[]> {
  const events = await db.order_events.findMany({
    where: {
      store_id: storeId,
      event_type: 'order_created_from_chat',
      // Acota la lectura al índice (store_id, created_at).
      created_at: { gte: since },
      payload: { path: ['conversation_id'], equals: conversationId },
    },
    orderBy: { id: 'desc' },
    select: {
      order_id: true,
      payload: true,
      orders: { select: { order_number: true, state: true } },
    },
  });
  return events.map((event) => {
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    return {
      order_id: event.order_id,
      order_number: event.orders.order_number,
      state: event.orders.state,
      message_ids: Array.isArray(payload.message_ids)
        ? payload.message_ids.map(Number)
        : [],
      client_request_id:
        typeof payload.client_request_id === 'string' ? payload.client_request_id : null,
    };
  });
}

/** Órdenes vivas que ya usaron alguno de estos mensajes. */
export function overlappingChatOrders(
  orders: readonly ChatOrderRef[],
  messageIds: readonly number[],
): ChatOrderRef[] {
  return orders.filter(
    (order) =>
      !DEAD_STATES.includes(order.state) &&
      order.message_ids.some((id) => messageIds.includes(id)),
  );
}

/**
 * Antes de crear la orden, dentro de su transacción: una conversación a la vez
 * (candado), la misma petición devuelve su orden y los mensajes que ya tienen
 * una piden confirmación.
 */
export async function claimChatOrder(
  tx: Prisma.TransactionClient,
  storeId: number,
  origin: ChatOrderOrigin,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('crm_chat_order'), ${origin.conversation_id}::int)`;
  const orders = await findChatOrders(
    tx,
    storeId,
    origin.conversation_id,
    origin.first_message_at,
  );
  const same = orders.find(
    (order) => order.client_request_id === origin.client_request_id,
  );
  if (same) throw new ChatOrderAlreadyCreatedError(same);
  if (origin.confirm_duplicate) return;
  const used = overlappingChatOrders(orders, origin.message_ids);
  if (used.length) {
    throw new VendixHttpException(ErrorCodes.CRM_CHAT_ORDER_002, undefined, {
      orders: used.map(({ order_id, order_number }) => ({ order_id, order_number })),
    });
  }
}

/** Después de crear la orden, en la misma transacción. */
export async function recordChatOrder(
  history: Pick<OrderHistoryService, 'record'>,
  tx: Prisma.TransactionClient,
  order: { id: number; store_id: number; organization_id: number | null },
  origin: ChatOrderOrigin,
): Promise<void> {
  await history.record(tx, {
    orderId: order.id,
    storeId: order.store_id,
    organizationId: order.organization_id,
    type: 'order_created_from_chat',
    payload: {
      channel: 'whatsapp',
      conversation_id: origin.conversation_id,
      message_ids: origin.message_ids,
      client_request_id: origin.client_request_id,
      agreed_payments: origin.agreed_payments,
    },
  });
}
