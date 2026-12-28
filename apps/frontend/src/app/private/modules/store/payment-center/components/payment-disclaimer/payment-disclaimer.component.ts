import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { IconComponent } from '../../../../../../shared/components';
import { PaymentDisclaimerService } from '../../services/payment-disclaimer.service';

/**
 * QUI-1464 · Aviso de responsabilidad del asistente. `full` va en la
 * configuración; `short` es la línea que acompaña al puntaje. Si no se puede
 * leer no muestra nada, y sin él tampoco se puede activar la automática.
 */
@Component({
  selector: 'app-payment-disclaimer',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (disclaimer(); as d) {
      @if (variant() === 'short') {
        <p class="text-xs text-text-secondary">
          {{ d.short }}
          <a [href]="d.terms_path" target="_blank" rel="noopener" class="font-medium text-primary hover:underline">Ver términos</a>
        </p>
      } @else {
        <div class="flex items-start gap-2 rounded-xl border border-border bg-background p-3 text-sm" role="note">
          <app-icon name="info" [size]="16" class="mt-0.5 shrink-0 text-primary" />
          <p class="min-w-0 text-text-secondary">
            <strong class="font-semibold text-text-primary">{{ d.title }}</strong>
            {{ d.body }}
            <a [href]="d.terms_path" target="_blank" rel="noopener" class="font-medium text-primary hover:underline">Ver términos del servicio</a>
          </p>
        </div>
      }
    }
  `,
})
export class PaymentDisclaimerComponent {
  private readonly service = inject(PaymentDisclaimerService);

  readonly variant = input<'full' | 'short'>('full');
  readonly disclaimer = this.service.current;

  constructor() {
    void this.service.ensure();
  }
}
