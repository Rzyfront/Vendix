import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { formatStoreDateTime } from '../../../../../../shared/utils/date.util';
import {
  CERTIFICATE_FILE_ACCEPT,
  OrderCertificateStatus,
} from '../../../withholding-tax/interfaces/received-certificate.interface';
import { WithholdingReceivedCertificatesService } from '../../../withholding-tax/services/withholding-received-certificates.service';

/** Keys of `POST store/withholding-tax/orders/:id/certificate` (any of them). */
export const ORDER_CERTIFICATE_UPLOAD_PERMISSIONS = ['store:orders:create', 'store:orders:update'];

/**
 * QUI-576 — on the order detail: when the customer (withholding agent)
 * withheld on this sale, shows that the sale requires the customer's
 * withholding certificate, whether it is attached, and lets staff attach it.
 * The file lands in the order's documents (`app-record-documents`), so the
 * parent reloads that panel on `uploaded`. Renders nothing for other orders.
 */
@Component({
  selector: 'app-order-withholding-certificate',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent, CurrencyPipe],
  template: `
    @if (status(); as s) {
      @if (s.has_suffered_withholding) {
        <div
          [class]="s.has_certificate
            ? 'mb-3 rounded-xl border border-green-200 bg-green-50 p-3'
            : 'mb-3 rounded-xl border border-yellow-300 bg-yellow-50 p-3'"
          role="status"
          aria-live="polite"
        >
          <div class="flex flex-col gap-2 sm:flex-row sm:items-start">
            <app-icon
              [name]="s.has_certificate ? 'file-check' : 'alert-triangle'"
              [size]="18"
              [class]="s.has_certificate ? 'mt-0.5 shrink-0 text-green-600' : 'mt-0.5 shrink-0 text-yellow-600'"
            />
            <div class="min-w-0 flex-1">
              <p class="text-sm font-semibold text-text-primary">
                Esta venta tiene retención del cliente
                ({{ s.withholding_amount | currency }}). Requiere su certificado de retención
              </p>
              @if (s.certificate; as cert) {
                <p class="mt-0.5 text-xs text-text-secondary break-words">
                  Con certificado: {{ cert.original_name }} · cargado el {{ dateText(cert.uploaded_at) }}
                </p>
              } @else {
                <p class="mt-0.5 text-xs text-text-secondary">
                  Sin certificado todavía.
                </p>
              }
            </div>
            @if (canAttach()) {
              <div class="shrink-0">
                <input
                  #fileInput
                  type="file"
                  class="hidden"
                  [attr.accept]="accept"
                  (change)="onFileSelected($event)"
                />
                <app-button
                  size="sm"
                  [variant]="s.has_certificate ? 'outline' : 'primary'"
                  [loading]="uploading()"
                  (clicked)="pick()"
                >
                  <app-icon name="paperclip" [size]="14" slot="icon" />
                  {{ s.has_certificate ? 'Adjuntar otro certificado' : 'Adjuntar certificado de retención' }}
                </app-button>
              </div>
            }
          </div>
        </div>
      }
    }
  `,
})
export class OrderWithholdingCertificateComponent {
  private readonly api = inject(WithholdingReceivedCertificatesService);
  private readonly toast = inject(ToastService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly auth = inject(AuthFacade);
  private readonly destroyRef = inject(DestroyRef);

  readonly orderId = input.required<number>();
  /** Emitted after a certificate is attached (the parent reloads its documents). */
  readonly uploaded = output<void>();

  readonly status = signal<OrderCertificateStatus | null>(null);
  readonly uploading = signal(false);
  readonly accept = CERTIFICATE_FILE_ACCEPT;
  /**
   * Same keys as the upload endpoint (any of them): a read-only user sees the
   * status but not the button, instead of a generic 403.
   */
  readonly canAttach = computed(() =>
    this.auth.hasAnyPermission(ORDER_CERTIFICATE_UPLOAD_PERMISSIONS),
  );

  private readonly timezone = computed(() => this.settings.timezone());
  private readonly fileInput = viewChild<ElementRef<HTMLInputElement>>('fileInput');

  constructor() {
    effect(() => {
      const id = this.orderId();
      untracked(() => this.load(id));
    });
  }

  load(orderId: number = this.orderId()): void {
    if (!orderId) {
      this.status.set(null);
      return;
    }
    this.api
      .getOrderStatus(orderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (status) => this.status.set(status),
        // No permission or no order: the block simply does not show.
        error: () => this.status.set(null),
      });
  }

  dateText(value: string): string {
    return formatStoreDateTime(value, this.timezone());
  }

  pick(): void {
    if (this.uploading() || !this.canAttach()) return;
    this.fileInput()?.nativeElement.click();
  }

  onFileSelected(event: Event): void {
    const target = event.target as HTMLInputElement;
    const file = target.files?.[0];
    target.value = '';
    if (!file) return;
    this.uploading.set(true);
    this.api
      .uploadOrderCertificate(this.orderId(), file)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.uploading.set(false);
          this.toast.success('Certificado de retención adjuntado.', undefined, 3000);
          this.load();
          this.uploaded.emit();
        },
        error: (error: unknown) => {
          this.uploading.set(false);
          this.toast.error(extractApiErrorMessage(error), 'No se pudo adjuntar', 5000);
        },
      });
  }
}
