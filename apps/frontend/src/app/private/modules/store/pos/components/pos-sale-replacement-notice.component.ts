import { ChangeDetectionStrategy, Component, inject, output } from '@angular/core';

import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import { PosSaleReplacementService } from '../services/pos-sale-replacement.service';

/** QUI-1341 · Aviso de una línea: qué venta reemplaza esta y cuánto se devuelve. */
@Component({
  selector: 'app-pos-sale-replacement-notice',
  standalone: true,
  imports: [CurrencyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (replacement.active(); as previous) {
      <div
        class="flex items-center justify-between gap-3 px-3 py-1.5 bg-surface border-b border-border text-sm text-text-secondary"
        role="status"
        data-testid="sale-replacement-notice"
      >
        <span>
          Reemplaza la orden <strong class="text-text-primary">{{ previous.order_number }}</strong>
          @if (previous.refund > 0) {
            · se devuelven {{ previous.refund | currency }} al cliente
          }
          @if (previous.customer_credit > 0) {
            · conserva {{ previous.customer_credit | currency }} a favor
          }
        </span>
        <button
          type="button"
          class="shrink-0 font-semibold text-primary hover:underline"
          aria-label="No reemplazar la orden anterior"
          (click)="dismissed.emit()"
        >
          Quitar
        </button>
      </div>
    }
  `,
})
export class PosSaleReplacementNoticeComponent {
  protected readonly replacement = inject(PosSaleReplacementService);
  readonly dismissed = output<void>();
}
