import { isStaffBellEvent } from '../../notifications/notification-bell-stream.filter';
import type { PaymentConfirmedEvent } from '../contracts/payment-events.contract';
import { AutoValidatedTicketListener } from './auto-validated-ticket.listener';

describe('AutoValidatedTicketListener — ticket de la transferencia que validó el asistente', () => {
  const event = (over: Partial<PaymentConfirmedEvent> = {}): PaymentConfirmedEvent => ({
    event_id: 'confirmed:order_payment:10:1', store_id: 7, payment_ref: 'order_payment:10', amount: 1000,
    currency: 'COP', source: 'assistant', notice_id: 1, occurred_at: '2027-06-01T11:00:00Z',
    ticket: { order_id: 910, payment_id: 10 },
    ...over,
  });

  it('avisa a la tienda qué orden quedó pagada, sin valores, por el canal del personal', () => {
    const push = jest.fn();
    new AutoValidatedTicketListener({ push } as any).onConfirmed(event());
    const signal = { type: 'payment.auto_validated', ticket: { order_id: 910, payment_id: 10 } };
    expect(push).toHaveBeenCalledWith(7, signal);
    expect(isStaffBellEvent(signal)).toBe(true);
  });

  it('lo que una persona aplicó por WhatsApp también avisa: allí no hay pantalla que imprima', () => {
    const push = jest.fn();
    new AutoValidatedTicketListener({ push } as any).onConfirmed(event({ source: 'manual' }));
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('lo que se verifica en pantalla, o lo que ya estaba cobrado, llega sin orden y no avisa', () => {
    const push = jest.fn();
    const listener = new AutoValidatedTicketListener({ push } as any);
    listener.onConfirmed(event({ source: 'manual', ticket: undefined }));
    listener.onConfirmed(event({ ticket: undefined }));
    expect(push).not.toHaveBeenCalled();
  });

  it('si falla el canal, el pago sigue validado', () => {
    const push = jest.fn(() => { throw new Error('bus'); });
    expect(() => new AutoValidatedTicketListener({ push } as any).onConfirmed(event())).not.toThrow();
  });
});
