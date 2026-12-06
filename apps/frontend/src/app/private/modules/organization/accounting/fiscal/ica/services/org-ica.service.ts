import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../../../../../../environments/environment';
import { ApiResponse } from '../../../services/org-accounting.service';

/**
 * ICA municipal rate row. The store ICA module has no shared interfaces file,
 * so the org-scoped types are declared here (single source for org ICA).
 */
export interface IcaRate {
  id: number;
  municipality_code: string;
  municipality_name: string;
  department_name?: string;
  ciiu_code?: string | null;
  rate_per_mil: number;
}

export type IcaStoreStatus =
  | 'RESOLVED'
  | 'SIMPLE_REGIME'
  | 'PENDING_MUNICIPALITY'
  | 'RATE_NOT_CONFIGURED'
  | 'UNAVAILABLE';

/** Rate resolved by the backend single source (`rate.*` of the contract). */
export interface IcaResolvedRate {
  status?: IcaStoreStatus;
  rate_per_mil: number | null;
  municipality_name: string | null;
  municipality_code: string | null;
  ciiu_code?: string | null;
  note?: string | null;
}

/** One store of the consolidated view (`stores[]` of the contract). */
export interface IcaStoreResolution {
  store_id: number;
  store_name: string | null;
  status: IcaStoreStatus;
  municipality_code: string | null;
  ciiu_code: string | null;
  rate: IcaResolvedRate | null;
  note: string | null;
}

/** Response of `GET /organization/taxes/ica/resolve`. */
export interface IcaResolveResponse {
  scope: 'STORE' | 'ORGANIZATION';
  store_id?: number;
  organization_id?: number;
  rate?: IcaResolvedRate | null;
  stores?: IcaStoreResolution[];
}

/** One store inside a municipality row (name only, never an id). */
export interface IcaReportStoreDetail {
  store_name: string;
  base: number;
  ica_amount: number;
  rate_per_mil: number;
  invoice_count: number;
}

/** One declaration row: a municipality with the detail of its stores (F7-R19). */
export interface IcaReportMunicipality {
  municipality_code: string;
  municipality: string;
  rate_per_mil: number;
  base: number;
  ica_amount: number;
  invoice_count: number;
  stores: IcaReportStoreDetail[];
}

export interface IcaReportPending {
  code: string;
  store_name: string;
  message: string;
}

/** Response of `GET /organization/taxes/ica/report` (consolidated shape). */
export interface IcaReportResponse {
  scope: 'STORE' | 'ORGANIZATION';
  period: string;
  total_base: number;
  total_ica: number;
  invoice_count: number;
  municipalities?: IcaReportMunicipality[];
  pending?: IcaReportPending[];
  ica_not_applicable?: boolean;
  note?: string | null;
}

export interface IcaCalculationResult {
  amount: number;
  municipality_code: string;
  ciiu_code?: string;
  rate_per_mil: number;
  ica_amount: number;
}

/**
 * Organization-scoped ICA service.
 *
 * Consumes /api/organization/taxes/ica/* endpoints exposed by the
 * fiscal_scope=ORGANIZATION consolidation backend. Threads an optional
 * `store_id` so the org accounting shell can resolve rates per store or
 * operate consolidated. Responses follow `{ success, data, meta? }`.
 */
@Injectable({ providedIn: 'root' })
export class OrgIcaService {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = environment.apiUrl;

  getRates(query?: Record<string, any>): Observable<ApiResponse<IcaRate[]>> {
    return this.http.get<ApiResponse<IcaRate[]>>(
      `${this.apiUrl}/organization/taxes/ica/rates`,
      { params: this.toParams(query) },
    );
  }

  resolveRate(query?: Record<string, any>): Observable<ApiResponse<IcaResolveResponse>> {
    return this.http.get<ApiResponse<IcaResolveResponse>>(
      `${this.apiUrl}/organization/taxes/ica/resolve`,
      { params: this.toParams(query) },
    );
  }

  calculateIca(
    dto: { amount: number; municipality_code: string; ciiu_code?: string },
    query?: Record<string, any>,
  ): Observable<ApiResponse<IcaCalculationResult>> {
    return this.http.post<ApiResponse<IcaCalculationResult>>(
      `${this.apiUrl}/organization/taxes/ica/calculate`,
      dto,
      { params: this.toParams(query) },
    );
  }

  getReport(
    period: string,
    query?: Record<string, any>,
  ): Observable<ApiResponse<IcaReportResponse>> {
    return this.http.get<ApiResponse<IcaReportResponse>>(
      `${this.apiUrl}/organization/taxes/ica/report`,
      { params: this.toParams({ period, ...query }) },
    );
  }

  private toParams(query?: Record<string, any>): HttpParams {
    let params = new HttpParams();
    if (!query) return params;
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') {
        params = params.set(k, String(v));
      }
    }
    return params;
  }
}
