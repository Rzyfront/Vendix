import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { EmailService } from '../../../../email/email.service';
import { ScheduledOrderReminderEvent } from '../jobs/scheduled-order-reminders.job';
import { CustomerFlowSenderService } from '../../template-flows/customer-flow-sender.service';

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Recordatorio al cliente por email (v1; WhatsApp queda para después). */
@Injectable()
export class ScheduledOrderReminderEmailListener {
  private readonly logger = new Logger(ScheduledOrderReminderEmailListener.name);

  constructor(
    private readonly email: EmailService,
    private readonly customerFlows: CustomerFlowSenderService,
  ) {}

  @OnEvent('scheduled_order.reminder', { async: true })
  async handle(event: ScheduledOrderReminderEvent) {
    if (event.channel !== 'customer' || !event.customer_email) return;
    // QUI-1196: flow gate, then the store template (QUI-1131) or the fixed email.
    const outcome = await this.customerFlows.send({
      storeId: event.store_id,
      flow_key: 'customer_scheduled_order_reminder',
      recipient: { email: event.customer_email, name: event.customer_name },
      context: { order_id: event.order_id },
    });
    if (outcome && !outcome.send_default_email) return;
    const store = escapeHtml(event.store_name || 'la tienda');
    const action = event.fulfillment_type === 'delivery' ? 'la entrega de tu pedido' : 'la recogida de tu pedido';
    const when = `${event.local_date}, entre ${event.local_start} y ${event.local_end}`;
    const subject = `Recordatorio: tu pedido ${event.order_number} en ${event.store_name || 'la tienda'}`;
    const greeting = event.customer_name ? `Hola ${escapeHtml(event.customer_name)},` : 'Hola,';
    const html = `<p>${greeting}</p><p>Te recordamos ${action} <strong>${escapeHtml(event.order_number)}</strong> en ${store}: ${escapeHtml(when)}.</p><p>¡Gracias por tu compra!</p>`;
    const text = `${greeting} Te recordamos ${action} ${event.order_number} en ${event.store_name || 'la tienda'}: ${when}.`;
    try {
      await this.email.sendEmail(event.customer_email, subject, html, text, undefined, {
        outbound_log: {
          store_id: event.store_id,
          origin: 'notification',
          origin_key: 'scheduled_order_reminder',
          business_ref: { type: 'order', id: event.order_id },
        },
      });
    } catch (error) {
      this.logger.warn(`No se pudo enviar el recordatorio del pedido ${event.order_number}: ${(error as Error).message}`);
    }
  }
}
