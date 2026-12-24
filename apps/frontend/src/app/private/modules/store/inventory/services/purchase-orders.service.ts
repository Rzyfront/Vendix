import { Injectable } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, catchError, throwError } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import {
    PurchaseOrder,
    CreatePurchaseOrderDto,
    UpdatePurchaseOrderDto,
    PurchaseOrderQueryDto,
    ReceivePurchaseOrderItemDto,
    PurchaseOrderReception,
    PurchaseOrderAttachment,
    PurchaseOrderPayment,
    PurchaseOrderTimelineEntry,
    ApiResponse,
    CostPreviewRequest,
    CostPreviewResponse,
} from '../interfaces';
import type {
    NewItemConflictRequestItem,
    NewItemConflictsResponse,
} from '../pop/interfaces/pop-cost-preview.interface';
import type {
    ReceiveAsyncResponse,
    ReceiveJobStatus,
    ResolvePurchaseOrderLinesRequest,
    ResolvePurchaseOrderLinesResponse,
} from '../pop/interfaces/pop-order.interface';

/** QUI-1004 — fila de la carga masiva de compras a emparejar. */
export interface CheckBulkPurchaseLine {
    sku?: string;
    barcode?: string;
}

export interface CheckBulkPurchaseLineResult {
    index: number;
    product_id: number | null;
    product_variant_id: number | null;
    product_name: string | null;
    sku: string | null;
    /** No existe en la tienda: se crea al crear la orden (QUI-1004). */
    will_create: boolean;
    error?: { code: string; message: string };
}

@Injectable({
    providedIn: 'root',
})
export class PurchaseOrdersService {
    private readonly api_url = `${environment.apiUrl}/store/orders/purchase-orders`;

    constructor(private http: HttpClient) { }

    // ============================================================
    // CRUD Operations
    // ============================================================

    getPurchaseOrders(query: PurchaseOrderQueryDto = {}): Observable<ApiResponse<PurchaseOrder[]>> {
        const params = this.buildParams(query);
        return this.http
            .get<ApiResponse<PurchaseOrder[]>>(this.api_url, { params })
            .pipe(catchError(this.handleError));
    }

    getPurchaseOrderById(id: number): Observable<ApiResponse<PurchaseOrder>> {
        return this.http
            .get<ApiResponse<PurchaseOrder>>(`${this.api_url}/${id}`)
            .pipe(catchError(this.handleError));
    }

    createPurchaseOrder(data: CreatePurchaseOrderDto): Observable<ApiResponse<PurchaseOrder>> {
        return this.http
            .post<ApiResponse<PurchaseOrder>>(this.api_url, data)
            .pipe(catchError(this.handleError));
    }

    updatePurchaseOrder(id: number, data: UpdatePurchaseOrderDto): Observable<ApiResponse<PurchaseOrder>> {
        return this.http
            .patch<ApiResponse<PurchaseOrder>>(`${this.api_url}/${id}`, data)
            .pipe(catchError(this.handleError));
    }

    deletePurchaseOrder(id: number): Observable<ApiResponse<void>> {
        return this.http
            .delete<ApiResponse<void>>(`${this.api_url}/${id}`)
            .pipe(catchError(this.handleError));
    }

    // ============================================================
    // Status Management
    // ============================================================

    submitPurchaseOrder(id: number): Observable<ApiResponse<PurchaseOrder>> {
        return this.http
            .patch<ApiResponse<PurchaseOrder>>(`${this.api_url}/${id}/submit`, {})
            .pipe(catchError(this.handleError));
    }

    approvePurchaseOrder(id: number): Observable<ApiResponse<PurchaseOrder>> {
        return this.http
            .patch<ApiResponse<PurchaseOrder>>(`${this.api_url}/${id}/approve`, {})
            .pipe(catchError(this.handleError));
    }

    /** Guarda el IVA que la persona confirmó en las líneas de un borrador (0 = no lleva). */
    confirmLineTaxes(
        id: number,
        lines: { line_id: number; tax_rate: number; prices_include_tax?: boolean }[],
    ): Observable<ApiResponse<{ total_amount: number; warning: string | null }>> {
        return this.http
            .patch<ApiResponse<{ total_amount: number; warning: string | null }>>(
                `${this.api_url}/${id}/confirm-tax`,
                { lines },
            )
            .pipe(catchError(this.handleError));
    }

    cancelPurchaseOrder(id: number): Observable<ApiResponse<PurchaseOrder>> {
        return this.http
            .patch<ApiResponse<PurchaseOrder>>(`${this.api_url}/${id}/cancel`, {})
            .pipe(catchError(this.handleError));
    }

    // ============================================================
    // Receiving
    // ============================================================

    receivePurchaseOrder(
        id: number,
        items: ReceivePurchaseOrderItemDto[],
        notes?: string
    ): Observable<ApiResponse<PurchaseOrder>> {
        const body: { items: ReceivePurchaseOrderItemDto[]; notes?: string } = { items };
        if (notes) body.notes = notes;
        return this.http
            .patch<ApiResponse<PurchaseOrder>>(`${this.api_url}/${id}/receive`, body)
            .pipe(catchError(this.handleError));
    }

    /**
     * Recepción en segundo plano para más de 100 líneas (hasta 10.000):
     * responde 202 con `job_id`; el avance se lee con `getReceiveJob`.
     */
    receiveAsync(
        id: number,
        items: ReceivePurchaseOrderItemDto[],
        notes?: string
    ): Observable<ApiResponse<ReceiveAsyncResponse>> {
        const body: { items: ReceivePurchaseOrderItemDto[]; notes?: string } = { items };
        if (notes) body.notes = notes;
        return this.http
            .patch<ApiResponse<ReceiveAsyncResponse>>(`${this.api_url}/${id}/receive/async`, body)
            .pipe(catchError(this.handleError));
    }

    /** Estado y progreso del job de recepción (poll). */
    getReceiveJob(jobId: string): Observable<ApiResponse<ReceiveJobStatus>> {
        return this.http
            .get<ApiResponse<ReceiveJobStatus>>(`${this.api_url}/receive-jobs/${encodeURIComponent(jobId)}`)
            .pipe(catchError(this.handleError));
    }

    // ============================================================
    // Payment Plan Configuration (QUI-647)
    // ============================================================

    /**
     * Configura el plan de pago de una OC ya creada (PATCH payment-plan).
     * Permite elegir el modo (inmediato/abono/diferido/cuotas) y los
     * montos/fechas desde el detalle de la orden. El backend aplica la
     * matriz anti-doble-registro y recalcula payment_status.
     */
    configurePaymentPlan(
        id: number,
        dto: ConfigurePaymentPlanDto,
    ): Observable<ApiResponse<PurchaseOrder>> {
        return this.http
            .patch<ApiResponse<PurchaseOrder>>(
                `${this.api_url}/${id}/payment-plan`,
                dto,
            )
            .pipe(catchError(this.handleError));
    }

    // ============================================================
    // Receptions
    // ============================================================

    getPurchaseOrderReceptions(id: number): Observable<ApiResponse<PurchaseOrderReception[]>> {
        return this.http
            .get<ApiResponse<PurchaseOrderReception[]>>(`${this.api_url}/${id}/receptions`)
            .pipe(catchError(this.handleError));
    }

    // ============================================================
    // Cost Summary
    // ============================================================

    getPurchaseOrderCostSummary(id: number): Observable<ApiResponse<unknown[]>> {
        return this.http
            .get<ApiResponse<unknown[]>>(`${this.api_url}/${id}/cost-summary`)
            .pipe(catchError(this.handleError));
    }

    getCostPreview(data: CostPreviewRequest): Observable<ApiResponse<CostPreviewResponse>> {
        return this.http
            .post<ApiResponse<CostPreviewResponse>>(`${this.api_url}/cost-preview`, data)
            .pipe(catchError(this.handleError));
    }

    /**
     * Resuelve (encuentra o crea) producto/variante de hasta 100 líneas nuevas
     * fuera de la transacción de la OC. Idempotente por SKU.
     */
    resolveLines(
        body: ResolvePurchaseOrderLinesRequest,
    ): Observable<ApiResponse<ResolvePurchaseOrderLinesResponse>> {
        return this.http
            .post<ApiResponse<ResolvePurchaseOrderLinesResponse>>(`${this.api_url}/resolve-lines`, body)
            .pipe(catchError(this.handleError));
    }

    /**
     * QUI-1004 — valida, sin escribir, a qué producto EXISTENTE de la tienda
     * corresponde cada fila de la carga masiva de compras (hasta 100 por
     * llamada). Una fila sin producto vuelve con `error`.
     */
    checkBulkLines(
        items: CheckBulkPurchaseLine[],
    ): Observable<ApiResponse<{ items: CheckBulkPurchaseLineResult[] }>> {
        return this.http
            .post<ApiResponse<{ items: CheckBulkPurchaseLineResult[] }>>(
                `${this.api_url}/bulk/check-lines`,
                { items },
            )
            .pipe(catchError(this.handleError));
    }

    getNewItemConflicts(
        items: NewItemConflictRequestItem[],
    ): Observable<ApiResponse<NewItemConflictsResponse>> {
        return this.http
            .post<ApiResponse<NewItemConflictsResponse>>(`${this.api_url}/new-item-conflicts`, { items })
            .pipe(catchError(this.handleError));
    }

    // ============================================================
    // Timeline
    // ============================================================

    getPurchaseOrderTimeline(id: number): Observable<ApiResponse<PurchaseOrderTimelineEntry[]>> {
        return this.http
            .get<ApiResponse<PurchaseOrderTimelineEntry[]>>(`${this.api_url}/${id}/timeline`)
            .pipe(catchError(this.handleError));
    }

    // ============================================================
    // Attachments
    // ============================================================

    getPurchaseOrderAttachments(id: number): Observable<ApiResponse<PurchaseOrderAttachment[]>> {
        return this.http
            .get<ApiResponse<PurchaseOrderAttachment[]>>(`${this.api_url}/${id}/attachments`)
            .pipe(catchError(this.handleError));
    }

    uploadPurchaseOrderAttachment(id: number, file: File, metadata: Record<string, unknown> = {}): Observable<ApiResponse<PurchaseOrderAttachment>> {
        const formData = new FormData();
        formData.append('file', file);
        Object.keys(metadata).forEach(key => {
            if (metadata[key] != null) formData.append(key, String(metadata[key]));
        });
        return this.http
            .post<ApiResponse<PurchaseOrderAttachment>>(`${this.api_url}/${id}/attachments`, formData)
            .pipe(catchError(this.handleError));
    }

    removePurchaseOrderAttachment(id: number, attachmentId: number): Observable<ApiResponse<void>> {
        return this.http
            .delete<ApiResponse<void>>(`${this.api_url}/${id}/attachments/${attachmentId}`)
            .pipe(catchError(this.handleError));
    }

    // ============================================================
    // Payments
    // ============================================================

    getPurchaseOrderPayments(id: number): Observable<ApiResponse<PurchaseOrderPayment[]>> {
        return this.http
            .get<ApiResponse<PurchaseOrderPayment[]>>(`${this.api_url}/${id}/payments`)
            .pipe(catchError(this.handleError));
    }

    registerPurchaseOrderPayment(id: number, payment: Record<string, unknown>): Observable<ApiResponse<PurchaseOrderPayment>> {
        return this.http
            .post<ApiResponse<PurchaseOrderPayment>>(`${this.api_url}/${id}/payments`, payment)
            .pipe(catchError(this.handleError));
    }

    // ============================================================
    // Utilities
    // ============================================================

    private buildParams(query: PurchaseOrderQueryDto): HttpParams {
        let params = new HttpParams();
        Object.keys(query).forEach((key) => {
            const value = query[key as keyof PurchaseOrderQueryDto];
            if (value !== undefined && value !== null) {
                params = params.set(key, value.toString());
            }
        });
        return params;
    }

    // NO re-lanzamos un string: aplastaba el `HttpErrorResponse` y perdíamos
    // `status` + `error_code` + `details.blockers`. El consumidor llama
    // `parseApiError(error)` (sabe desenvainar HttpErrorResponse) y conserva
    // el `status` para enrutar (reintento, fallback, gate por stage, etc.).
    private handleError(error: any): Observable<never> {
        console.error('PurchaseOrdersService Error:', error);
        return throwError(() => error);
    }
}

// =================================================================
// FASE TRACK B5 — tipos para el AI scan async de comprobantes de pago
// =================================================================
// Resultado parseado del comprobante. La espera (encolar, sondear, reenganche)
// vive en AiScanJobService (QUI-1020), que usa po-payment-modal.

export interface PaymentScanResult {
    amount: number;
    payment_date: string;
    payment_method: string;
    reference: string | null;
    currency: string | null;
    notes: string | null;
    confidence: number;
}

// ============================================================
// Payment Plan Configuration DTO (QUI-647)
// ============================================================

export type ConfigurePaymentPlanMode =
    | 'immediate'
    | 'partial'
    | 'deferred'
    | 'installments';

export interface ConfigurePaymentPlanInstallmentDto {
    scheduled_date: string;
    amount: number;
}

export interface ConfigurePaymentPlanDto {
    payment_plan: ConfigurePaymentPlanMode;
    down_payment_amount?: number;
    payment_due_date?: string;
    payment_installments?: ConfigurePaymentPlanInstallmentDto[];
}
