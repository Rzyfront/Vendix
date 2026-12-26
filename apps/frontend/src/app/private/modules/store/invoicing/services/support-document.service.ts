import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import type { ApiResponse, InvoiceListResponse } from '../interfaces/invoice.interface';
import type {
  CreatePurchaseOrderSupportDocumentDto,
  CreateSupportDocumentDto,
  PurchaseOrderSupportContext,
  PurchaseOrderSupportDraft,
  SupportClosedDeclaration,
  SupportConfirmation,
  SupportDocumentDetail,
  SupportDocumentDianStatus,
  SupportDocumentQuery,
  SupportDocumentRow,
  SupportFormOptions,
  SupportMissingField,
  UpdateSupportDocumentDto,
} from '../interfaces/support-document.interface';

/**
 * Servicio del tab "Documentos soporte" (QUI-682).
 *
 * Reutiliza el endpoint base `/store/invoicing` que ya existe y que el plan
 * `docs/plans/qui-308-scope-report.md` (sección C.1) extendió para aceptar los
 * 9 valores de `invoice_type` en `QueryInvoiceDto` y los filtros `cuds` /
 * `supplier_id` (cerrado en este mismo commit).
 *
 * Mantener este servicio aparte de `InvoicingService` evita que la consola de
 * super admin y los efectos existentes importen accidentalmente tipos de
 * soporte; las dos superficies comparten solo el HTTP, no la fachada.
 */
@Injectable({
  providedIn: 'root',
})
export class SupportDocumentService {
  private http = inject(HttpClient);

  private getApiUrl(endpoint: string): string {
    return `${environment.apiUrl}/store/invoicing${endpoint ? '/' + endpoint : ''}`;
  }

  /**
   * Lista documentos soporte aplicando los filtros del query.
   *
   * Sólo se envían al backend los filtros definidos (evita mandar `''` o
   * `undefined` y que el ValidationPipe los rechace con 400).
   */
  list(query: SupportDocumentQuery): Observable<InvoiceListResponse> {
    const params: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        params[key] = value;
      }
    }
    return this.http.get<InvoiceListResponse>(this.getApiUrl(''), { params });
  }

  /** Detalle de un documento soporte por id (incluye la ficha del proveedor). */
  getById(id: number): Observable<ApiResponse<SupportDocumentDetail>> {
    return this.http.get<ApiResponse<SupportDocumentDetail>>(this.getApiUrl(`${id}`));
  }

  /**
   * Crea un documento soporte (o su nota de ajuste, según `dto.invoice_type`).
   *
   * El endpoint `POST /store/invoicing` ya distingue ambos casos por el campo
   * `invoice_type`; la lógica de carga del proveedor vive en
   * `InvoicingService.loadSupportDocumentSupplier` y se ejecuta sin cambio
   * alguno desde la UI nueva.
   */
  create(
    dto: CreateSupportDocumentDto,
  ): Observable<ApiResponse<SupportDocumentRow>> {
    return this.http.post<ApiResponse<SupportDocumentRow>>(this.getApiUrl(''), dto);
  }

  /**
   * Consulta en vivo el estado del documento en la DIAN por su CUDS (QUI-683).
   * Solo lectura: no sincroniza el estado local.
   */
  getDianStatus(id: number): Observable<ApiResponse<SupportDocumentDianStatus>> {
    return this.http.get<ApiResponse<SupportDocumentDianStatus>>(
      this.getApiUrl(`${id}/dian-status`),
    );
  }

  /**
   * Anula un documento que la DIAN rechazó (`PATCH :id/void`). Un documento
   * soporte ACEPTADO no se anula: se corrige con nota de ajuste.
   */
  voidDocument(id: number): Observable<ApiResponse<SupportDocumentRow>> {
    return this.http.patch<ApiResponse<SupportDocumentRow>>(
      this.getApiUrl(`${id}/void`),
      {},
    );
  }

  /** Descarta un borrador o un documento validado que nunca salió (`PATCH :id/cancel`). */
  cancelDocument(id: number): Observable<ApiResponse<SupportDocumentRow>> {
    return this.http.patch<ApiResponse<SupportDocumentRow>>(
      this.getApiUrl(`${id}/cancel`),
      {},
    );
  }

  /** Contexto de soporte de una OC: habilitación, documentos ligados y vigente (QUI-684). */
  getPurchaseOrderContext(
    poId: number,
  ): Observable<ApiResponse<PurchaseOrderSupportContext>> {
    return this.http.get<ApiResponse<PurchaseOrderSupportContext>>(
      this.getApiUrl(`purchase-orders/${poId}/support-documents`),
    );
  }

  /** Borrador precargado desde la OC con la lista de datos faltantes (QUI-684). */
  getPurchaseOrderDraft(
    poId: number,
  ): Observable<ApiResponse<PurchaseOrderSupportDraft>> {
    return this.http.get<ApiResponse<PurchaseOrderSupportDraft>>(
      this.getApiUrl(`purchase-orders/${poId}/support-document-draft`),
    );
  }

  /** Crea (y emite, si se pide) el documento soporte de la OC; el proveedor es el de la OC. */
  createFromPurchaseOrder(
    poId: number,
    dto: CreatePurchaseOrderSupportDocumentDto,
  ): Observable<ApiResponse<SupportDocumentRow>> {
    return this.http.post<ApiResponse<SupportDocumentRow>>(
      this.getApiUrl(`purchase-orders/${poId}/support-document`),
      dto,
    );
  }

  // ── QUI-1382 ──────────────────────────────────────────────

  /** Cuentas, retenciones vigentes en la fecha y ajuste de envío automático. */
  getFormOptions(onDate?: string): Observable<ApiResponse<SupportFormOptions>> {
    return this.http.get<ApiResponse<SupportFormOptions>>(
      this.getApiUrl('support-documents/form-options'),
      { params: onDate ? { on_date: onDate } : {} },
    );
  }

  /** Qué le falta a la ficha del proveedor. */
  getSupplierReadiness(
    supplierId: number,
  ): Observable<ApiResponse<{ ready: boolean; missing: SupportMissingField[] }>> {
    return this.http.get<
      ApiResponse<{ ready: boolean; missing: SupportMissingField[] }>
    >(this.getApiUrl(`support-documents/suppliers/${supplierId}/readiness`));
  }

  /** Guarda un borrador o corrige un rechazado, que conserva su número. */
  update(
    id: number,
    dto: UpdateSupportDocumentDto,
    rejected: boolean,
  ): Observable<ApiResponse<SupportDocumentRow>> {
    return this.http.patch<ApiResponse<SupportDocumentRow>>(
      this.getApiUrl(rejected ? `${id}/correct-support` : `${id}`),
      dto,
    );
  }

  /** Pregunta a la DIAN por un documento en proceso y guarda la respuesta. */
  confirm(id: number): Observable<ApiResponse<SupportConfirmation>> {
    return this.http.post<ApiResponse<SupportConfirmation>>(
      this.getApiUrl(`${id}/confirm-support`),
      {},
    );
  }

  uploadAttachment(id: number, file: File): Observable<ApiResponse<unknown>> {
    const body = new FormData();
    body.append('file', file);
    return this.http.post<ApiResponse<unknown>>(
      this.getApiUrl(`${id}/supplier-attachment`),
      body,
    );
  }

  getAttachment(id: number): Observable<ApiResponse<{ url: string }>> {
    return this.http.get<ApiResponse<{ url: string }>>(
      this.getApiUrl(`${id}/supplier-attachment`),
    );
  }

  getClosedDeclarations(
    id: number,
  ): Observable<ApiResponse<SupportClosedDeclaration[]>> {
    return this.http.get<ApiResponse<SupportClosedDeclaration[]>>(
      this.getApiUrl(`${id}/closed-declarations`),
    );
  }
}
