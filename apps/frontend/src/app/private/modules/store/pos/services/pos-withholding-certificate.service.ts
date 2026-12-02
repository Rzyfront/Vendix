import { Injectable, inject, signal } from '@angular/core';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { WithholdingReceivedCertificatesService } from '../../withholding-tax/services/withholding-received-certificates.service';

/** Toast when the sale went through but the certificate did not. */
export const POS_CERTIFICATE_UPLOAD_FAILED_MESSAGE =
  'La venta quedó registrada; el certificado no se pudo subir. Adjúntalo desde el detalle de la orden';

/**
 * Toast when the sale has no `order_id` in its answer (online payment, e.g.
 * Wompi): nothing is uploaded and the file stays pending.
 */
export const POS_CERTIFICATE_ATTACH_LATER_MESSAGE =
  'La venta quedó registrada. Adjúntalo desde el detalle de la orden: el certificado de retención no se subió con este pago.';

/** The backend accepts up to 10 MB per document (`DEFAULT_MAX_FILE_BYTES`). */
export const POS_CERTIFICATE_MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

/**
 * QUI-576 — certificate of the withholding agent customer chosen in the POS
 * checkout. The order does not exist yet, so the file waits here (in memory)
 * and is uploaded when the sale answers with its `order_id`. It never blocks
 * the charge: when the upload fails the sale stays done and a toast points to
 * the order detail.
 *
 * Root-provided on purpose: the checkout shell resets (and may close) right
 * after the sale, and the upload must outlive it.
 */
@Injectable({ providedIn: 'root' })
export class PosWithholdingCertificateService {
  private readonly api = inject(WithholdingReceivedCertificatesService);
  private readonly toast = inject(ToastService);

  readonly pendingFile = signal<File | null>(null);

  /** Validates and keeps the file; returns the reason when it is rejected. */
  setPending(file: File): string | null {
    const mime = (file.type || '').toLowerCase();
    if (!ALLOWED_MIME.includes(mime)) {
      return 'El certificado debe ser un PDF o una imagen (JPG, PNG o WEBP).';
    }
    if (file.size > POS_CERTIFICATE_MAX_BYTES) {
      return 'El certificado pesa más de 10 MB.';
    }
    this.pendingFile.set(file);
    return null;
  }

  clearPending(): void {
    this.pendingFile.set(null);
  }

  /**
   * Called once the sale succeeded. `applies` = the sale carries the
   * customer's suffered withholding (cart preview, not only the net charge):
   * otherwise the pending file is dropped.
   *
   * Without an `order_id` (online payment answers, e.g. Wompi) nothing is
   * uploaded: the file stays pending and the toast points to the order detail.
   * The shell's reset clears it right after, so it never reaches the next sale.
   */
  finishSale(orderId: number | string | null | undefined, applies: boolean): void {
    const file = this.pendingFile();
    if (!file) return;
    if (!applies) {
      this.pendingFile.set(null);
      return;
    }
    const id = Number(orderId);
    if (orderId == null || !Number.isInteger(id) || id <= 0) {
      this.toast.warning(POS_CERTIFICATE_ATTACH_LATER_MESSAGE, undefined, 7000);
      return;
    }
    this.pendingFile.set(null);
    // One-shot HTTP call: it completes by itself, nothing to tear down.
    // A 400 WHT_ORDER_WITHOUT_SUFFERED_WITHHOLDING (preview not materialized)
    // lands here too.
    this.api.uploadOrderCertificate(id, file).subscribe({
      next: () =>
        this.toast.success('Certificado de retención adjuntado a la venta.', undefined, 3000),
      error: () =>
        this.toast.warning(POS_CERTIFICATE_UPLOAD_FAILED_MESSAGE, undefined, 7000),
    });
  }
}
