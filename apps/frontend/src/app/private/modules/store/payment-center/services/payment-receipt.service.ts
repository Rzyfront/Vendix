import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { map, Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';

/** Respuesta de `POST …/receipt` (QUI-1197). */
export interface StoreReceiptUploadResult {
  payment_id: number;
  order_id: number;
  has_receipt: true;
  replaced: boolean;
  receipt_content_type: string;
  receipt_uploaded_at: string;
  assistant: {
    active: boolean;
    /** La IA leerá el comprobante en el próximo barrido. */
    ai_will_read: boolean;
    /** Otros pagos de la tienda con el mismo archivo (`order_payment:9`). */
    reused_in: string[];
  };
}

/** Enlace temporal del comprobante (`GET …/receipt-url`, 5 minutos). */
export interface PaymentReceiptLink {
  url: string;
  download_url?: string | null;
  content_type?: string | null;
  uploaded_at?: string | null;
  uploaded_by?: string | null;
}

/** Dónde se sube: desde la orden (pago de esa orden) o desde Pagos (ref). */
export type ReceiptUploadTarget =
  | { kind: 'order'; orderId: number; paymentId: number }
  | { kind: 'ref'; ref: string };

/**
 * QUI-1197 — la tienda sube o reemplaza el comprobante de un pago. Ver y
 * descargar siguen por `GET …/receipt-url` (orden) y el detalle de Pagos.
 */
@Injectable({ providedIn: 'root' })
export class PaymentReceiptService {
  private readonly http = inject(HttpClient);
  private readonly api = `${environment.apiUrl}/store`;

  upload(target: ReceiptUploadTarget, file: File): Observable<StoreReceiptUploadResult> {
    const form = new FormData();
    form.append('file', file, file.name || 'comprobante');
    const url =
      target.kind === 'order'
        ? `${this.api}/orders/${target.orderId}/payments/${target.paymentId}/receipt`
        : `${this.api}/payment-center/payments/${encodeURIComponent(target.ref)}/receipt`;
    return this.http.post<{ data: StoreReceiptUploadResult }>(url, form).pipe(map((r) => r.data));
  }

  getLink(orderId: number, paymentId: number): Observable<PaymentReceiptLink> {
    return this.http
      .get<{ data: PaymentReceiptLink }>(`${this.api}/orders/${orderId}/payments/${paymentId}/receipt-url`)
      .pipe(map((r) => r.data));
  }
}
