import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, catchError, map, shareReplay, throwError } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import type {
  TemplateVariableCatalog,
  TemplateVariableCatalogQuery,
  TemplateVariableValidation,
  TemplateVariableValidationRequest,
} from './template-variables.model';

/** `POST store/templates/variables/sample`: real data of a customer and/or an order. */
export interface TemplateSampleValuesRequest {
  channel: TemplateVariableCatalogQuery['channel'];
  customerId?: number | null;
  orderId?: number | null;
}

/** Text of each variable key for that data (the catalog example where the store has none). */
export interface TemplateSampleValues {
  values: Record<string, string>;
}

interface ApiResponse<T> {
  success: boolean;
  data: T;
}

/**
 * QUI-1199 (S7) · Client of the variable catalog. The catalog has no store
 * data (only names, groups and examples), so each channel/format/use is
 * downloaded once per session and shared by every panel that asks for it.
 * Validation is never done here: `validate` asks the backend validator, the
 * same one that answers the 422 when saving.
 */
@Injectable({ providedIn: 'root' })
export class TemplateVariablesService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/templates/variables`;
  private readonly catalogs = new Map<string, Observable<TemplateVariableCatalog>>();

  catalog(query: TemplateVariableCatalogQuery): Observable<TemplateVariableCatalog> {
    const key = [query.channel, query.formatType ?? '', query.scope ?? ''].join('|');
    let cached = this.catalogs.get(key);
    if (!cached) {
      cached = this.http
        .get<ApiResponse<TemplateVariableCatalog>>(this.url, { params: this.params(query) })
        .pipe(
          map((response) => response.data),
          // A failed download is not cached: «Reintentar» asks again.
          catchError((error: unknown) => {
            this.catalogs.delete(key);
            return throwError(() => error);
          }),
          shareReplay({ bufferSize: 1, refCount: false }),
        );
      this.catalogs.set(key, cached);
    }
    return cached;
  }

  validate(request: TemplateVariableValidationRequest): Observable<TemplateVariableValidation> {
    const { formatType, scope, ...rest } = request;
    return this.http
      .post<ApiResponse<TemplateVariableValidation>>(`${this.url}/validate`, {
        ...rest,
        ...(formatType ? { format_type: formatType } : {}),
        ...(scope ? { scope } : {}),
      })
      .pipe(map((response) => response.data));
  }

  /**
   * QUI-1199 (D93) · Values the preview substitutes when the person picks
   * «Datos reales» (WhatsApp has no preview of its own in the backend).
   */
  sample(request: TemplateSampleValuesRequest): Observable<TemplateSampleValues> {
    return this.http
      .post<ApiResponse<TemplateSampleValues>>(`${this.url}/sample`, {
        channel: request.channel,
        ...(request.customerId ? { customer_id: request.customerId } : {}),
        ...(request.orderId ? { order_id: request.orderId } : {}),
      })
      .pipe(map((response) => response.data));
  }

  private params(query: TemplateVariableCatalogQuery): HttpParams {
    let params = new HttpParams().set('channel', query.channel);
    if (query.formatType) params = params.set('format_type', query.formatType);
    if (query.scope) params = params.set('scope', query.scope);
    return params;
  }
}
