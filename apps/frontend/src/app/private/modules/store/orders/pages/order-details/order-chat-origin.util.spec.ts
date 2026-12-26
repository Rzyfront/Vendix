import { agreedPaymentLabel, orderChatOrigin } from './order-chat-origin.util';

const event = (payload: Record<string, unknown> | null) =>
  ({ event_type: 'order_created_from_chat', payload }) as never;

describe('orderChatOrigin (QUI-1312)', () => {
  it('reads the chat and the payment the customer agreed', () => {
    const origin = orderChatOrigin([
      event({
        conversation_id: 3,
        agreed_payments: [
          { store_payment_method_id: 7, label: 'Nequi', amount: 20000 },
          { store_payment_method_id: 1, label: 'Efectivo' },
        ],
      }),
    ]);
    expect(origin?.conversationId).toBe(3);
    expect(origin?.agreed[0].methodId).toBe(7);
    expect(agreedPaymentLabel(origin!, (v) => `$${v}`)).toBe('Nequi $20000 + Efectivo');
  });

  it('any other order has no chat origin; an incomplete event does not break', () => {
    expect(orderChatOrigin([])).toBeNull();
    expect(orderChatOrigin([event(null)])).toEqual({ conversationId: null, agreed: [] });
  });
});
