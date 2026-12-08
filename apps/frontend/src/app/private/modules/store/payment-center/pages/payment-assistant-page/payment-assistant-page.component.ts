import { ChangeDetectionStrategy, Component } from '@angular/core';
import { CardComponent, EmptyStateComponent } from '../../../../../../shared/components';

/**
 * Pestaña «Asistente de validación» (QUI-1197, E8). En esta fase solo explica
 * qué hará; la configuración (correo de avisos, guía y «Probar») llega en F3.
 */
@Component({
  selector: 'app-payment-assistant-page',
  standalone: true,
  imports: [CardComponent, EmptyStateComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="w-full">
      <app-card [responsive]="true">
        <app-empty-state
          icon="sparkles"
          title="Asistente de validación"
          description="Muy pronto podrás reenviar los avisos de transferencias de tu banco a una dirección de Vendix para que cada pago se cruce solo con su aviso, con puntaje y explicación. Mientras tanto, valida las transferencias a mano desde «Por validar»."
          linkLabel="Ir a Por validar"
          [linkRoute]="['/admin/payments/queue']"
          [showActionButton]="false"
        />
      </app-card>
    </div>
  `,
})
export class PaymentAssistantPageComponent {}
