import type { OrderEvent } from '../../interfaces/order.interface';

/** QUI-1312 · Order created from a WhatsApp chat (`order_created_from_chat`). */
export interface OrderChatOrigin {
  conversationId: number | null;
  /** What the customer said they would pay with. It is not a payment. */
  agreed: Array<{ methodId: number | null; label: string; amount: number | null }>;
}

export function orderChatOrigin(
  events: ReadonlyArray<Pick<OrderEvent, 'event_type' | 'payload'>>,
): OrderChatOrigin | null {
  const event = events.find((item) => item.event_type === 'order_created_from_chat');
  if (!event) return null;
  const payload = event.payload ?? {};
  const conversationId = Number(payload['conversation_id']);
  const agreed = Array.isArray(payload['agreed_payments']) ? payload['agreed_payments'] : [];
  return {
    conversationId: conversationId > 0 ? conversationId : null,
    agreed: agreed
      .map((row: Record<string, unknown> | null) => ({
        methodId: Number(row?.['store_payment_method_id']) || null,
        label: typeof row?.['label'] === 'string' ? row['label'] : '',
        amount: row?.['amount'] == null ? null : Number(row['amount']),
      }))
      .filter((row) => row.label !== ''),
  };
}

export function agreedPaymentLabel(
  origin: OrderChatOrigin,
  formatAmount: (amount: number) => string,
): string {
  return origin.agreed
    .map(({ label, amount }) => (amount === null ? label : `${label} ${formatAmount(amount)}`))
    .join(' + ');
}
