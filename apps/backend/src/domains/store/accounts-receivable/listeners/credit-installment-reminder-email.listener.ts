import { Injectable, Logger, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { EmailService } from '../../../../email/email.service';
import { CreditInstallmentReminderEvent } from '../jobs/credit-installment-reminders.job';
import { buildCreditReminderEmail } from './credit-reminder-email.util';
import { TemplateDispatchService } from '../../template-flows/template-dispatch.service';

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Recordatorio de cuota al cliente por correo (v1; WhatsApp queda para después). */
@Injectable()
export class CreditInstallmentReminderEmailListener {
  private readonly logger = new Logger(CreditInstallmentReminderEmailListener.name);

  constructor(
    private readonly email: EmailService,
    @Optional() private readonly templates?: TemplateDispatchService,
  ) {}

  @OnEvent('credit_installment.reminder', { async: true })
  async handle(event: CreditInstallmentReminderEvent) {
    if (event.channel !== 'customer' || !event.customer_email) return;
    // QUI-1131: template assigned and switched on → it replaces the fixed email.
    const templated = await this.templates?.dispatchAutomaticEmail({
      storeId: event.store_id,
      key: 'credit_installment_reminder',
      recipient: { email: event.customer_email, name: event.customer_name },
      context: { order_id: event.order_id },
    });
    if (templated) return;
    const { subject, lines } = buildCreditReminderEmail(event);
    const html = lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('');
    const text = lines.join('\n');
    const label = `la cuota ${event.installment_number} de ${event.order_number}`;
    try {
      // `sendEmail` atrapa sus propios errores y devuelve `{ success }`: sin
      // leerlo, un correo fallido no dejaba rastro (el registro de dedupe ya
      // está escrito y no se reintenta, así que el log es la única huella).
      const result = await this.email.sendEmail(
        event.customer_email,
        subject,
        html,
        text,
        undefined,
        {
          outbound_log: {
            store_id: event.store_id,
            origin: 'notification',
            origin_key: 'credit_installment_reminder',
            business_ref: { type: 'order', id: event.order_id },
          },
        },
      );
      if (!result?.success) {
        this.logger.warn(
          `No se pudo enviar el recordatorio de ${label}: ${result?.error ?? 'sin detalle del proveedor'}`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `No se pudo enviar el recordatorio de ${label}: ${(error as Error).message}`,
      );
    }
  }
}
