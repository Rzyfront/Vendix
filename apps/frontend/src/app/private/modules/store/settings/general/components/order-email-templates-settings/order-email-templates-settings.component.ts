import { ChangeDetectionStrategy, Component } from '@angular/core';
import { TemplateAssignmentComponent } from '../../../../../../../shared/components/template-assignment/template-assignment.component';
import type { TemplateChannel } from '../../../../../../../shared/components/template-assignment/template-assignment.service';

/** Momentos de la orden que pueden enviar una plantilla (`ORDER_TEMPLATE_EVENTS` del backend). */
export const ORDER_EMAIL_EVENTS: ReadonlyArray<{
  event: string;
  label: string;
  description: string;
}> = [
  { event: 'created', label: 'Orden creada', description: 'Se envía cuando se registra la orden.' },
  { event: 'paid', label: 'Pago recibido', description: 'Se envía cuando la orden queda pagada por completo.' },
  { event: 'shipped', label: 'Orden enviada', description: 'Se envía cuando la orden sale hacia el cliente.' },
  { event: 'delivered', label: 'Orden entregada', description: 'Se envía cuando el cliente recibe la orden.' },
  { event: 'cancelled', label: 'Orden cancelada', description: 'Se envía cuando se cancela la orden.' },
  { event: 'refunded', label: 'Orden reembolsada', description: 'Se envía cuando se reembolsa la orden.' },
];

/**
 * QUI-1131: plantilla de correo por momento de la orden; QUI-1132 suma la de
 * WhatsApp en la misma fila. Se guarda al instante por la API de asignaciones
 * (no forma parte de `store_settings`). Sin plantilla asignada y encendida, el
 * cliente no recibe ese mensaje (como hoy).
 */
@Component({
  selector: 'app-order-email-templates-settings',
  standalone: true,
  imports: [TemplateAssignmentComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-4" data-testid="order-email-templates">
      @for (row of events; track row.event) {
        <app-template-assignment
          scope="order_event"
          [scopeRef]="row.event"
          [channels]="channels"
          [label]="row.label"
          [description]="row.description"
        />
      }
    </div>
  `,
})
export class OrderEmailTemplatesSettingsComponent {
  readonly events = ORDER_EMAIL_EVENTS;
  readonly channels: TemplateChannel[] = ['email', 'whatsapp'];
}
