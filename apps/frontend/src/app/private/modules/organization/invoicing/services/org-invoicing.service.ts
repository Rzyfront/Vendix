import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import type { NoteRefundAnswer, NoteRefundOption } from '../../../store/invoicing/interfaces/invoice.interface';
import type { NotePrefixCheck } from '../../../../../shared/services/dian';
import type { ResolutionsInUseResponse } from '../../../../../shared/components/dian/resolutions-in-use.util';

export interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  meta?: {
    total?: number;
    page?: number;
    limit?: number;
    totalPages?: number;
    total_pages?: number;
  };
}

export interface OrgInvoiceSummary {
  fiscal_scope: 'STORE' | 'ORGANIZATION';
  store_id: number | null;
  invoice_count: number;
  subtotal_amount: number;
  tax_amount: number;
  withholding_amount: number;
  total_amount: number;
  by_status: Array<{ status: string; count: number; total_amount: number }>;
  by_store: Array<{
    store_id: number | null;
    store_name: string | null;
    count: number;
    total_amount: number;
  }>;
}

export interface OrgInvoiceRow {
  id: number;
  invoice_number: string;
  invoice_type: string;
  status: string;
  customer_name?: string | null;
  customer_tax_id?: string | null;
  total_amount: string | number;
  tax_amount: string | number;
  issue_date: string;
  store?: { id: number; name: string; slug: string } | null;
  resolution?: {
    id: number;
    prefix: string;
    resolution_number: string;
  } | null;
}

/** Full invoice from `GET organization/invoicing/invoices/:id` (F-08). */
export interface OrgInvoiceDetail extends OrgInvoiceRow {
  subtotal_amount?: string | number | null;
  withholding_amount?: string | number | null;
  cufe?: string | null;
  pdf_url?: string | null;
  xml_document?: string | null;
  transmission_status?: string | null;
  dian_status?: string | null;
  send_status?: string | null;
  accounting_status?: string | null;
  notes?: string | null;
  invoice_items?: Array<{
    id: number;
    description: string;
    quantity: string | number;
    unit_price: string | number;
    tax_amount?: string | number | null;
    total_amount: string | number;
  }>;
}

export interface OrgResolutionRow {
  id: number;
  resolution_number: string;
  resolution_date?: string;
  prefix: string;
  range_from: number;
  range_to: number;
  current_number: number;
  valid_from: string;
  valid_to: string;
  is_active: boolean;
  /** Numeración de pruebas: nunca numera documentos reales. */
  is_test_numbering?: boolean;
  /** ISO; no nulo = archivada (solo lectura, oculta por defecto). */
  archived_at?: string | null;
  archived_by_user_id?: number | null;
  technical_key?: string | null;
  document_type?: string | null;
  accounting_entity_id?: number | null;
  store_id?: number | null;
  store?: { id: number; name: string; slug: string } | null;
  _count?: { invoices: number };
  /** F8 · Tiendas que emiten con esta resolución (modo organización). */
  establishment_store_ids?: number[];
  establishments?: Array<{ store_name: string }>;
}

export interface OrgResolutionPayload {
  /** Tienda dueña de la numeración (obligatoria en ambos modos fiscales). */
  store_id: number;
  /** Se omite en series internas de notas (sin resolución DIAN). */
  resolution_number?: string;
  resolution_date: string;
  prefix: string;
  range_from: number;
  range_to: number;
  document_type?: string;
  valid_from: string;
  valid_to: string;
  is_active?: boolean;
  technical_key?: string | null;
}

export interface OrgDianConfigRow {
  id: number;
  name: string;
  nit: string;
  nit_dv?: string | null;
  store_id?: number | null;
  store?: { id: number; name: string; slug?: string | null } | null;
  configuration_type?: 'invoicing' | 'payroll';
  environment: string;
  enablement_status: string;
  is_default: boolean;
  certificate_expiry?: string | null;
}

/** C7 · the issuer identity fields the DIAN configuration shows read-only. */
export interface OrgFiscalIdentity {
  nit?: string | number | null;
  nit_dv?: string | number | null;
  nit_type?: string | null;
}

/** F7a · line of a document issued from the organization. */
export interface OrgInvoiceLinePayload {
  description: string;
  quantity: number;
  unit_price: number;
}

/**
 * F7a · `POST organization/invoicing/invoices` and `/support-documents`: the
 * store's create payload plus the issuing establishment (always one store).
 */
export interface OrgCreateInvoicePayload {
  store_id: number;
  invoice_type:
    | 'sales_invoice'
    | 'export_invoice'
    | 'support_document'
    | 'support_adjustment_note';
  issue_date: string;
  items: OrgInvoiceLinePayload[];
  customer_name?: string;
  customer_tax_id?: string;
  customer_email?: string;
  customer_document_type?: string;
  supplier_id?: number;
  notes?: string;
  emit_immediately?: boolean;
  client_request_id?: string;
}

/** F7a · body of a note created from an invoice (its store issues it). */
export interface OrgNotePayload {
  reason?: string;
  /** Credit note of a sale with refunds (QUI-1370). */
  refund_answers?: NoteRefundAnswer[];
}

@Injectable({ providedIn: 'root' })
export class OrgInvoicingService {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = environment.apiUrl;

  getSummary(query?: Record<string, any>): Observable<ApiResponse<OrgInvoiceSummary>> {
    return this.http.get<ApiResponse<OrgInvoiceSummary>>(
      `${this.apiUrl}/organization/invoicing/summary`,
      { params: this.toParams(query) },
    );
  }

  getInvoices(query?: Record<string, any>): Observable<ApiResponse<OrgInvoiceRow[]>> {
    return this.http.get<ApiResponse<OrgInvoiceRow[]>>(
      `${this.apiUrl}/organization/invoicing/invoices`,
      { params: this.toParams(query) },
    );
  }

  getInvoice(id: number, query?: Record<string, any>): Observable<ApiResponse<OrgInvoiceDetail>> {
    return this.http.get<ApiResponse<OrgInvoiceDetail>>(
      `${this.apiUrl}/organization/invoicing/invoices/${id}`,
      { params: this.toParams(query) },
    );
  }

  /**
   * P1-1: `pdf_url` holds the S3 key, not a URL; this returns a short-lived
   * signed URL (`GET organization/invoicing/invoices/:id/pdf`).
   */
  getInvoicePdfUrl(
    id: number,
    query?: Record<string, any>,
  ): Observable<ApiResponse<{ url: string }>> {
    return this.http.get<ApiResponse<{ url: string }>>(
      `${this.apiUrl}/organization/invoicing/invoices/${id}/pdf`,
      { params: this.toParams(query) },
    );
  }

  getResolutions(query?: Record<string, any>): Observable<ApiResponse<OrgResolutionRow[]>> {
    return this.http.get<ApiResponse<OrgResolutionRow[]>>(
      `${this.apiUrl}/organization/invoicing/resolutions`,
      { params: this.toParams(query) },
    );
  }

  /** Numeración que toma hoy el generador; respeta el filtro de tienda (`store_id`). */
  getResolutionsInUse(storeId?: number | null): Observable<ApiResponse<ResolutionsInUseResponse>> {
    return this.http.get<ApiResponse<ResolutionsInUseResponse>>(
      `${this.apiUrl}/organization/invoicing/resolutions/in-use`,
      { params: this.toParams(storeId ? { store_id: storeId } : undefined) },
    );
  }

  /** QUI-1431 · ¿Otra cuenta con el NIT de la tienda ya usa ese prefijo de notas? */
  checkNotePrefix(
    storeId: number,
    documentType: string,
    prefix: string,
  ): Observable<ApiResponse<NotePrefixCheck>> {
    return this.http.get<ApiResponse<NotePrefixCheck>>(
      `${this.apiUrl}/organization/invoicing/resolutions/note-prefix`,
      { params: { store_id: storeId, document_type: documentType, prefix } },
    );
  }

  createResolution(payload: OrgResolutionPayload): Observable<ApiResponse<OrgResolutionRow>> {
    return this.http.post<ApiResponse<OrgResolutionRow>>(
      `${this.apiUrl}/organization/invoicing/resolutions`,
      payload,
    );
  }

  updateResolution(
    id: number,
    payload: Partial<OrgResolutionPayload>,
  ): Observable<ApiResponse<OrgResolutionRow>> {
    return this.http.patch<ApiResponse<OrgResolutionRow>>(
      `${this.apiUrl}/organization/invoicing/resolutions/${id}`,
      payload,
    );
  }

  /** Las resoluciones no se borran: se archivan. */
  archiveResolution(
    id: number,
    replacementPrefix?: string,
  ): Observable<ApiResponse<OrgResolutionRow & { replacement_resolution_id: number | null }>> {
    return this.http.post<
      ApiResponse<OrgResolutionRow & { replacement_resolution_id: number | null }>
    >(
      `${this.apiUrl}/organization/invoicing/resolutions/${id}/archive`,
      replacementPrefix ? { replacement_prefix: replacementPrefix } : {},
    );
  }

  getDianConfigs(query?: Record<string, any>): Observable<ApiResponse<OrgDianConfigRow[]>> {
    return this.http.get<ApiResponse<OrgDianConfigRow[]>>(
      `${this.apiUrl}/organization/invoicing/dian-config`,
      { params: this.toParams(query) },
    );
  }

  /**
   * C7 · issuer identity (NIT, DV, document type) read-only. The backend
   * resolves the fiscal scope: the organization under ORGANIZATION, the given
   * store under STORE (`store_id` is ignored under ORGANIZATION).
   */
  getFiscalIdentity(storeId?: number | null): Observable<{ fiscal_data?: OrgFiscalIdentity | null }> {
    return this.http.get<{ fiscal_data?: OrgFiscalIdentity | null }>(
      `${this.apiUrl}/organization/settings/fiscal-data`,
      { params: this.toParams(storeId ? { store_id: storeId } : undefined) },
    );
  }

  private toParams(query?: Record<string, any>): HttpParams {
    let params = new HttpParams();
    if (!query) return params;
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        params = params.set(key, String(value));
      }
    }
    return params;
  }
  // ── F7a · operating from the organization ────────────────────────────

  createInvoice(payload: OrgCreateInvoicePayload): Observable<ApiResponse<OrgInvoiceDetail>> {
    return this.http.post<ApiResponse<OrgInvoiceDetail>>(
      `${this.apiUrl}/organization/invoicing/invoices`,
      payload,
    );
  }

  createSupportDocument(
    payload: OrgCreateInvoicePayload,
  ): Observable<ApiResponse<OrgInvoiceDetail>> {
    return this.http.post<ApiResponse<OrgInvoiceDetail>>(
      `${this.apiUrl}/organization/invoicing/support-documents`,
      payload,
    );
  }

  sendInvoice(id: number): Observable<ApiResponse<OrgInvoiceDetail>> {
    return this.http.post<ApiResponse<OrgInvoiceDetail>>(
      `${this.apiUrl}/organization/invoicing/invoices/${id}/send`,
      {},
    );
  }

  /** QUI-1370: refunds of the sale to ask about before a credit note. */
  getRefundOptions(id: number): Observable<ApiResponse<NoteRefundOption[]>> {
    return this.http.get<ApiResponse<NoteRefundOption[]>>(
      `${this.apiUrl}/organization/invoicing/invoices/${id}/refund-options`,
    );
  }

  createNote(
    id: number,
    kind: 'credit' | 'debit',
    payload: OrgNotePayload,
  ): Observable<ApiResponse<OrgInvoiceDetail>> {
    return this.http.post<ApiResponse<OrgInvoiceDetail>>(
      `${this.apiUrl}/organization/invoicing/invoices/${id}/${kind}-notes`,
      payload,
    );
  }

  respondInvoice(
    id: number,
    response: 'accept' | 'reject',
  ): Observable<ApiResponse<OrgInvoiceDetail>> {
    return this.http.patch<ApiResponse<OrgInvoiceDetail>>(
      `${this.apiUrl}/organization/invoicing/invoices/${id}/${response}`,
      {},
    );
  }
}
