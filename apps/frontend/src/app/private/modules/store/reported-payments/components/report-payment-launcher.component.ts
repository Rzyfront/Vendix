import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import type { OrderReportedPayments } from '../reported-payments.model';
import { ReportedPaymentsService } from '../reported-payments.service';
import { ReportPaymentModalComponent } from './report-payment-modal.component';

/**
 * QUI-1519 — botón «Avisar pago» de una orden o de la cuenta de una mesa. Solo
 * aparece con el ajuste encendido y para los roles que eligió la tienda; quién
 * puede avisar lo decide el servidor.
 */
@Component({
  selector: 'app-report-payment-launcher',
  standalone: true,
  imports: [ButtonComponent, CurrencyPipe, IconComponent, ReportPaymentModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block', '[class.hidden]': '!visible()' },
  template: `
    @if (view(); as account) {
      @if (visible()) {
        <app-button variant="outline" size="md" [fullWidth]="true" (clicked)="open.set(true)">
          <app-icon slot="icon" name="bell-ring" [size]="16" />
          @if (reported() > 0) {
            Pago avisado · {{ reported() | currency }}
          } @else {
            Avisar pago
          }
        </app-button>
        @if (reported() > 0) {
          <p class="mt-1 text-center text-xs text-text-secondary" role="status">
            {{ account.available > 0 ? 'Caja lo registra. Aún falta avisar una parte.' : 'Caja lo registra.' }}
          </p>
        }
        @if (rejected()) {
          <p class="mt-1 text-center text-xs font-medium text-warning" role="status" data-testid="launcher-rejected">
            Un pago avisado no llegó al banco. Envía otro comprobante o corrígelo.
          </p>
        }
        <app-report-payment-modal [(open)]="open" [view]="account" (changed)="onChanged($event)" (stale)="load(orderId())" />
      }
    }
  `,
})
export class ReportPaymentLauncherComponent {
  readonly orderId = input.required<number | null>();
  /** Cambia cuando cambia la cuenta o sus pagos: se vuelve a consultar. */
  readonly refreshKey = input<unknown>(null);
  readonly changed = output<void>();

  private readonly api = inject(ReportedPaymentsService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  private readonly enabled = computed(() => this.settings.settings()?.reported_payments?.enabled === true);
  protected readonly view = signal<OrderReportedPayments | null>(null);
  protected readonly open = signal(false);
  protected readonly visible = computed(() => this.enabled() && this.view()?.can_report === true);
  protected readonly reported = computed(() =>
    (this.view()?.reports ?? []).reduce((sum, report) => sum + (report.rejected ? 0 : report.amount), 0),
  );
  protected readonly rejected = computed(() => (this.view()?.reports ?? []).some((report) => report.rejected));
  /** Solo vale la última consulta. */
  private request = 0;

  constructor() {
    effect(() => {
      const orderId = this.orderId();
      this.refreshKey();
      if (!this.enabled()) return;
      untracked(() => this.load(orderId));
    });
  }

  protected load(orderId: number | null): void {
    const request = ++this.request;
    if (!orderId) {
      this.view.set(null);
      return;
    }
    if (this.view()?.order_id !== orderId) this.view.set(null);
    this.api
      .forOrder(orderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (view) => {
          if (request === this.request) this.view.set(view);
        },
        // Sin respuesta no se ofrece avisar; el cobro normal sigue igual.
        error: () => {
          if (request === this.request && !this.open()) this.view.set(null);
        },
      });
  }

  protected onChanged(view: OrderReportedPayments): void {
    this.request++;
    this.view.set(view);
    this.changed.emit();
  }
}
