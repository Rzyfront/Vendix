// QUI-1131 · Existing automatic customer emails can send a store template
// with its «Enviar este correo» switch; without it, the usual fixed email.
// QUI-1196 · They ask the customer flow sender, which also applies the flow
// switch of the store: a flow switched off sends nothing.
jest.mock('../../../email/email.service', () => ({ EmailService: class {} }));
jest.mock('./customer-flow-sender.service', () => ({ CustomerFlowSenderService: class {} }));

import { ScheduledOrderReminderEmailListener } from '../scheduled-orders/listeners/reminder-email.listener';
import { CreditInstallmentReminderEmailListener } from '../accounts-receivable/listeners/credit-installment-reminder-email.listener';
import { CustomerEmailListener } from '../customers/customer-email.listener';

/** `template`: the store template went out; `default`: send the fixed email; `off`: flow off. */
function doubles(outcome: 'template' | 'default' | 'off') {
  const email = { sendEmail: jest.fn().mockResolvedValue({ success: true }) };
  const templates = {
    send: jest.fn().mockResolvedValue({
      send_default_email: outcome === 'default',
      email: outcome === 'template' ? { sent: true, channel: 'email' } : null,
      whatsapp: null,
    }),
  };
  return { email, templates };
}

const scheduledEvent = {
  store_id: 3,
  store_name: 'Tienda Sol',
  schedule_id: 1,
  order_id: 40,
  order_number: 'ORD-40',
  channel: 'customer' as const,
  minutes_before: 60,
  customer_name: 'Ana',
  customer_email: 'ana@shop.co',
  fulfillment_type: 'pickup',
  local_date: '2026-12-08',
  local_start: '10:00',
  local_end: '11:00',
};

const creditEvent = {
  store_id: 3,
  store_name: 'Tienda Sol',
  installment_id: 5,
  installment_number: 2,
  installments_total: 3,
  order_id: 41,
  order_number: 'ORD-41',
  channel: 'customer' as const,
  days_before: 3,
  due_date: '2026-12-10',
  amount: 100000,
  installment_balance: 100000,
  credit_balance: 200000,
  customer_name: 'Luis',
  customer_email: 'luis@shop.co',
};

describe('Existing automatic emails with a store template (QUI-1131)', () => {
  describe('scheduled order reminder', () => {
    it('switch on: sends the template with the order data and skips the fixed email', async () => {
      const { email, templates } = doubles('template');
      const listener = new ScheduledOrderReminderEmailListener(email as never, templates as never);
      await listener.handle(scheduledEvent as never);
      expect(templates.send).toHaveBeenCalledWith({
        storeId: 3,
        flow_key: 'customer_scheduled_order_reminder',
        recipient: { email: 'ana@shop.co', name: 'Ana' },
        context: { order_id: 40 },
      });
      expect(email.sendEmail).not.toHaveBeenCalled();
    });

    it('no template or switch off: the same fixed email as always', async () => {
      const { email, templates } = doubles('default');
      const listener = new ScheduledOrderReminderEmailListener(email as never, templates as never);
      await listener.handle(scheduledEvent as never);
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      expect(email.sendEmail.mock.calls[0][1]).toBe('Recordatorio: tu pedido ORD-40 en Tienda Sol');
      // QUI-1198: the fixed email lands in the store inbox as a notification of the order.
      expect(email.sendEmail.mock.calls[0][5]).toEqual({
        outbound_log: {
          store_id: 3,
          origin: 'notification',
          origin_key: 'scheduled_order_reminder',
          business_ref: { type: 'order', id: 40 },
        },
      });
    });

    it('flow switched off by the store: neither template nor fixed email', async () => {
      const { email, templates } = doubles('off');
      const listener = new ScheduledOrderReminderEmailListener(email as never, templates as never);
      await listener.handle(scheduledEvent as never);
      expect(templates.send).toHaveBeenCalledTimes(1);
      expect(email.sendEmail).not.toHaveBeenCalled();
    });
  });

  describe('credit installment reminder', () => {
    it('switch on: template instead of the fixed email', async () => {
      const { email, templates } = doubles('template');
      const listener = new CreditInstallmentReminderEmailListener(email as never, templates as never);
      await listener.handle(creditEvent as never);
      expect(templates.send).toHaveBeenCalledWith(
        expect.objectContaining({ flow_key: 'customer_credit_installment_reminder', context: { order_id: 41 } }),
      );
      expect(email.sendEmail).not.toHaveBeenCalled();
    });

    it('switch off: fixed email', async () => {
      const { email, templates } = doubles('default');
      const listener = new CreditInstallmentReminderEmailListener(email as never, templates as never);
      await listener.handle(creditEvent as never);
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      expect(email.sendEmail.mock.calls[0][5]).toEqual({
        outbound_log: {
          store_id: 3,
          origin: 'notification',
          origin_key: 'credit_installment_reminder',
          business_ref: { type: 'order', id: 41 },
        },
      });
    });

    it('flow switched off by the store: no email', async () => {
      const { email, templates } = doubles('off');
      const listener = new CreditInstallmentReminderEmailListener(email as never, templates as never);
      await listener.handle(creditEvent as never);
      expect(email.sendEmail).not.toHaveBeenCalled();
    });
  });

  describe('customer data updated', () => {
    const payload = {
      store_id: 3,
      customer_id: 9,
      email: 'ana@shop.co',
      first_name: 'Ana',
      updated_fields: ['phone'],
    };
    const prisma = { stores: { findUnique: jest.fn().mockResolvedValue({ name: 'Tienda Sol' }) } };

    it('switch on: template with the customer data, no fixed email', async () => {
      const { email, templates } = doubles('template');
      const listener = new CustomerEmailListener(email as never, prisma as never, templates as never);
      await listener.handleCustomerUpdated(payload);
      expect(templates.send).toHaveBeenCalledWith({
        storeId: 3,
        flow_key: 'customer_updated',
        recipient: { customer_id: 9, email: 'ana@shop.co' },
        context: { customer_id: 9 },
      });
      expect(email.sendEmail).not.toHaveBeenCalled();
    });

    it('switch off: the usual «Actualizamos tus datos» email', async () => {
      const { email, templates } = doubles('default');
      const listener = new CustomerEmailListener(email as never, prisma as never, templates as never);
      await listener.handleCustomerUpdated(payload);
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      expect(email.sendEmail.mock.calls[0][1]).toBe('Actualizamos tus datos en Tienda Sol');
      expect(email.sendEmail.mock.calls[0][5]).toEqual({
        outbound_log: {
          store_id: 3,
          origin: 'notification',
          origin_key: 'customer_updated',
          customer_id: 9,
        },
      });
    });

    it('flow switched off by the store: no email', async () => {
      const { email, templates } = doubles('off');
      const listener = new CustomerEmailListener(email as never, prisma as never, templates as never);
      await listener.handleCustomerUpdated(payload);
      expect(email.sendEmail).not.toHaveBeenCalled();
    });
  });
});
