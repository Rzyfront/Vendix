import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { PaginatedApiResponse } from '../interfaces/withholding.interface';
import {
  CertificateDownloadUrl,
  OrderCertificateStatus,
  ReceivedCertificateRow,
  ReceivedCertificatesQuery,
  UploadedOrderCertificate,
} from '../interfaces/received-certificate.interface';

/**
 * QUI-576 — certificates of withholding agent customers, linked to the sale.
 * Finance downloads through {@link certificateDownloadUrl} (`withholding:read`);
 * the order detail keeps `store/record-documents` (`store:orders:read`).
 */
@Injectable({ providedIn: 'root' })
export class WithholdingReceivedCertificatesService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/withholding-tax`;

  /** Attaches the certificate file to the order (multipart `file`). */
  uploadOrderCertificate(
    orderId: number,
    file: File,
  ): Observable<UploadedOrderCertificate> {
    const body = new FormData();
    body.append('file', file, file.name);
    return this.http
      .post<{ data: UploadedOrderCertificate }>(
        `${this.base}/orders/${orderId}/certificate`,
        body,
      )
      .pipe(map((res) => res.data));
  }

  /** Whether the order has suffered withholding and its certificate status. */
  getOrderStatus(orderId: number): Observable<OrderCertificateStatus> {
    return this.http
      .get<{ data: OrderCertificateStatus }>(
        `${this.base}/orders/${orderId}/certificate`,
      )
      .pipe(map((res) => res.data));
  }

  /**
   * Signed URL (5 minutes) of a certificate of the order. The backend only
   * signs a live `certificado_retencion` filed in that order's dossier.
   */
  certificateDownloadUrl(
    orderId: number,
    fileId: number,
  ): Observable<CertificateDownloadUrl> {
    return this.http
      .get<{ data: CertificateDownloadUrl }>(
        `${this.base}/orders/${orderId}/certificate/${fileId}/download`,
      )
      .pipe(map((res) => res.data));
  }

  /** Finance list: sales with suffered withholding and their certificate. */
  listReceived(
    query: ReceivedCertificatesQuery = {},
  ): Observable<PaginatedApiResponse<ReceivedCertificateRow>> {
    let params = new HttpParams();
    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        params = params.set(key, String(value));
      }
    });
    return this.http.get<PaginatedApiResponse<ReceivedCertificateRow>>(
      `${this.base}/received-certificates`,
      { params },
    );
  }
}
