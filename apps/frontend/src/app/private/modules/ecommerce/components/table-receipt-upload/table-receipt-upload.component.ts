import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { compressReceiptImage } from '../../../../../shared/utils/compress-receipt-image';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { TableContextService } from '../../services/table-context.service';

/** El mismo tope de los comprobantes de la tienda en línea. */
const MAX_BYTES = 5 * 1024 * 1024;
const SIZE_ERROR = 'El comprobante supera los 5 MB. Toma otra foto o elige un archivo más liviano.';
const TYPE_ERROR = 'Usa una foto (JPG, PNG, WEBP, HEIC) o un PDF.';
const READ_ERROR = 'No pudimos leer la imagen. Intenta con otra o con una captura de pantalla.';

/**
 * QUI-1351 — el comensal adjunta la foto del comprobante de su pago mientras
 * caja lo confirma. Subirlo no confirma el pago.
 */
@Component({
  selector: 'app-table-receipt-upload',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    :host {
      display: block;
      margin-top: 1rem;
    }
    .sent {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      margin: 0 0 0.75rem;
      font-size: var(--fs-sm);
      font-weight: 600;
      color: var(--vx-success-text, var(--color-success));
    }
    .hint {
      margin: 0 0 0.75rem;
      font-size: var(--fs-sm);
      color: var(--color-text-secondary);
    }
    .actions {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 0.5rem;
    }
    .error {
      margin: 0.5rem 0 0;
      font-size: var(--fs-sm);
      color: rgb(var(--color-error-700-rgb));
    }
    input {
      display: none;
    }
  `,
  template: `
    @if (sent()) {
      <p class="sent" role="status">
        <app-icon name="check-circle-2" [size]="18" /> Comprobante enviado
      </p>
    } @else {
      <p class="hint">¿Ya pagaste? Envía la foto del comprobante para que caja lo confirme más rápido. Es opcional.</p>
    }
    <div class="actions">
      <app-button
        [variant]="sent() ? 'outline' : 'primary'"
        size="md"
        [fullWidth]="true"
        [disabled]="uploading()"
        [loading]="uploading()"
        (clicked)="cameraInput()?.nativeElement?.click()"
      >
        <app-icon slot="icon" name="camera" [size]="16" />
        Tomar foto
      </app-button>
      <app-button
        variant="outline"
        size="md"
        [fullWidth]="true"
        [disabled]="uploading()"
        (clicked)="fileInput()?.nativeElement?.click()"
      >
        <app-icon slot="icon" name="upload" [size]="16" />
        {{ sent() ? 'Cambiar' : 'Subir archivo' }}
      </app-button>
    </div>
    <input #camera type="file" accept="image/*" capture="environment" data-testid="diner-receipt-camera" (change)="onSelected($event)" />
    <input #file type="file" [accept]="accept" data-testid="diner-receipt-file" (change)="onSelected($event)" />
    @if (error(); as message) {
      <p class="error" role="alert">{{ message }}</p>
    }
  `,
})
export class TableReceiptUploadComponent {
  readonly paymentId = input.required<number>();

  private readonly table = inject(TableContextService);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly cameraInput = viewChild<ElementRef<HTMLInputElement>>('camera');
  protected readonly fileInput = viewChild<ElementRef<HTMLInputElement>>('file');

  protected readonly accept = 'image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf,.heic,.heif,.pdf';
  readonly uploading = signal(false);
  readonly error = signal<string | null>(null);
  readonly sent = computed(
    () => this.table.receiptSentFor().has(this.paymentId()) && !this.table.pendingBankRejected(),
  );

  onSelected(event: Event): void {
    const target = event.target as HTMLInputElement;
    const file = target.files?.[0];
    // Elegir el mismo archivo otra vez también debe avisar.
    target.value = '';
    if (file) void this.upload(file);
  }

  async upload(original: File): Promise<void> {
    if (this.uploading()) return;
    this.error.set(null);
    const isPdf = original.type === 'application/pdf' || /\.pdf$/i.test(original.name);
    const isImage = original.type.startsWith('image/') || /\.(jpe?g|png|webp|hei[cf])$/i.test(original.name);
    if (!isPdf && !isImage) {
      this.error.set(TYPE_ERROR);
      return;
    }
    this.uploading.set(true);
    let file: File;
    try {
      file = await compressReceiptImage(original);
    } catch {
      this.uploading.set(false);
      this.error.set(READ_ERROR);
      return;
    }
    if (file.size > MAX_BYTES) {
      this.uploading.set(false);
      this.error.set(SIZE_ERROR);
      return;
    }
    this.table
      .uploadPaymentReceipt(this.paymentId(), file)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => this.uploading.set(false),
        error: (err: unknown) => {
          this.uploading.set(false);
          this.error.set(parseApiError(err).userMessage);
        },
      });
  }
}
