import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, of } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import {
  PreviewWithholdingRequest,
  WithholdingPreviewResult,
  PurchaseNoticeSource,
  PurchaseWithholdingNotice,
  CreateConceptDto,
  UpdateConceptDto,
  OfficialWithholdingConcept,
  WithholdingCalculation,
  WithholdingCalculationsQuery,
  WithholdingCertificateData,
  SufferedWithholdingCertificateData,
  EmployeeIncomeCertificateData,
  PaginatedApiResponse,
  CreateUvtValueDto,
  LateWithholding,
  LateWithholdingAction,
} from '../interfaces/withholding.interface';

@Injectable({ providedIn: 'root' })
export class WithholdingTaxService {
  private http = inject(HttpClient);
  private readonly apiUrl = environment.apiUrl;

  /**
   * Withholding preview — single source of truth for the cart "Retención"
   * line. The backend resolves the applicable lines and the net withholding;
   * the client only displays the result and never computes the legal logic.
   *
   * Uses the absolute `apiUrl` so the auth interceptor attaches the JWT (store
   * context is derived server-side from the token). Always resolves to a safe
   * empty result on error so the cart never breaks.
   */
  previewWithholding(
    body: PreviewWithholdingRequest,
  ): Observable<WithholdingPreviewResult> {
    return this.http
      .post<{ data: WithholdingPreviewResult }>(
        `${this.apiUrl}/store/withholding-tax/preview`,
        body,
      )
      .pipe(
        map((res) => {
          const data = (res?.data ?? res) as WithholdingPreviewResult;
          return {
            lines: data?.lines ?? [],
            total_withholding: Number(data?.total_withholding ?? 0) || 0,
            review_concepts: data?.review_concepts ?? [],
            missing_purchase_concept: data?.missing_purchase_concept === true,
          };
        }),
        catchError(() => of({ lines: [], total_withholding: 0 })),
      );
  }

  /** QUI-1422 — retención de una compra, para avisarla al pagar. */
  getPurchaseNotice(
    source: PurchaseNoticeSource,
    sourceId: number,
  ): Observable<PurchaseWithholdingNotice> {
    const path = source === 'support_document' ? 'support-document-notice' : 'purchase-notice';
    return this.http
      .get<{ data: PurchaseWithholdingNotice }>(
        `${this.apiUrl}/store/withholding-tax/${path}/${sourceId}`,
      )
      .pipe(map((res) => res.data));
  }

  getConcepts(params?: any): Observable<any> {
    return this.http.get(`${this.apiUrl}/store/withholding-tax/concepts`, {
      params,
    });
  }

  createConcept(dto: CreateConceptDto): Observable<any> {
    return this.http.post(`${this.apiUrl}/store/withholding-tax/concepts`, dto);
  }

  updateConcept(id: number, dto: UpdateConceptDto): Observable<any> {
    return this.http.put(
      `${this.apiUrl}/store/withholding-tax/concepts/${id}`,
      dto,
    );
  }

  deleteConcept(id: number): Observable<any> {
    return this.http.delete(
      `${this.apiUrl}/store/withholding-tax/concepts/${id}`,
    );
  }

  getOfficialConcepts(): Observable<OfficialWithholdingConcept[]> {
    return this.http
      .get<{ data: OfficialWithholdingConcept[] }>(
        `${this.apiUrl}/store/withholding-tax/official-concepts`,
      )
      .pipe(map((res) => res.data));
  }

  /** Sigue el concepto oficial en uno propio o, sin `conceptId`, crea uno. */
  followOfficialConcept(code: string, conceptId?: number): Observable<unknown> {
    return this.http.post(
      `${this.apiUrl}/store/withholding-tax/official-concepts/${code}/follow`,
      conceptId === undefined ? {} : { concept_id: conceptId },
    );
  }

  /** Vuelve a los valores propios del concepto. */
  unfollowOfficialConcept(conceptId: number): Observable<unknown> {
    return this.http.delete(
      `${this.apiUrl}/store/withholding-tax/concepts/${conceptId}/official`,
    );
  }

  getUvtValues(): Observable<any> {
    return this.http.get(`${this.apiUrl}/store/withholding-tax/uvt-values`);
  }

  createUvtValue(dto: CreateUvtValueDto): Observable<any> {
    return this.http.post(
      `${this.apiUrl}/store/withholding-tax/uvt-values`,
      dto,
    );
  }

  /** Quita el valor propio del año y vuelve a heredar el oficial. */
  inheritUvtValue(year: number): Observable<unknown> {
    return this.http.delete(
      `${this.apiUrl}/store/withholding-tax/uvt-values/${year}`,
    );
  }

  calculateWithholding(dto: any): Observable<any> {
    return this.http.post(`${this.apiUrl}/store/withholding-tax/calculate`, dto);
  }

  /**
   * Paginated audit list of persisted withholding calculations
   * (practiced and suffered). Server-side pagination + filters.
   */
  getCalculations(
    query: WithholdingCalculationsQuery = {},
  ): Observable<PaginatedApiResponse<WithholdingCalculation>> {
    let params = new HttpParams();
    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        params = params.set(key, String(value));
      }
    });
    return this.http.get<PaginatedApiResponse<WithholdingCalculation>>(
      `${this.apiUrl}/store/withholding-tax/calculations`,
      { params },
    );
  }

  getCertificate(
    supplierId: number,
    year: number,
  ): Observable<{ data: WithholdingCertificateData }> {
    return this.http.get<{ data: WithholdingCertificateData }>(
      `${this.apiUrl}/store/withholding-tax/certificates/${supplierId}`,
      { params: { year } },
    );
  }

  /** Certificado de Ingresos y Retenciones (Formulario 220 DIAN) por empleado y año. */
  getEmployeeCertificate(
    employeeId: number,
    year: number,
  ): Observable<{ data: EmployeeIncomeCertificateData }> {
    return this.http.get<{ data: EmployeeIncomeCertificateData }>(
      `${this.apiUrl}/store/withholding-tax/certificates/employee/${employeeId}`,
      { params: { year } },
    );
  }

  /** Certificado de retención "sufrida" (customer/supplier retuvo al tenant). */
  getSufferedCertificate(
    counterpartyType: 'customer' | 'supplier',
    counterpartyId: number,
    year: number,
  ): Observable<{ data: SufferedWithholdingCertificateData }> {
    return this.http.get<{ data: SufferedWithholdingCertificateData }>(
      `${this.apiUrl}/store/withholding-tax/certificates/suffered/${counterpartyType}/${counterpartyId}`,
      { params: { year } },
    );
  }

  getStats(): Observable<any> {
    return this.http.get(`${this.apiUrl}/store/withholding-tax/stats`);
  }

  /** R9 · DT-76 — retenciones tardías de una compra (incluye las resueltas). */
  getLateWithholdings(purchase_order_id: number): Observable<LateWithholding[]> {
    const params = new HttpParams()
      .set('purchase_order_id', String(purchase_order_id))
      .set('include_resolved', 'true');
    return this.http
      .get<{ data: LateWithholding[] }>(`${this.apiUrl}/store/withholding-tax/late`, { params })
      .pipe(map((res) => res?.data ?? []));
  }

  /** R9 · DT-76 — decisión del contador sobre una compra ya pagada. */
  resolveLateWithholding(
    id: number,
    action: LateWithholdingAction,
    note?: string,
  ): Observable<LateWithholding> {
    return this.http
      .post<{ data: LateWithholding }>(
        `${this.apiUrl}/store/withholding-tax/late/${id}/resolve`,
        { action, ...(note ? { note } : {}) },
      )
      .pipe(map((res) => res.data));
  }
}
