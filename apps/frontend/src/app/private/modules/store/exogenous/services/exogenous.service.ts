import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';

@Injectable({ providedIn: 'root' })
export class ExogenousService {
  private http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/exogenous`;

  getReports(params?: any): Observable<any> {
    return this.http.get(`${this.base}/reports`, { params });
  }

  generateReport(dto: { fiscal_year: number; format_code: string }): Observable<any> {
    return this.http.post(`${this.base}/reports/generate`, dto);
  }

  getReport(id: number): Observable<any> {
    return this.http.get(`${this.base}/reports/${id}`);
  }

  getReportLines(id: number, page = 1, limit = 50): Observable<any> {
    return this.http.get(`${this.base}/reports/${id}/lines`, { params: { page, limit } });
  }

  submitReport(id: number): Observable<any> {
    return this.http.post(`${this.base}/reports/${id}/submit`, {});
  }

  downloadReport(id: number, format = 'txt'): Observable<any> {
    return this.http.get(`${this.base}/reports/${id}/download`, { params: { format } });
  }

  validateYear(year: number): Observable<any> {
    return this.http.get(`${this.base}/validate/${year}`);
  }

  getStats(year: number): Observable<any> {
    return this.http.get(`${this.base}/stats/${year}`);
  }

  /** RQ5.7: auxiliar por tercero del año gravable (XLSX). */
  downloadAuxiliary(year: number): Observable<Blob> {
    return this.http.get(`${this.base}/auxiliary/${year}/download`, {
      responseType: 'blob',
    });
  }
}
