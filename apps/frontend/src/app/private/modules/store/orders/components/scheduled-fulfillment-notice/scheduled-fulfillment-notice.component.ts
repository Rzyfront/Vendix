import { Component, computed, input } from '@angular/core';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { BadgeComponent } from '../../../../../../shared/components/badge/badge.component';
import {
  buildScheduledFulfillmentNotice,
  type OrderScheduledFulfillment,
} from './scheduled-fulfillment-notice.util';

/**
 * Aviso «Programado para …» arriba de los artículos del detalle de orden.
 * La programación es 1:1 por orden (no por línea), así que el aviso cubre
 * todas las líneas. No pinta nada si la orden no está programada.
 */
@Component({
  selector: 'app-scheduled-fulfillment-notice',
  standalone: true,
  imports: [IconComponent, BadgeComponent],
  // Contraste AA en claro y oscuro: cerrado usa `bg-surface-secondary` (no
  // `bg-muted`, que es el mismo RGB que el texto secundario) y el detalle va
  // en `text-text-primary/80` (`text-text-secondary` no llega a 4.5:1).
  template: `
    @if (notice(); as n) {
      <div
        class="mb-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-sm"
        [class]="n.closed ? 'border-border bg-surface-secondary' : 'border-primary bg-primary/5'"
        role="status"
        data-testid="scheduled-fulfillment-notice"
      >
        <app-icon name="calendar-clock" [size]="16" class="mt-0.5 shrink-0 text-primary" />
        <div class="min-w-0 flex-1">
          <p class="font-semibold text-text-primary" data-testid="scheduled-fulfillment-title">
            {{ n.title }}
          </p>
          <p class="text-xs text-text-primary/80" data-testid="scheduled-fulfillment-detail">
            {{ n.fulfillment_label }}
            @if (n.window) {
              · {{ n.window }}
            }
            · Aplica a todos los artículos del pedido
          </p>
        </div>
        @if (n.status_label) {
          <app-badge
            class="shrink-0"
            size="sm"
            [variant]="n.closed ? 'neutral' : 'primary'"
            data-testid="scheduled-fulfillment-status"
          >
            {{ n.status_label }}
          </app-badge>
        }
      </div>
    }
  `,
})
export class ScheduledFulfillmentNoticeComponent {
  readonly schedule = input<OrderScheduledFulfillment | null | undefined>(null);
  /** Zona horaria IANA de la tienda (`StoreSettingsFacade.timezone()`). */
  readonly timezone = input.required<string>();

  readonly notice = computed(() =>
    buildScheduledFulfillmentNotice(this.schedule(), this.timezone()),
  );
}
