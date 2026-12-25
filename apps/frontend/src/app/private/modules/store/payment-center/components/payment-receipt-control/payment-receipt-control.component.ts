import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ButtonComponent, IconComponent } from '../../../../../../shared/components';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { canUploadPaymentReceipts } from '../../../../../../core/utils/payment-confirm-permission.util';
import {
  PaymentReceiptService,
  PaymentReceiptLink,
  StoreReceiptUploadResult,
} from '../../services/payment-receipt.service';
import { PaymentReceiptUploadComponent } from '../payment-receipt-upload/payment-receipt-upload.component';
import { ReceiptViewerComponent } from '../receipt-viewer/receipt-viewer.component';

/**
 * QUI-1351 — comprobante de UN pago de orden: si ya hay, quién lo subió y
 * cuándo, y «Ver»; y subirlo o reemplazarlo (foto o archivo). Lo usan la
 * ventana de confirmar, los pagos de la mesa y cada cuenta dividida.
 */
@Component({
  selector: 'app-payment-receipt-control',
  standalone: true,
  imports: [ButtonComponent, IconComponent, PaymentReceiptUploadComponent, ReceiptViewerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-2" data-testid="payment-receipt">
      @if (hasReceipt()) {
        <div class="flex items-center justify-between gap-2">
          <p class="flex min-w-0 items-center gap-1.5 text-xs text-text-secondary">
            <app-icon name="receipt" [size]="14" class="shrink-0 text-primary" />
            <span class="min-w-0">{{ caption() }}</span>
          </p>
          <app-button
            variant="ghost"
            size="xsm"
            [loading]="opening()"
            [disabled]="opening()"
            [ariaLabel]="link() ? 'Ocultar comprobante' : 'Ver comprobante'"
            (clicked)="toggleView()"
          >
            {{ link() ? 'Ocultar' : 'Ver' }}
          </app-button>
        </div>
        @if (link(); as receipt) {
          <app-receipt-viewer
            [url]="receipt.url"
            [downloadUrl]="receipt.download_url ?? null"
            [contentType]="receipt.content_type ?? null"
            alt="Comprobante de pago"
          />
        }
      } @else if (!canUpload()) {
        <p class="text-xs text-text-secondary">Sin comprobante.</p>
      }
      @if (canUpload()) {
        <app-payment-receipt-upload
          [target]="{ kind: 'order', orderId: orderId(), paymentId: paymentId() }"
          [hasReceipt]="hasReceipt()"
          (busy)="busy.emit($event)"
          (uploaded)="onUploaded($event)"
        />
      }
    </div>
  `,
})
export class PaymentReceiptControlComponent {
  readonly orderId = input.required<number>();
  readonly paymentId = input.required<number>();
  readonly receiptAvailable = input(false);
  readonly uploadedAt = input<string | Date | null>(null);
  readonly uploadedBy = input<string | null>(null);
  /** Subió o reemplazó el archivo: quien lo muestra recarga sus pagos. */
  readonly changed = output<void>();
  /** Hay una subida en curso. */
  readonly busy = output<boolean>();

  private readonly receipts = inject(PaymentReceiptService);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  readonly canUpload = computed(() => canUploadPaymentReceipts(this.auth));
  /** Lo recién subido manda hasta que llegue la recarga con los datos del servidor. */
  private readonly current = linkedSignal(() => ({
    paymentId: this.paymentId(),
    available: this.receiptAvailable(),
    at: this.uploadedAt(),
    by: this.uploadedBy(),
  }));
  readonly hasReceipt = computed(() => this.current().available);
  readonly link = linkedSignal<number, PaymentReceiptLink | null>({
    source: this.paymentId,
    computation: () => null,
  });
  readonly opening = signal(false);
  readonly caption = computed(() => {
    const { at, by } = this.current();
    const who = by ? `Subido por ${by}` : 'Comprobante guardado';
    return at ? `${who} · ${formatPanelDateTime(at, this.settings.timezone())}` : who;
  });

  toggleView(): void {
    if (this.link()) {
      this.link.set(null);
      return;
    }
    if (this.opening()) return;
    const paymentId = this.paymentId();
    this.opening.set(true);
    this.receipts
      .getLink(this.orderId(), paymentId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (link) => {
          this.opening.set(false);
          if (this.paymentId() === paymentId) this.link.set(link);
        },
        error: (err: unknown) => {
          this.opening.set(false);
          this.toast.error(extractApiErrorMessage(err) || 'No se pudo abrir el comprobante.');
        },
      });
  }

  onUploaded(result: StoreReceiptUploadResult): void {
    this.link.set(null);
    this.current.set({
      paymentId: result.payment_id,
      available: true,
      at: result.receipt_uploaded_at,
      by: 'ti',
    });
    this.changed.emit();
  }
}
