import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { DianConfigApiService } from '../../../../../shared/services/dian';
import {
  Invoice,
  InvoiceResolution,
  ArchiveResolutionResult,
  CreateInvoiceDto,
  UpdateInvoiceDto,
  CorrectRejectedInvoiceDto,
  CreateCreditNoteDto,
  CreateDebitNoteDto,
  CreateResolutionDto,
  UpdateResolutionDto,
  QueryInvoiceDto,
  InvoiceStats,
  InvoiceListResponse,
  ApiResponse,
  DianEmissionStatus,
  DianDocumentEvent,
  InvoicePdfResult,
  InvoicePdfUrl,
  InvoiceDeliverResult,
  PosUvtThreshold,
  RegisterDianEventRequest,
  RelatedNote,
  IssueNoteResult,
  InvoiceNoteContext,
  NoteRefundOption,
} from '../interfaces/invoice.interface';

/**
 * Cuerpo opcional de `POST orders/:id/emit`: `credit` factura una orden sin
 * pagos como venta a crédito (forma de pago 2) con su fecha de vencimiento.
 */
export interface EmitOrderBody {
  /** Explicit opt-in: emit as Consumidor final despite an incomplete customer. */
  allow_final_consumer?: boolean;
  credit?: {
    due_date: string;
    payment_means_code?: string;
  };
}

/**
 * Resultado de la emisión de un clic (`POST orders/:id/emit` y
 * `POST financial-accounts/:id/emit`): `issued` = aceptada, `pending` = en
 * proceso ante la DIAN, `failed` = no emitida (se puede reintentar).
 */
export interface InvoiceEmitResult {
  state: 'issued' | 'pending' | 'failed';
  invoice_id: number | null;
  invoice_number: string | null;
  dian_status: string | null;
  message: string | null;
}

/** `GET store/invoicing/holder-check?customer_id=`: can this customer be the invoice holder? */
export interface HolderCheckResult {
  rail: 'nominative' | 'final_consumer';
  holder: {
    name: string | null;
    document_type: string | null;
    document_number: string | null;
    verification_digit: string | null;
  };
  holder_issue: {
    code:
      | 'missing_document_number'
      | 'missing_name'
      | 'final_consumer_sentinel'
      | 'document_type_required';
    missing_fields: (
      | 'document_number'
      | 'document_type'
      | 'first_name'
      | 'last_name'
      | 'legal_name'
    )[];
    message: string;
  } | null;
  cf_overridable: boolean;
}

export type RecycledNumberReason =
  | 'document_creation_failed'
  | 'draft_deleted'
  | 'cancelled_before_send'
  | 'dian_rejected_voided'
  | 'discarded_dian_unknown'
  | 'dian_duplicate_number';

export type RecycledNumberStatus =
  | 'available'
  | 'reused'
  | 'unrecoverable'
  | 'pending_review'
  | 'burned';

/** Mirror of `GET store/invoicing/resolutions/recycled-numbers`. */
export interface RecycledNumber {
  id: number;
  resolution_id: number;
  resolution_prefix: string | null;
  resolution_number: string | null;
  document_type: string;
  invoice_number: string;
  number: number;
  reason: RecycledNumberReason;
  source_document_id: number | null;
  released_at: string;
  reused_at: string | null;
  reused_by_document_id: number | null;
  /** Who released it: a user (`released_by_user_id`) or the system. */
  released_by?: 'user' | 'system';
  released_by_user_id?: number | null;
  note?: string | null;
  status: RecycledNumberStatus;
}

@Injectable({
  providedIn: 'root',
})
export class InvoicingService {
  private http = inject(HttpClient);

  /**
   * Los métodos DIAN viven en un servicio con base inyectable para que el panel
   * de super admin reutilice el wizard apuntando a otro tenant. Aquí quedan solo
   * como delegación: POS, Ajustes y los effects siguen inyectando este servicio.
   */
  private readonly dianApi = inject(DianConfigApiService);

  private getApiUrl(endpoint: string): string {
    return `${environment.apiUrl}/store/invoicing${endpoint ? '/' + endpoint : ''}`;
  }

  // ── Invoices ──────────────────────────────────────────────

  getInvoices(query: QueryInvoiceDto): Observable<InvoiceListResponse> {
    const params: Record<string, any> = {};
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        params[key] = value;
      }
    }
    return this.http.get<InvoiceListResponse>(this.getApiUrl(''), { params });
  }

  /**
   * 5 UVT ceiling for the POS equivalent document. Read once per POS session:
   * the value only changes when the DIAN publishes a new UVT (yearly) or the
   * merchant activates electronic invoicing.
   */
  getPosUvtThreshold(): Observable<ApiResponse<PosUvtThreshold>> {
    return this.http.get<ApiResponse<PosUvtThreshold>>(
      this.getApiUrl('uvt-threshold'),
    );
  }

  getInvoice(id: number): Observable<ApiResponse<Invoice>> {
    return this.http.get<ApiResponse<Invoice>>(this.getApiUrl(`${id}`));
  }

  getInvoiceNoteContext(
    id: number,
    noteType: 'credit_note' | 'debit_note',
  ): Observable<ApiResponse<InvoiceNoteContext>> {
    return this.http.get<ApiResponse<InvoiceNoteContext>>(
      this.getApiUrl(`${id}/note-context`),
      { params: { note_type: noteType } },
    );
  }

  /** QUI-1370: reembolsos de la venta por los que pregunta la nota crédito. */
  getRefundOptions(id: number): Observable<ApiResponse<NoteRefundOption[]>> {
    return this.http.get<ApiResponse<NoteRefundOption[]>>(
      this.getApiUrl(`${id}/refund-options`),
    );
  }

  createInvoice(dto: CreateInvoiceDto): Observable<ApiResponse<Invoice>> {
    return this.http.post<ApiResponse<Invoice>>(this.getApiUrl(''), dto);
  }

  createFromOrder(orderId: number): Observable<ApiResponse<Invoice>> {
    return this.http.post<ApiResponse<Invoice>>(
      this.getApiUrl(`from-order/${orderId}`),
      {},
    );
  }

  /** Facturación de un clic de la orden completa (crea, valida y envía). */
  emitOrder(
    orderId: number,
    body?: EmitOrderBody,
  ): Observable<ApiResponse<InvoiceEmitResult>> {
    return this.http.post<ApiResponse<InvoiceEmitResult>>(
      this.getApiUrl(`orders/${orderId}/emit`),
      body ?? {},
    );
  }

  /** Read-only check of a customer as invoice holder (same rule as the emission). */
  holderCheck(customerId: number): Observable<ApiResponse<HolderCheckResult>> {
    return this.http.get<ApiResponse<HolderCheckResult>>(
      this.getApiUrl('holder-check'),
      { params: { customer_id: String(customerId) } },
    );
  }

  /** Facturación de un clic de una cuenta de la división financiera. */
  emitFinancialAccount(
    accountId: number,
  ): Observable<ApiResponse<InvoiceEmitResult>> {
    return this.http.post<ApiResponse<InvoiceEmitResult>>(
      this.getApiUrl(`financial-accounts/${accountId}/emit`),
      {},
    );
  }

  updateInvoice(id: number, dto: UpdateInvoiceDto): Observable<ApiResponse<Invoice>> {
    return this.http.patch<ApiResponse<Invoice>>(this.getApiUrl(`${id}`), dto);
  }

  /** QUI-1114 — corrects a DIAN-rejected invoice before resending it. */
  correctRejectedInvoice(
    id: number,
    dto: CorrectRejectedInvoiceDto,
  ): Observable<ApiResponse<Invoice>> {
    return this.http.patch<ApiResponse<Invoice>>(
      this.getApiUrl(`${id}/correct-rejected`),
      dto,
    );
  }

  deleteInvoice(id: number): Observable<ApiResponse<null>> {
    return this.http.delete<ApiResponse<null>>(this.getApiUrl(`${id}`));
  }

  validateInvoice(id: number): Observable<ApiResponse<Invoice>> {
    return this.http.patch<ApiResponse<Invoice>>(
      this.getApiUrl(`${id}/validate`),
      {},
    );
  }

  sendInvoice(id: number): Observable<ApiResponse<Invoice>> {
    return this.http.patch<ApiResponse<Invoice>>(
      this.getApiUrl(`${id}/send`),
      {},
    );
  }

  acceptInvoice(id: number): Observable<ApiResponse<Invoice>> {
    return this.http.patch<ApiResponse<Invoice>>(
      this.getApiUrl(`${id}/accept`),
      {},
    );
  }

  rejectInvoice(id: number): Observable<ApiResponse<Invoice>> {
    return this.http.patch<ApiResponse<Invoice>>(
      this.getApiUrl(`${id}/reject`),
      {},
    );
  }

  cancelInvoice(id: number): Observable<ApiResponse<Invoice>> {
    return this.http.patch<ApiResponse<Invoice>>(
      this.getApiUrl(`${id}/cancel`),
      {},
    );
  }

  voidInvoice(id: number): Observable<ApiResponse<Invoice>> {
    return this.http.patch<ApiResponse<Invoice>>(
      this.getApiUrl(`${id}/void`),
      {},
    );
  }

  // ── Documento electrónico: PDF y eventos RADIAN ───────────

  /**
   * Reenvia por correo el paquete de la factura (`POST :id/deliver`).
   * El backend responde 422 `INVOICING_DELIVERY_001` si el correo es invalido
   * y `INVOICING_DELIVERY_002` si la factura sigue en borrador.
   */
  deliverInvoice(
    id: number,
    email: string,
  ): Observable<ApiResponse<InvoiceDeliverResult>> {
    return this.http.post<ApiResponse<InvoiceDeliverResult>>(
      this.getApiUrl(`${id}/deliver`),
      { email },
    );
  }

  /**
   * URL FIRMADA del PDF de la factura (`GET :id/pdf`, verificado en
   * `invoicing.controller.ts:178`).
   *
   * NO se abre `invoice.pdf_url` directamente: esa columna guarda la LLAVE S3,
   * no una URL (`invoice-pdf.service.ts` → `generatePdf` persiste `s3_key`).
   * Este endpoint la firma; y si la factura aún no tiene PDF, lo genera en el
   * momento y devuelve la URL del recién creado.
   */
  getInvoicePdfUrl(id: number): Observable<ApiResponse<InvoicePdfUrl>> {
    return this.http.get<ApiResponse<InvoicePdfUrl>>(
      this.getApiUrl(`${id}/pdf`),
    );
  }

  /**
   * Vuelve a construir el PDF y lo sube a S3 pisando el anterior
   * (`POST :id/pdf/regenerate`, verificado en `invoicing.controller.ts:185`).
   *
   * Es la salida cuando el PDF guardado quedó viejo respecto del documento —
   * p. ej. se generó antes de que la DIAN devolviera el CUFE y el QR.
   */
  regenerateInvoicePdf(id: number): Observable<ApiResponse<InvoicePdfResult>> {
    return this.http.post<ApiResponse<InvoicePdfResult>>(
      this.getApiUrl(`${id}/pdf/regenerate`),
      {},
    );
  }

  /**
   * Eventos RADIAN registrados contra la factura (`GET :id/events`, verificado
   * en `invoicing.controller.ts:196`). El backend los devuelve del más nuevo al
   * más viejo (`orderBy: { id: 'desc' }`).
   */
  getDianEvents(id: number): Observable<ApiResponse<DianDocumentEvent[]>> {
    return this.http.get<ApiResponse<DianDocumentEvent[]>>(
      this.getApiUrl(`${id}/events`),
    );
  }

  /**
   * Registra un evento RADIAN contra la factura (`POST :id/events`, verificado en
   * `invoicing.controller.ts` → `registerDianEvent`).
   *
   * OJO CON EL DESENLACE: el backend NO lanza cuando la DIAN rechaza el evento —
   * persiste la fila con `status: 'rejected'` y la devuelve. Un `200` aquí
   * significa «se transmitió», no «se aceptó». Quien lo consuma tiene que leer
   * `status` de la fila devuelta antes de decirle al usuario que quedó
   * registrado.
   */
  registerDianEvent(
    id: number,
    dto: RegisterDianEventRequest,
  ): Observable<ApiResponse<DianDocumentEvent>> {
    return this.http.post<ApiResponse<DianDocumentEvent>>(
      this.getApiUrl(`${id}/events`),
      dto,
    );
  }

  // ── Credit / Debit Notes ──────────────────────────────────

  createCreditNote(dto: CreateCreditNoteDto): Observable<ApiResponse<Invoice>> {
    return this.http.post<ApiResponse<Invoice>>(
      this.getApiUrl('credit-notes'),
      dto,
    );
  }

  createDebitNote(dto: CreateDebitNoteDto): Observable<ApiResponse<Invoice>> {
    return this.http.post<ApiResponse<Invoice>>(
      this.getApiUrl('debit-notes'),
      dto,
    );
  }

  /**
   * Emite de una una NC/ND en borrador (CP-nc-nd-auto-orden-reembolso, A.1):
   * el backend corre validate+send en una sola llamada.
   */
  issueNote(id: number): Observable<ApiResponse<IssueNoteResult>> {
    return this.http.post<ApiResponse<IssueNoteResult>>(
      this.getApiUrl(`${id}/issue`),
      {},
    );
  }

  /** NC/ND de una factura, para las cards de la orden (A.2). */
  listNotes(relatedInvoiceId: number): Observable<ApiResponse<RelatedNote[]>> {
    return this.http.get<ApiResponse<RelatedNote[]>>(
      this.getApiUrl(`${relatedInvoiceId}/notes`),
    );
  }

  // ── Resolutions ───────────────────────────────────────────

  getResolutions(includeArchived = false): Observable<ApiResponse<InvoiceResolution[]>> {
    return this.dianApi.getResolutions(includeArchived);
  }

  createResolution(dto: CreateResolutionDto): Observable<ApiResponse<InvoiceResolution>> {
    return this.http.post<ApiResponse<InvoiceResolution>>(
      this.getApiUrl('resolutions'),
      dto,
    );
  }

  updateResolution(
    id: number,
    dto: UpdateResolutionDto,
  ): Observable<ApiResponse<InvoiceResolution>> {
    return this.http.patch<ApiResponse<InvoiceResolution>>(
      this.getApiUrl(`resolutions/${id}`),
      dto,
    );
  }

  /** Las resoluciones no se borran: se archivan (solo lectura, prefijo ocupado). */
  archiveResolution(
    id: number,
    replacementPrefix?: string,
  ): Observable<ApiResponse<ArchiveResolutionResult>> {
    return this.http.post<ApiResponse<ArchiveResolutionResult>>(
      this.getApiUrl(`resolutions/${id}/archive`),
      replacementPrefix ? { replacement_prefix: replacementPrefix } : {},
    );
  }

  /** Read-only list of released (recycled) invoice numbers. */
  getRecycledNumbers(resolutionId?: number): Observable<ApiResponse<RecycledNumber[]>> {
    return this.http.get<ApiResponse<RecycledNumber[]>>(
      this.getApiUrl('resolutions/recycled-numbers'),
      resolutionId != null ? { params: { resolution_id: String(resolutionId) } } : {},
    );
  }

  // ── Stats ─────────────────────────────────────────────────

  getStats(): Observable<ApiResponse<InvoiceStats>> {
    return this.http.get<ApiResponse<InvoiceStats>>(this.getApiUrl('stats'));
  }

  // ── PDF preview ───────────────────────────────────────────

  /**
   * Sample invoice PDF in the given paper format. Built from fabricated document
   * data on the backend, so previewing never consumes resolution numbering.
   */
  previewInvoicePdf(format: string): Observable<Blob> {
    return this.http.get(this.getApiUrl('pdf-preview'), {
      params: { format },
      responseType: 'blob',
    });
  }

  // ── DIAN Config (delegado en DianConfigApiService) ────────

  getDianDashboard(): Observable<any> {
    return this.dianApi.getDianDashboard();
  }

  getDianConfigs(): Observable<any> {
    return this.dianApi.getDianConfigs();
  }

  getDianConfigById(id: number): Observable<any> {
    return this.dianApi.getDianConfigById(id);
  }

  createDianConfig(data: any): Observable<any> {
    return this.dianApi.createDianConfig(data);
  }

  updateDianConfig(id: number, data: any): Observable<any> {
    return this.dianApi.updateDianConfig(id, data);
  }

  deleteDianConfig(id: number): Observable<any> {
    return this.dianApi.deleteDianConfig(id);
  }

  setDefaultDianConfig(id: number): Observable<any> {
    return this.dianApi.setDefaultDianConfig(id);
  }

  uploadDianCertificate(config_id: number, file: File, password: string): Observable<any> {
    return this.dianApi.uploadDianCertificate(config_id, file, password);
  }

  testDianConnection(config_id: number): Observable<any> {
    return this.dianApi.testDianConnection(config_id);
  }

  runDianTestSet(config_id: number, resolution_id: number): Observable<any> {
    return this.dianApi.runDianTestSet(config_id, resolution_id);
  }

  getDianTestSetJob(config_id: number, job_id: string): Observable<any> {
    return this.dianApi.getDianTestSetJob(config_id, job_id);
  }

  getDianTestResults(config_id: number): Observable<any> {
    return this.dianApi.getDianTestResults(config_id);
  }

  checkDianTestSetStatus(config_id: number): Observable<any> {
    return this.dianApi.checkDianTestSetStatus(config_id);
  }

  getDianTestSetDocuments(config_id: number): Observable<any> {
    return this.dianApi.getDianTestSetDocuments(config_id);
  }

  abandonDianTestSet(config_id: number): Observable<any> {
    return this.dianApi.abandonDianTestSet(config_id);
  }

  getDianProductionReadiness(config_id: number): Observable<any> {
    return this.dianApi.getDianProductionReadiness(config_id);
  }

  getDianEmissionStatus(): Observable<ApiResponse<DianEmissionStatus>> {
    return this.dianApi.getDianEmissionStatus();
  }

  promoteDianToProduction(config_id: number): Observable<any> {
    return this.dianApi.promoteDianToProduction(config_id);
  }

  getDianAuditLogs(page = 1, limit = 20, config_id?: number): Observable<any> {
    return this.dianApi.getDianAuditLogs(page, limit, config_id);
  }
}
