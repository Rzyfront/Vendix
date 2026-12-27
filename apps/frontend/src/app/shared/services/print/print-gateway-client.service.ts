import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { environment } from '../../../../environments/environment';
import {
  templateSaveParams,
  type TemplateSaveRequestOptions,
} from '../../constants/templates-module.constant';
import type { TicketLogoSizeChoice } from '../../../core/lib/print-logo-size';
import {
  PrintFormatType,
  StorePrintFormatSummary,
  StorePrintFormatDetail,
  PrintPreviewResponse,
  RenderPrintDocumentResponse,
  PrintTemplate,
  PrintFormatDefinition,
  PrintLibraryTemplateDetail,
  PrintRecentDocument,
  ResolvedPrintDocument,
  ResolveDocumentType,
} from '../../../core/models/print-formats.model';

export interface ApplyTicketLogoSizeResult {
  updated: { format_type: PrintFormatType; name: string }[];
  /** Free-text templates draw their own logo: they do not change. */
  skipped: { format_type: PrintFormatType; name: string }[];
  failed: { format_type: PrintFormatType; name: string; message: string }[];
}

@Injectable({
  providedIn: 'root',
})
export class PrintGatewayClientService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiUrl}/store/print-formats`;

  listFormats(): Observable<StorePrintFormatSummary[]> {
    return this.http
      .get<{ success: boolean; data: StorePrintFormatSummary[] }>(this.baseUrl)
      .pipe(map((res) => res.data));
  }

  getFormatDetail(formatType: PrintFormatType): Observable<StorePrintFormatDetail> {
    return this.http
      .get<{ success: boolean; data: StorePrintFormatDetail }>(
        `${this.baseUrl}/${formatType}`,
      )
      .pipe(map((res) => res.data));
  }

  updateFormat(
    formatType: PrintFormatType,
    dto: {
      is_active?: boolean;
      gateway_enabled?: boolean;
      template_id?: number | null;
      overrides?: Record<string, any>;
    },
    options: TemplateSaveRequestOptions = {},
  ): Observable<StorePrintFormatDetail> {
    return this.http
      .put<{ success: boolean; data: StorePrintFormatDetail }>(
        `${this.baseUrl}/${formatType}`,
        dto,
        { params: templateSaveParams(options) },
      )
      .pipe(map((res) => res.data));
  }

  /** QUI-1442: one logo size for every ticket (roll format) of the store. */
  applyTicketLogoSize(choice: TicketLogoSizeChoice): Observable<ApplyTicketLogoSizeResult> {
    return this.http
      .post<{ success: boolean; data: ApplyTicketLogoSizeResult }>(`${this.baseUrl}/tickets/logo-size`, choice)
      .pipe(map((res) => res.data));
  }

  resetFormat(formatType: PrintFormatType): Observable<{ success: boolean; message: string }> {
    return this.http
      .delete<{ success: boolean; data: { success: boolean; message: string } }>(
        `${this.baseUrl}/${formatType}`,
      )
      .pipe(map((res) => res.data));
  }

  /** QUI-1443: switches the kitchen ticket to the new factory design, keeping its paper. */
  useNewKitchenDesign(): Observable<StorePrintFormatDetail> {
    return this.http
      .post<{ success: boolean; data: StorePrintFormatDetail }>(`${this.baseUrl}/kitchen_ticket/new-design`, {})
      .pipe(map((res) => res.data));
  }

  /**
   * [print-editor-dsk P3.3] — Recent documents picker.
   * Returns up to `limit` most recent real documents for the format so the
   * merchant can preview the layout against real data instead of fabricated
   * sample data. Backed by `GET /store/print-formats/:formatType/documents`.
   */
  getRecentDocuments(
    formatType: PrintFormatType,
    limit: number = 20,
  ): Observable<PrintRecentDocument[]> {
    const params = new HttpParams().set('limit', String(limit));
    return this.http
      .get<{ success: boolean; data: PrintRecentDocument[] }>(
        `${this.baseUrl}/${formatType}/documents`,
        { params },
      )
      .pipe(map((res) => res.data));
  }

  previewFormat(
    formatType: PrintFormatType,
    overrides?: Record<string, any>,
    sampleDocumentId?: number,
    renderMode?: 'dummy' | 'tokenized' | 'real',
    /** QUI-1199: previews a library or store template as the format would print it. */
    templateId?: number,
  ): Observable<PrintPreviewResponse> {
    return this.http
      .post<{ success: boolean; data: PrintPreviewResponse }>(
        `${this.baseUrl}/${formatType}/preview`,
        {
          overrides,
          sample_document_id: sampleDocumentId,
          render_mode: renderMode,
          ...(templateId ? { template_id: templateId } : {}),
        },
      )
      .pipe(map((res) => res.data));
  }

  activateGateway(formatType: PrintFormatType): Observable<{ format_type: PrintFormatType; gateway_enabled: boolean }> {
    return this.http
      .post<{ success: boolean; data: { format_type: PrintFormatType; gateway_enabled: boolean } }>(
        `${this.baseUrl}/${formatType}/activate`,
        {},
      )
      .pipe(map((res) => res.data));
  }

  deactivateGateway(formatType: PrintFormatType): Observable<{ format_type: PrintFormatType; gateway_enabled: boolean }> {
    return this.http
      .post<{ success: boolean; data: { format_type: PrintFormatType; gateway_enabled: boolean } }>(
        `${this.baseUrl}/${formatType}/deactivate`,
        {},
      )
      .pipe(map((res) => res.data));
  }

  renderDocument(
    formatType: PrintFormatType,
    documentId: number | string,
    engine: 'html' | 'pdf' = 'html',
    bodyOnly: boolean = false,
  ): Observable<RenderPrintDocumentResponse> {
    return this.http
      .post<{ success: boolean; data: RenderPrintDocumentResponse }>(
        `${this.baseUrl}/render`,
        { format_type: formatType, document_id: documentId, engine, body_only: bodyOnly },
      )
      .pipe(map((res) => res.data));
  }

  /**
   * [print-fiscal-gate P3] — Resuelve el destino de impresión de un documento
   * POS antes de imprimir. El FE consulta este endpoint una vez por venta;
   * con la respuesta decide `formatType` + `documentId` para `renderDocument`.
   *
   * Reemplaza los switches duplicados en `pos-ticket.service.ts:238` y
   * `order-ticket.service.ts:83` que decidían por `electronicInvoice?.id`
   * (existencia póstuma) y no por el estado fiscal real de la tienda.
   *
   * QUI-1324 — `includePaymentStatus` pide `payment_pending` (una lectura
   * extra en el backend). Solo lo usa «Imprimir ticket»; sin la opción el
   * cuerpo de la petición no cambia.
   */
  resolveDocument(
    documentType: ResolveDocumentType,
    documentId: number,
    engine: 'html' | 'pdf' = 'html',
    options: { includePaymentStatus?: boolean } = {},
  ): Observable<ResolvedPrintDocument> {
    return this.http
      .post<{ success: boolean; data: ResolvedPrintDocument }>(
        `${this.baseUrl}/resolve-for-document`,
        {
          document_type: documentType,
          document_id: documentId,
          engine,
          ...(options.includePaymentStatus === true ? { include_payment_status: true } : {}),
        },
      )
      .pipe(map((res) => res.data));
  }

  // ============================================
  // ORGANIZATIONAL TEMPLATE LIBRARY
  // ============================================

  listLibraryTemplates(formatType?: PrintFormatType): Observable<PrintTemplate[]> {
    let params = new HttpParams();
    if (formatType) {
      params = params.set('formatType', formatType);
    }
    return this.http
      .get<{ success: boolean; data: PrintTemplate[] }>(
        `${this.baseUrl}/library`,
        { params },
      )
      .pipe(map((res) => res.data));
  }

  createLibraryTemplate(dto: {
    format_type: PrintFormatType;
    name: string;
    description?: string;
    definition: Record<string, any>;
    is_shared?: boolean;
  }): Observable<PrintTemplate> {
    return this.http
      .post<{ success: boolean; data: PrintTemplate }>(
        `${this.baseUrl}/library`,
        dto,
      )
      .pipe(map((res) => res.data));
  }

  /** QUI-1199 (P9): one template for its editor, with whether the store may edit it (D44). */
  getLibraryTemplate(templateId: number): Observable<PrintLibraryTemplateDetail> {
    return this.http
      .get<{ success: boolean; data: PrintLibraryTemplateDetail }>(`${this.baseUrl}/library/${templateId}`)
      .pipe(map((res) => res.data));
  }

  /** QUI-1199 (P9): saves the whole definition of a store or organization template. */
  updateLibraryTemplate(
    templateId: number,
    dto: { name?: string; description?: string; definition?: PrintFormatDefinition },
    options: TemplateSaveRequestOptions = {},
  ): Observable<PrintTemplate> {
    return this.http
      .patch<{ success: boolean; data: PrintTemplate }>(`${this.baseUrl}/library/${templateId}`, dto, {
        params: templateSaveParams(options),
      })
      .pipe(map((res) => res.data));
  }

  cloneLibraryTemplate(templateId: number): Observable<StorePrintFormatDetail> {
    return this.http
      .post<{ success: boolean; data: StorePrintFormatDetail }>(
        `${this.baseUrl}/library/${templateId}/clone`,
        {},
      )
      .pipe(map((res) => res.data));
  }

  updateTemplateShare(templateId: number, isShared: boolean): Observable<PrintTemplate> {
    return this.http
      .put<{ success: boolean; data: PrintTemplate }>(
        `${this.baseUrl}/library/${templateId}/share`,
        { is_shared: isShared },
      )
      .pipe(map((res) => res.data));
  }
}
