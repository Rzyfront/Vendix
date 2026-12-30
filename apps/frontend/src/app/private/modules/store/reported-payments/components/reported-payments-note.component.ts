import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import { ReceiptViewerComponent } from '../../payment-center/components/receipt-viewer/receipt-viewer.component';
import { type PaymentReceiptLink, PaymentReceiptService } from '../../payment-center/services/payment-receipt.service';
import { type ReportedPayment, reportedByLabel } from '../reported-payments.model';

/**
 * QUI-1519 — en el cobro de caja: qué pagos avisaron, quién y su comprobante.
 * El cobro ya viene con ellos puestos; vale lo que caja confirme.
 */
@Component({
  selector: 'app-reported-payments-note',
  standalone: true,
  imports: [ButtonComponent, CurrencyPipe, IconComponent, ReceiptViewerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (reports().length) {
      <section
        class="rounded-2xl border border-primary/25 bg-primary/10 p-3"
        aria-label="Pagos avisados"
        data-testid="reported-payments-note"
      >
        <p class="flex items-center gap-1.5 text-sm font-semibold text-primary-on-tint">
          <app-icon name="bell-ring" [size]="14" class="shrink-0" />
          {{ reports().length === 1 ? 'Pago avisado' : reports().length + ' pagos avisados' }}
        </p>
        @if (hasValid()) {
          <p class="mt-0.5 text-xs text-text-secondary">El cobro abre con esto puesto. Si recibiste otra cosa, cámbialo.</p>
        }
        <ul class="mt-2 space-y-2">
          @for (report of reports(); track report.payment_id) {
            <li>
              <div class="flex items-center justify-between gap-2">
                <div class="min-w-0">
                  <p class="text-sm font-semibold text-text-primary">
                    {{ report.method_name }} · {{ report.amount | currency }}
                  </p>
                  <p class="break-words text-xs text-text-secondary">
                    Avisó {{ byLabel(report) }}@if (report.reference) { · Ref. {{ report.reference }} }
                  </p>
                  @if (report.rejected) {
                    <p class="text-xs font-medium text-warning" data-testid="report-rejected">
                      No llegó al banco, por eso no está en el cobro. Pide otro comprobante o cobra de nuevo.
                    </p>
                  }
                </div>
                @if (report.has_receipt) {
                  <app-button
                    variant="ghost"
                    size="sm"
                    [loading]="opening() === report.payment_id"
                    [disabled]="opening() !== null"
                    (clicked)="toggle(report)"
                  >
                    {{ opened()?.paymentId === report.payment_id ? 'Ocultar' : 'Ver comprobante' }}
                  </app-button>
                } @else {
                  <span class="shrink-0 text-xs text-text-secondary">Sin comprobante</span>
                }
              </div>
              @if (opened(); as receipt) {
                @if (receipt.paymentId === report.payment_id) {
                  <app-receipt-viewer
                    class="mt-2 block"
                    [url]="receipt.link.url"
                    [downloadUrl]="receipt.link.download_url ?? null"
                    [contentType]="receipt.link.content_type ?? null"
                  />
                }
              }
            </li>
          }
        </ul>
      </section>
    }
  `,
})
export class ReportedPaymentsNoteComponent {
  readonly orderId = input.required<number>();
  readonly reports = input.required<readonly ReportedPayment[]>();

  private readonly receipts = inject(PaymentReceiptService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly byLabel = reportedByLabel;
  protected readonly hasValid = computed(() => this.reports().some((report) => !report.rejected));
  protected readonly opening = signal<number | null>(null);
  protected readonly opened = signal<{ paymentId: number; link: PaymentReceiptLink } | null>(null);

  toggle(report: ReportedPayment): void {
    if (this.opened()?.paymentId === report.payment_id) {
      this.opened.set(null);
      return;
    }
    if (this.opening() !== null) return;
    this.opening.set(report.payment_id);
    this.receipts
      .getLink(this.orderId(), report.payment_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (link) => {
          this.opening.set(null);
          this.opened.set({ paymentId: report.payment_id, link });
        },
        error: (error: unknown) => {
          this.opening.set(null);
          this.toast.error(extractApiErrorMessage(error) || 'No se pudo abrir el comprobante.');
        },
      });
  }
}
