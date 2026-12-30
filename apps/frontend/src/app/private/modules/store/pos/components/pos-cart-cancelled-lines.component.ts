import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import { CancelledCartLine } from '../models/cart.model';

/**
 * QUI-1501 — productos cancelados de la orden abierta en la caja. Solo
 * informa: no suman al total ni se pueden editar desde aquí.
 */
@Component({
  selector: 'app-pos-cart-cancelled-lines',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, CurrencyPipe],
  template: `
    @if (lines()?.length) {
      <details class="group mt-3 rounded-xl border border-border bg-surface text-xs">
        <summary
          class="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-text-secondary"
        >
          <span class="font-medium">Cancelados ({{ lines()!.length }}) · no se cobran</span>
          <app-icon
            name="chevron-down"
            [size]="14"
            class="shrink-0 transition-transform group-open:rotate-180"
          ></app-icon>
        </summary>
        <ul class="space-y-2 border-t border-border px-3 py-2">
          @for (line of lines(); track line.id) {
            <li class="flex items-start justify-between gap-2 text-text-secondary">
              <div class="min-w-0">
                <p class="break-words line-through">{{ line.quantity }} × {{ line.name }}</p>
                @if (line.reason) {
                  <p class="break-words text-[11px]">Motivo: {{ line.reason }}</p>
                }
              </div>
              <span class="shrink-0 line-through tabular-nums">{{ line.total | currency }}</span>
            </li>
          }
        </ul>
      </details>
    }
  `,
})
export class PosCartCancelledLinesComponent {
  readonly lines = input<readonly CancelledCartLine[] | undefined>();
}
