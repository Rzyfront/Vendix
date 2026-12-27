import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';
import {
  AccessAttempt,
  AuditEntry,
  AuditQuery,
  CloseSessionsResult,
  SecurityMeta,
  SecurityPage,
  SecurityPerson,
  StaffSession,
} from '../store-security.interface';

interface ApiEnvelope<T> {
  success: boolean;
  data: T;
  meta?: SecurityMeta;
}

/** QUI-1228 — `store/security`: la tienda la pone el backend desde el token. */
@Injectable({ providedIn: 'root' })
export class StoreSecurityService {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = `${environment.apiUrl}/store/security`;

  sessions(page: number, limit: number): Observable<SecurityPage<StaffSession>> {
    return this.page<StaffSession>('sessions', { page, limit });
  }

  accessAttempts(
    page: number,
    limit: number,
  ): Observable<SecurityPage<AccessAttempt>> {
    return this.page<AccessAttempt>('login-attempts', { page, limit });
  }

  audit(query: AuditQuery): Observable<SecurityPage<AuditEntry>> {
    return this.page<AuditEntry>('audit', { ...query });
  }

  people(): Observable<SecurityPerson[]> {
    return this.http
      .get<ApiEnvelope<SecurityPerson[]>>(`${this.apiUrl}/people`)
      .pipe(map((res) => res.data ?? []));
  }

  closeSession(id: number): Observable<CloseSessionsResult> {
    return this.close(`sessions/${id}`);
  }

  closeUserSessions(userId: number): Observable<CloseSessionsResult> {
    return this.close(`sessions/user/${userId}`);
  }

  closeOtherSessions(): Observable<CloseSessionsResult> {
    return this.close('sessions');
  }

  private close(path: string): Observable<CloseSessionsResult> {
    return this.http
      .delete<ApiEnvelope<CloseSessionsResult>>(`${this.apiUrl}/${path}`)
      .pipe(map((res) => res.data));
  }

  private page<T>(
    path: string,
    query: Record<string, string | number | undefined>,
  ): Observable<SecurityPage<T>> {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') {
        params = params.set(key, String(value));
      }
    }
    return this.http
      .get<ApiEnvelope<T[]>>(`${this.apiUrl}/${path}`, { params })
      .pipe(map((res) => ({ data: res.data ?? [], meta: res.meta ?? {} })));
  }
}
