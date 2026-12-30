import { ChangeDetectionStrategy, Component, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { canConfirmTablePayments } from '../../../../../core/utils/payment-confirm-permission.util';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { CardComponent } from '../../../../../shared/components/card/card.component';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import { formatPanelDateTime } from '../../../../../shared/utils/date.util';
import { type OpenReportedPayment, reportedByLabel, tableLabel } from '../reported-payments.model';
import { ReportedPaymentsService } from '../reported-payments.service';

/**
 * QUI-1519 — en Pagos por verificar: los avisos de meseros y clientes que caja
 * aún no registra. Funciona igual con el asistente apagado. Sin avisos no se ve.
 */
@Component({
  selector: 'app-reported-payments-queue',
  standalone: true,
  imports: [ButtonComponent, CardComponent, CurrencyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (rows().length) {
      <app-card class="mb-3 block" [responsive]="true">
        <h3 class="text-sm font-semibold text-text-primary">Avisos de pago por registrar</h3>
        <p class="mt-1 text-xs text-text-secondary">
          Los avisó un mesero o el cliente. El cobro abre con todo puesto: confírmalo o cámbialo.
        </p>
        <ul class="mt-3 divide-y divide-border">
          @for (row of rows(); track row.payment_id) {
            <li class="flex flex-wrap items-center justify-between gap-2 py-3" data-testid="reported-queue-row">
              <div class="min-w-0">
                <p class="text-sm font-semibold text-text-primary">
                  {{ row.table_name ? placeOf(row.table_name) : 'Orden ' + row.order_number }} ·
                  {{ row.method_name }} · {{ row.amount | currency }}
                </p>
                <p class="text-xs text-text-secondary">
                  Avisó {{ byLabel(row) }} · {{ date(row.reported_at) }} ·
                  {{ row.has_receipt ? 'Con comprobante' : 'Sin comprobante' }}
                </p>
                @if (row.rejected) {
                  <p class="text-xs font-medium text-warning" data-testid="queue-rejected">
                    No llegó al banco: pide otro comprobante o cobra de nuevo.
                  </p>
                }
              </div>
              @if (canRegister) {
                <app-button variant="outline" size="sm" (clicked)="register(row)">
                  {{ row.rejected ? 'Cobrar de nuevo' : 'Registrar pago' }}
                </app-button>
              }
            </li>
          }
        </ul>
      </app-card>
    }
  `,
})
export class ReportedPaymentsQueueComponent {
  private readonly api = inject(ReportedPaymentsService);
  private readonly auth = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly byLabel = reportedByLabel;
  protected readonly placeOf = tableLabel;
  protected readonly canRegister = canConfirmTablePayments(this.auth);
  readonly rows = signal<OpenReportedPayment[]>([]);

  constructor() {
    this.load();
  }

  load(): void {
    this.api
      .listOpen()
      .pipe(takeUntilDestroyed(this.destroyRef))
      // La bandeja de abajo funciona sin esta lista.
      .subscribe({ next: (rows) => this.rows.set(rows), error: () => undefined });
  }

  protected date(value: string): string {
    return formatPanelDateTime(value, this.settings.timezone());
  }

  /** La mesa cobra su cuenta; lo demás, desde el detalle de la orden. */
  register(row: OpenReportedPayment): void {
    const atTable =
      row.table_session_id != null &&
      (this.auth.isOwner() || this.auth.hasPermission('store:table_sessions:read')) &&
      this.settings.settings()?.restaurant?.enable_table_checkout === true;
    void this.router.navigate(
      atTable ? ['/admin/restaurant-ops/tables/session', row.table_session_id] : ['/admin/orders', row.order_id],
      { queryParams: atTable ? { cobrar: 1 } : { pagar: 1 } },
    );
  }
}
