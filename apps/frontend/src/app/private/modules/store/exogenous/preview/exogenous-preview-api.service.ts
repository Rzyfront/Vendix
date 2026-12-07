import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import {
  ExogenousCellDetail,
  ExogenousConfigSummary,
  ExogenousMinorAmountBasis,
  ExogenousPreview,
  ExogenousPreviewScope,
} from './exogenous-preview.interface';
import {
  ExogenousConfigDetail,
  ExogenousCopyResult,
  ExogenousHistoryEntry,
  ExogenousRule,
} from '../config/exogenous-config.interface';

interface ApiEnvelope<T> {
  success: boolean;
  data: T;
}

/**
 * FF2 (RF3.1): vista previa y configuración de la exógena desde la tienda
 * (`/store/exogenous/...`) o la organización (`/organization/exogenous/...`,
 * con `store_id` opcional cuando `fiscal_scope` es STORE).
 */
@Injectable({ providedIn: 'root' })
export class ExogenousPreviewApiService {
  private readonly http = inject(HttpClient);

  private base(scope: ExogenousPreviewScope): string {
    return `${environment.apiUrl}/${scope}/exogenous`;
  }

  private params(store_id: string | null, extra?: Record<string, string>): HttpParams {
    let params = new HttpParams();
    if (store_id) params = params.set('store_id', store_id);
    for (const [key, value] of Object.entries(extra ?? {})) params = params.set(key, value);
    return params;
  }

  listConfigs(scope: ExogenousPreviewScope, year: number, store_id: string | null) {
    return this.http.get<ApiEnvelope<ExogenousConfigSummary[]>>(
      `${this.base(scope)}/config/${year}`,
      { params: this.params(store_id) },
    );
  }

  listTemplates(scope: ExogenousPreviewScope, year: number) {
    return this.http.get<ApiEnvelope<Array<{ format_code: string; name: string }>>>(
      `${this.base(scope)}/config/templates/${year}`,
    );
  }

  createFromTemplate(
    scope: ExogenousPreviewScope,
    year: number,
    format_code: string,
    store_id: string | null,
  ) {
    return this.http.post<ApiEnvelope<unknown>>(
      `${this.base(scope)}/config/${year}/${format_code}`,
      {},
      { params: this.params(store_id) },
    );
  }

  /** FF3 (QUI-1110): configuración del formato con su plantilla y sus reglas. */
  getConfig(scope: ExogenousPreviewScope, year: number, format_code: string, store_id: string | null) {
    return this.http.get<ApiEnvelope<ExogenousConfigDetail>>(
      `${this.base(scope)}/config/${year}/${format_code}`,
      { params: this.params(store_id) },
    );
  }

  updateConcept(
    scope: ExogenousPreviewScope,
    year: number,
    format_code: string,
    concept_code: string,
    rules: ExogenousRule[],
    store_id: string | null,
  ) {
    return this.http.put<ApiEnvelope<unknown>>(
      `${this.base(scope)}/config/${year}/${format_code}/concepts/${concept_code}`,
      { rules },
      { params: this.params(store_id) },
    );
  }

  restoreConcept(
    scope: ExogenousPreviewScope,
    year: number,
    format_code: string,
    concept_code: string,
    store_id: string | null,
  ) {
    return this.http.post<ApiEnvelope<unknown>>(
      `${this.base(scope)}/config/${year}/${format_code}/concepts/${concept_code}/restore`,
      {},
      { params: this.params(store_id) },
    );
  }

  restoreFormat(scope: ExogenousPreviewScope, year: number, format_code: string, store_id: string | null) {
    return this.http.post<ApiEnvelope<unknown>>(
      `${this.base(scope)}/config/${year}/${format_code}/restore`,
      {},
      { params: this.params(store_id) },
    );
  }

  copyFromYear(scope: ExogenousPreviewScope, year: number, source_year: number, store_id: string | null) {
    return this.http.post<ApiEnvelope<ExogenousCopyResult>>(
      `${this.base(scope)}/config/${year}/copy-from/${source_year}`,
      {},
      { params: this.params(store_id) },
    );
  }

  history(scope: ExogenousPreviewScope, year: number, format_code: string, store_id: string | null) {
    return this.http.get<ApiEnvelope<ExogenousHistoryEntry[]>>(
      `${this.base(scope)}/config/${year}/${format_code}/history`,
      { params: this.params(store_id) },
    );
  }

  /** EXO-T0: cambia cómo se mide el tope de cuantías menores del formato. */
  updateMinorAmountBasis(
    scope: ExogenousPreviewScope,
    year: number,
    format_code: string,
    minor_amount_basis: ExogenousMinorAmountBasis,
    store_id: string | null,
  ) {
    return this.http.put<ApiEnvelope<unknown>>(
      `${this.base(scope)}/config/${year}/${format_code}/minor-amount-basis`,
      { minor_amount_basis },
      { params: this.params(store_id) },
    );
  }

  preview(
    scope: ExogenousPreviewScope,
    year: number,
    format_code: string,
    store_id: string | null,
  ): Observable<ApiEnvelope<ExogenousPreview>> {
    return this.http.get<ApiEnvelope<ExogenousPreview>>(
      `${this.base(scope)}/preview/${year}/${format_code}`,
      { params: this.params(store_id) },
    );
  }

  cell(
    scope: ExogenousPreviewScope,
    year: number,
    format_code: string,
    cell: { concept_code: string; nit: string; column_code: string },
    store_id: string | null,
  ): Observable<ApiEnvelope<ExogenousCellDetail>> {
    return this.http.get<ApiEnvelope<ExogenousCellDetail>>(
      `${this.base(scope)}/preview/${year}/${format_code}/cell`,
      { params: this.params(store_id, cell) },
    );
  }

  export(
    scope: ExogenousPreviewScope,
    year: number,
    format_code: string,
    store_id: string | null,
  ): Observable<Blob> {
    return this.http.get(`${this.base(scope)}/preview/${year}/${format_code}/export`, {
      params: this.params(store_id),
      responseType: 'blob',
    });
  }
}
