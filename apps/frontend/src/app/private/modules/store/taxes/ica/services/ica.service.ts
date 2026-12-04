import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';

export type IcaStoreStatus =
  | 'RESOLVED'
  | 'SIMPLE_REGIME'
  | 'PENDING_MUNICIPALITY'
  | 'RATE_NOT_CONFIGURED';

export interface IcaRateRow {
  id: number;
  municipality_code: string;
  municipality_name: string;
  department_name?: string | null;
  ciiu_code?: string | null;
  rate_per_mil: number;
}

/** Store rate resolved from the single backend source (null = no rate). */
export interface IcaResolvedRate {
  status?: IcaStoreStatus;
  rate_per_mil: number | null;
  municipality_name: string | null;
  municipality_code: string | null;
  ciiu_code?: string | null;
  note?: string | null;
}

export interface IcaRatesQuery {
  search?: string;
  page?: number;
  limit?: number;
  municipality_code?: string;
  department_code?: string;
}

@Injectable({ providedIn: 'root' })
export class IcaService {
  private http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiUrl}/store/taxes/ica`;

  getRates(query?: IcaRatesQuery): Observable<any> {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== '') {
        params = params.set(key, String(value));
      }
    }
    return this.http.get(`${this.baseUrl}/rates`, { params });
  }

  resolveStoreRate(): Observable<any> {
    return this.http.get(`${this.baseUrl}/resolve`);
  }

  calculateIca(dto: { amount: number; municipality_code: string; ciiu_code?: string }): Observable<any> {
    return this.http.post(`${this.baseUrl}/calculate`, dto);
  }

  getReport(period: string): Observable<any> {
    return this.http.get(`${this.baseUrl}/report`, { params: { period } });
  }
}
