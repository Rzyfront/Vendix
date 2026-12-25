import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ButtonComponent, IconComponent } from '../../../../../../shared/components';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { RECEIPT_ACCEPT, validateReceiptFile } from '../../utils/receipt-file.util';
import {
  PaymentReceiptService,
  ReceiptUploadTarget,
  StoreReceiptUploadResult,
} from '../../services/payment-receipt.service';

/** ¿Pantalla táctil? (celular, tablet, PWA): ahí «Tomar foto» abre la cámara. */
function isTouchDevice(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;
}

/**
 * QUI-1197 — subir o reemplazar el comprobante de un pago, con archivo o con
 * la cámara (`capture="environment"` en celular y PWA). Valida tipo real y
 * tamaño antes de enviar; el backend vuelve a validar. Se usa en el detalle
 * de la orden (cada pago) y en el detalle del pago en Pagos.
 */
@Component({
  selector: 'app-payment-receipt-upload',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-wrap items-center gap-2">
      <app-button
        variant="outline"
        size="xsm"
        [disabled]="uploading()"
        [loading]="uploading()"
        [showTextWhileLoading]="true"
        [ariaLabel]="fileLabel()"
        (clicked)="pickFile()"
      >
        <app-icon slot="icon" [name]="hasReceipt() ? 'refresh-cw' : 'upload'" [size]="14" />
        {{ uploading() ? 'Subiendo...' : fileLabel() }}
      </app-button>
      @if (showCamera) {
        <app-button
          variant="outline"
          size="xsm"
          [disabled]="uploading()"
          [loading]="uploading()"
          ariaLabel="Tomar foto del comprobante"
          (clicked)="pickCamera()"
        >
          <app-icon slot="icon" name="camera" [size]="14" />
          Tomar foto
        </app-button>
      }
      <input
        #fileInput
        type="file"
        class="hidden"
        [accept]="accept"
        (change)="onSelected($event)"
        data-testid="receipt-file-input"
      />
      <input
        #cameraInput
        type="file"
        class="hidden"
        accept="image/*"
        capture="environment"
        (change)="onSelected($event)"
        data-testid="receipt-camera-input"
      />
    </div>
    @if (hasReceipt() && !error()) {
      <p class="mt-1 text-[11px] text-text-secondary">Al reemplazarlo, el anterior queda guardado en el historial.</p>
    }
    @if (error(); as message) {
      <p class="mt-1 flex items-center gap-1 text-xs font-medium text-error" role="alert">
        <app-icon name="alert-triangle" [size]="12" /> {{ message }}
      </p>
    }
    @if (reuseWarning(); as warning) {
      <p class="mt-1 flex items-start gap-1 text-xs font-medium text-warning" role="status">
        <app-icon name="alert-triangle" [size]="12" class="mt-0.5 shrink-0" /> {{ warning }}
      </p>
    }
  `,
})
export class PaymentReceiptUploadComponent {
  readonly target = input.required<ReceiptUploadTarget>();
  readonly hasReceipt = input(false);
  readonly uploaded = output<StoreReceiptUploadResult>();
  /** Empieza (`true`) y termina (`false`) una subida. */
  readonly busy = output<boolean>();

  private readonly service = inject(PaymentReceiptService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly fileInput = viewChild<ElementRef<HTMLInputElement>>('fileInput');
  private readonly cameraInput = viewChild<ElementRef<HTMLInputElement>>('cameraInput');

  readonly accept = RECEIPT_ACCEPT;
  readonly showCamera = isTouchDevice();
  readonly uploading = signal(false);
  readonly error = signal<string | null>(null);
  readonly reuseWarning = signal<string | null>(null);
  readonly fileLabel = computed(() => (this.hasReceipt() ? 'Reemplazar comprobante' : 'Subir comprobante'));

  pickFile(): void {
    this.fileInput()?.nativeElement.click();
  }

  pickCamera(): void {
    this.cameraInput()?.nativeElement.click();
  }

  async onSelected(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    // Permite volver a elegir el mismo archivo después de un error.
    inputEl.value = '';
    if (!file || this.uploading()) return;
    await this.upload(file);
  }

  async upload(file: File): Promise<void> {
    this.error.set(null);
    this.reuseWarning.set(null);
    const invalid = await validateReceiptFile(file);
    if (invalid) {
      this.error.set(invalid);
      return;
    }
    this.setUploading(true);
    this.service
      .upload(this.target(), file)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.setUploading(false);
          this.toast.success(result.replaced ? 'Comprobante reemplazado' : 'Comprobante guardado');
          if (result.assistant.reused_in.length) {
            const others = result.assistant.reused_in.map((ref) => `#${ref.split(':')[1]}`).join(', ');
            const warning = `Este comprobante ya se usó en otro pago de la tienda (${others}). Revísalo antes de confirmar.`;
            this.reuseWarning.set(warning);
            this.toast.warning(warning, undefined, 8000);
          }
          this.uploaded.emit(result);
        },
        error: (err: unknown) => {
          this.setUploading(false);
          this.error.set(extractApiErrorMessage(err) || 'No pudimos guardar el comprobante. Inténtalo de nuevo.');
        },
      });
  }

  private setUploading(value: boolean): void {
    this.uploading.set(value);
    this.busy.emit(value);
  }
}
