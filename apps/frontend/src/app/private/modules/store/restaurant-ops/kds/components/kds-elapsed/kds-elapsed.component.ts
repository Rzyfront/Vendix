import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import type { KitchenTicket } from '../../interfaces';
import { KdsClockService } from '../../services/kds-clock.service';
import {
  closedTimes,
  formatDuration,
  isCounting,
  secondsBetween,
} from '../../utils/kds-ticket-times.util';

/**
 * Tiempo de un ticket (QUI-1329): cuenta mientras se cocina y se detiene en
 * Listo, Entregado o Cancelado, donde muestra los tiempos guardados.
 *
 * Es un componente aparte para que el segundero repinte solo este número y no
 * la tarjeta. Un ticket detenido ni siquiera lee el reloj.
 */
@Component({
  selector: 'app-kds-elapsed',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (counting()) {
      <span class="kds-elapsed" [attr.data-tier]="tier()" data-testid="kds-elapsed-live">
        <app-icon name="clock" [size]="12" /> {{ liveLabel() }}
      </span>
    } @else {
      @for (time of times(); track time.key) {
        <span
          class="kds-elapsed"
          [attr.title]="time.seconds == null ? time.title + ': sin dato' : time.title"
          [attr.data-testid]="'kds-time-' + time.key"
        >
          {{ time.label }} {{ time.value }}
        </span>
      }
    }
  `,
  styles: `
    :host {
      display: block;
      margin-left: auto;
      text-align: right;
    }
    /* En línea a propósito: así no hereda el tachado de un ticket cancelado. */
    .kds-elapsed {
      display: inline-flex;
      margin-left: 0.5rem;
      align-items: center;
      gap: 0.25rem;
      font-variant-numeric: tabular-nums;
      font-size: 0.75rem;
      font-weight: 600;
      white-space: nowrap;
      color: var(--color-text-secondary, #4b5563);
    }
    .kds-elapsed[data-tier='warning'] {
      color: var(--color-warning, #ea580c);
    }
    .kds-elapsed[data-tier='danger'] {
      color: var(--color-error, #dc2626);
    }
  `,
})
export class KdsElapsedComponent {
  private readonly clock = inject(KdsClockService);

  readonly ticket = input.required<KitchenTicket>();
  readonly tier = input<'none' | 'warning' | 'danger'>('none');

  readonly counting = computed(() => isCounting(this.ticket().status));
  readonly liveLabel = computed(() =>
    formatDuration(secondsBetween(this.ticket().fired_at, this.clock.now()) ?? 0),
  );
  readonly times = computed(() =>
    closedTimes(this.ticket()).map((time) => ({ ...time, value: formatDuration(time.seconds) })),
  );
}
