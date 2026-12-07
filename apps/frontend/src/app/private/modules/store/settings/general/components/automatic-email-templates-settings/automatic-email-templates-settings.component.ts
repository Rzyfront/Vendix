import { ChangeDetectionStrategy, Component } from '@angular/core';
import { TemplateAssignmentComponent } from '../../../../../../../shared/components/template-assignment/template-assignment.component';

/**
 * Correos automáticos al cliente que ya existían antes de QUI-1131
 * (`AUTOMATIC_EMAIL_KEYS` del backend). Cada uno puede enviar una plantilla
 * de la biblioteca con su interruptor; apagado o sin plantilla, el cliente
 * recibe el mismo correo de siempre.
 */
export const AUTOMATIC_EMAILS: ReadonlyArray<{
  key: string;
  label: string;
  description: string;
}> = [
  {
    key: 'customer_updated',
    label: 'Actualizamos tus datos',
    description: 'Al completar datos del cliente desde el punto de venta.',
  },
  {
    key: 'scheduled_order_reminder',
    label: 'Recordatorio de pedido programado',
    description: 'Antes de la entrega o recogida de un pedido por encargo.',
  },
  {
    key: 'credit_installment_reminder',
    label: 'Recordatorio de cuota',
    description: 'Antes del vencimiento de una cuota de una venta a crédito.',
  },
  {
    key: 'service_reminder',
    label: 'Recordatorio de servicio',
    description: 'Cuando toca repetir un servicio (mantenimiento, control, etc.).',
  },
  {
    key: 'lodging_booking_confirmation',
    label: 'Confirmación de reserva (motor de reservas)',
    description: 'Al confirmarse el pago de una reserva del hotel en línea.',
  },
  {
    key: 'lodging_receipt_rejected',
    label: 'Comprobante de pago rechazado',
    description: 'Cuando el hotel rechaza el comprobante de una reserva en espera.',
  },
  {
    key: 'lodging_guest_confirmation',
    label: 'Mensaje al huésped: confirmación',
    description: 'Correo automático al huésped tras confirmar la reserva.',
  },
  {
    key: 'lodging_guest_pre_arrival',
    label: 'Mensaje al huésped: antes de llegar',
    description: 'Antes de la llegada. En tu plantilla, el enlace de check-in en línea es la variable {{stay.precheckin_url}}.',
  },
  {
    key: 'lodging_guest_post_stay',
    label: 'Mensaje al huésped: después de la estadía',
    description: 'Después de la salida. En tu plantilla, el enlace de reseña es la variable {{stay.review_url}}.',
  },
];

@Component({
  selector: 'app-automatic-email-templates-settings',
  standalone: true,
  imports: [TemplateAssignmentComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-4" data-testid="automatic-email-templates">
      @for (row of emails; track row.key) {
        <app-template-assignment
          scope="automatic_email"
          [scopeRef]="row.key"
          [label]="row.label"
          [description]="row.description"
        />
      }
    </div>
  `,
})
export class AutomaticEmailTemplatesSettingsComponent {
  readonly emails = AUTOMATIC_EMAILS;
}
