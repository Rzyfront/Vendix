import { ChangeDetectionStrategy, Component, computed, inject, output } from '@angular/core';

import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import { type DinerPendingPayment, TableContextService } from '../../services/table-context.service';

/** QUI-1519 — lo que el comensal ya avisó y caja aún no registra: lo corrige o lo retira. */
@Component({
  selector: 'app-table-payment-notices',
  standalone: true,
  imports: [ButtonComponent, CurrencyPipe, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (notices().length) {
      <ul class="mt-3 space-y-2" aria-label="Pagos que avisaste">
        @for (notice of notices(); track notice.payment_id) {
          <li class="rounded-2xl border border-border p-3" data-testid="diner-notice">
            <div class="flex items-center justify-between gap-2">
              <span class="min-w-0 text-sm font-medium text-text-primary">{{ notice.method_name || 'Pago' }}</span>
              <strong class="shrink-0 text-sm tabular-nums text-text-primary">{{ notice.amount | currency }}</strong>
            </div>
            @if (notice.bank_rejected) {
              <p class="text-xs font-medium text-warning" role="status">No llegó al banco: envía otro comprobante.</p>
            } @else {
              <p class="text-xs text-text-secondary">
                {{ notice.has_receipt ? 'Comprobante enviado' : 'Pasan a cobrarte' }}
              </p>
            }
            <div class="mt-1 flex gap-2">
              <app-button variant="ghost" size="sm" [disabled]="busy()" (clicked)="edit.emit(notice)">
                <app-icon slot="icon" name="pencil" [size]="14" />
                Corregir
              </app-button>
              <app-button variant="ghost" size="sm" [disabled]="busy()" (clicked)="withdraw.emit(notice)">
                <app-icon slot="icon" name="trash-2" [size]="14" />
                Retirar
              </app-button>
            </div>
          </li>
        }
      </ul>
    }
  `,
})
export class TablePaymentNoticesComponent {
  readonly edit = output<DinerPendingPayment>();
  readonly withdraw = output<DinerPendingPayment>();

  private readonly table = inject(TableContextService);
  protected readonly busy = this.table.paying_table;
  protected readonly notices = computed(() =>
    (this.table.bill()?.pending_payments ?? []).filter((payment) => payment.editable),
  );
}
